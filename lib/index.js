/**
 * session-messaging — 跨会话派活（DSH Host 插件）。
 *
 * 提供 4 个工具 + 一段系统提示，让任意预设/会话都懂「跟 XX 会话交代一下这件事」
 * 「委托 XX 会话做」「先问 XX 会话再动手」这些说法怎么落地：
 *
 *   session_find    按标题/项目目录/内容描述找目标会话（不唯一就列候选，禁止猜）
 *   session_search  按内容检索会话（宿主有检索服务就全文，否则降级标题匹配）
 *   session_send    把指令投给目标会话（对方忙则排队），并默认等它回话
 *   session_reply   目标会话主动回话给「上一个找我的人」
 *
 * 三条硬约束：
 *   1. **上下文隔离**：只投递文本指令 + 只把对方「明确的回复」带回来，不搬运对方 transcript。
 *   2. **定位要准**：一次只认一个目标；不唯一时报错并列出候选，由人确认。
 *   3. **回复能收到**：session_send 默认 expect_reply=true，对方这一轮跑完，其最终
 *      assistant 消息会以「[会话回复]」的形式投回发起方（发起方正忙则排队，不打断）。
 */
export const name = 'session-messaging';
export const inject = ['agents'];

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

/** 默认配置（patch 里可覆盖） */
const DEFAULTS = {
  /** 等对方回话的上限；超时只提示，不重试 */
  replyTimeoutMs: 600_000,
  /** session_find 最多返回几个候选 */
  maxCandidates: 5,
  /** 回复正文最多转发多少字符 */
  replyChars: 4_000,
  /** 盯对方轮次边界的轮询间隔（毫秒） */
  replyPollMs: 250,
  /** 发件箱放行检查的轮询间隔（毫秒） */
  mergePollMs: 500,
  /** 发件箱最多压多久（毫秒）就兜底强投；0 表示不设上限（不建议） */
  mergeMaxHoldMs: 120_000,
  /** 同一对会话之间最多攒几条未读未发，超了直接拒绝 */
  maxPendingMessages: 6,
  /** 同一对会话之间最多攒多少字符，超了直接拒绝 */
  maxPendingChars: 8_000,
  /** 系统提示段落开关 */
  promptSection: true,
};

/** 系统提示：让所有会话都理解跨会话协作的说话方式与用法 */
const PROMPT_SECTION = [
  '## 跨会话协作（session-messaging）',
  '',
  '会话之间可以互相派活，上下文彼此独立。用 session_* 工具：',
  '',
  '- **「跟 XX 会话交代一下这件事」「委托 XX 会话做」「让 XX 去做」**：先 session_find 定目标（标题关键词/项目目录/内容描述），再 session_send 发指令。',
  '- **「先问 XX 会话再动手」**：session_send 问过去（默认等回信），拿到答复再继续本地工作；不要自己猜对方会话里的内容。',
  '- **收到「[会话回复 · …]」开头的消息**：那是另一个会话发回的答复，直接用于当前任务；需要追问就再 session_send。',
  '- **目标不唯一**：session_find 返回多个候选（ambiguous=true）时，把候选（标题 + 目录）列给用户确认，**不许猜**。',
  '- **只发指针**：交接消息写清「要做什么 + 产物落哪个路径 + 验收标准」；长内容先落盘，消息里只给路径与意图。',
  '- 你看不到对方的完整对话，对方也看不到你的；能传递的只有你明确发出的指令和对方明确回给你的内容。',
].join('\n');

// ── 小工具 ──

/** 取可选服务；服务缺失或抛错都返回 undefined（宿主版本差异下不炸插件） */
function svc(ctx, name) {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function asText(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * 递归收集对象里的 {type:'text', text} 片段。
 *
 * **必须带 `data`**：宿主日志里的事件是 `{type, seq, time, data:{…}}`
 * （见 @deepseek-ai/dsh-session 的 SessionEventMap），正文在
 * `event.data.message.content[]` 里，不在事件对象本身。少了 `data` 这一层，
 * 任何真实事件都取不到正文。
 */
function collectText(node, out, depth = 0) {
  if (node === null || typeof node !== 'object' || depth > 6 || out.length > 20) return out;
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out, depth + 1);
    return out;
  }
  if (node.type === 'text' && typeof node.text === 'string' && node.text.length > 0) {
    out.push(node.text);
    return out;
  }
  for (const key of ['data', 'content', 'message', 'parts', 'blocks', 'items']) {
    if (key in node) collectText(node[key], out, depth + 1);
  }
  return out;
}

/** 轮次号：turn/start、turn/end、assistant/message 都带 data.turn */
function turnOf(ev) {
  const turn = ev?.data?.turn ?? ev?.turn;
  return typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined;
}

/** 一条 assistant 消息的纯文本（真实形状 data.message.content；兼容旧的扁平形状） */
function assistantTextOf(ev) {
  return collectText(ev, []).join('\n').trim();
}

/** 超长截断（保留尾部提示，避免静默丢内容） */
function truncateText(text, maxChars) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 4000;
  return text.length > limit ? `${text.slice(0, limit)}\n…（截断）` : text;
}

/** `turn/end` 的 `reason.kind` 里，哪些表示「这一轮不是正常跑完」 */
const TURN_END_FAILURE = new Set(['blocked', 'aborted', 'interrupted', 'error', 'max-tokens']);

/** 取 `turn/end` 的结束原因（宿主形状 `data.reason = {kind}`；兼容直接给字符串） */
function endReasonOf(ev) {
  const reason = ev?.data?.reason;
  const kind = typeof reason === 'string' ? reason : reason?.kind;
  return typeof kind === 'string' && kind ? kind : undefined;
}

/**
 * 取「我这条消息被消费的那一轮」的最终正文。
 *
 * 关键事实（宿主 `@deepseek-ai/dsh-agent-loop` 的 `agent.ts`）：`user/message` 事件是在
 * **模型步内部**遍历 `decision.messages` 时 `append` 的，**不是 `followup()` 那一刻**写的。
 * 所以「日志里出现 id 等于我这条消息的事件」= 这条消息已被某一轮认领并消费，
 * 它前面最近的 `turn/start` 就是我这一轮。
 *
 * 早先按「fromSeq 之后第一个 `turn/start`」判定：两个发起方在目标忙碌期间先后入队时，
 * 两个观察者会认领同一轮，后者的答复被投给前者。按消息 id 关联后不会再串。
 *
 * @returns {{state: 'waiting'|'running'|'replied'|'empty'|'failed', text: string,
 *            turn: number|undefined, reason?: string}}
 *   `waiting` 还没被任何一轮消费（可能仍在排队）；`running` 已被消费但那一轮没结束；
 *   `replied` 正常结束且有正文；`empty` 正常结束但无正文；
 *   `failed` 不是正常结束（`reason` 见 `TURN_END_FAILURE`），`text` 可能是中断前的半截输出。
 */
function replyOutcomeSince(events, { messageId, fromSeq = 0, maxChars } = {}) {
  const list = Array.isArray(events) ? events : [];
  const raw = Number.isFinite(fromSeq) ? fromSeq : 0;
  const base = Math.max(0, Math.min(raw, list.length));
  const wanted = asText(messageId);
  if (!wanted) return { state: 'waiting', text: '', turn: undefined };

  let msgIdx = -1;
  for (let i = base; i < list.length; i += 1) {
    const ev = list[i];
    if (!ev || ev.type !== 'user/message') continue;
    const id = asText(ev?.data?.id) || asText(ev?.data?.message?.id);
    if (id === wanted) {
      msgIdx = i;
      break;
    }
  }
  if (msgIdx < 0) return { state: 'waiting', text: '', turn: undefined };

  let startIdx = -1;
  let turn;
  for (let i = msgIdx; i >= 0; i -= 1) {
    if (list[i]?.type === 'turn/start') {
      startIdx = i;
      turn = turnOf(list[i]);
      break;
    }
  }
  if (startIdx < 0) return { state: 'waiting', text: '', turn: undefined };

  let endIdx = -1;
  for (let i = list.length - 1; i >= msgIdx; i -= 1) {
    const ev = list[i];
    if (ev?.type === 'turn/end' && turnOf(ev) === turn) {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) return { state: 'running', text: '', turn };

  let text = '';
  for (let i = startIdx; i < endIdx; i += 1) {
    const ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type !== 'assistant/message' && ev.type !== 'assistant/message/committed') continue;
    const evTurn = turnOf(ev);
    if (evTurn !== undefined && turn !== undefined && evTurn !== turn) continue;
    const candidate = assistantTextOf(ev);
    if (candidate) text = candidate;
  }
  const finalText = text ? truncateText(text, maxChars) : '';
  const reason = endReasonOf(list[endIdx]);
  if (reason !== undefined && TURN_END_FAILURE.has(reason)) {
    return { state: 'failed', text: finalText, turn, reason };
  }
  return { state: finalText ? 'replied' : 'empty', text: finalText, turn };
}

/** 会话事件列表（优先 snapshotEvents，兼容旧版 events 数组） */
function sessionEvents(session) {
  if (!session) return [];
  if (typeof session.snapshotEvents === 'function') {
    try {
      return session.snapshotEvents() ?? [];
    } catch {
      return [];
    }
  }
  return Array.isArray(session.events) ? session.events : [];
}

/** 会话是否为「正忙」（status 是字符串时按 idle 判定，未知就当空闲） */
function isBusy(agent) {
  const status = agent?.status;
  return typeof status === 'string' && status.length > 0 && !/idle|quiescen|done/i.test(status);
}

function sessionIdOf(agent) {
  return asText(agent?.id ?? agent?.session?.id ?? agent?.sessionId);
}

// ── 会话目录（标题 / 目录 / 时间） ──

function pickTitle(snapshot) {
  if (typeof snapshot === 'string') return snapshot.trim();
  if (!snapshot || typeof snapshot !== 'object') return '';
  for (const key of ['title', 'text', 'name', 'value', 'display', 'summary']) {
    const v = snapshot[key];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  if (snapshot.header && typeof snapshot.header.title === 'string') return snapshot.header.title.trim();
  return '';
}

/** 归一化 readTitleSnapshots 的返回（Map / 数组 / 字典都吃） */
function absorbTitles(result, into) {
  if (!result) return into;
  if (result instanceof Map) {
    for (const [id, snap] of result) {
      const title = pickTitle(snap);
      if (id && title) into.set(String(id), title);
    }
    return into;
  }
  if (Array.isArray(result)) {
    for (const item of result) {
      if (!item || typeof item !== 'object') continue;
      const id = asText(item.sessionId ?? item.id ?? item.session?.id);
      const title = pickTitle(item);
      if (id && title) into.set(id, title);
    }
    return into;
  }
  if (typeof result === 'object') {
    for (const [id, snap] of Object.entries(result)) {
      const title = pickTitle(snap);
      if (title) into.set(id, title);
    }
  }
  return into;
}

/**
 * 从会话投影缓存里读标题。
 *
 * `ctx.sessionTitle` 只有 register()（写方），没有读接口；`sessionQuery` 也没有标题 API。
 * 宿主把投影落盘在 `$DSH_HOME/storages/session_projcache/sessions/<id>.json`，
 * 其中 `record.rows.title.val` 是软件端显示的标题。
 * 读不到就返回空串，不影响其它匹配方式。
 */
function readTitleFromProjectionCache(sessionId) {
  if (!sessionId) return '';
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const file = join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const rows = raw?.record?.rows ?? raw?.record?.projections ?? raw?.projections ?? {};
    const entry = rows?.title;
    if (typeof entry === 'string') return entry.trim();
    const val = entry?.val;
    return typeof val === 'string' ? val.trim() : '';
  } catch {
    return '';
  }
}

/** 拿会话标题表：sessionId → 标题（拿不到就空表，不阻断） */
async function loadTitles(ctx, entries, logger) {
  const titles = new Map();
  for (const entry of entries) {
    if (entry.title) titles.set(entry.sessionId, entry.title);
  }
  // 1. 投影缓存
  for (const entry of entries) {
    if (titles.has(entry.sessionId)) continue;
    const title = readTitleFromProjectionCache(entry.sessionId);
    if (title) titles.set(entry.sessionId, title);
  }
  if (titles.size > 0) return titles;

  // 2. 兜底：宿主若有标题快照服务（部分版本提供），逐个试
  for (const svcName of ['sessionTitles', 'sessionQuery', 'sessionTitle']) {
    const service = svc(ctx, svcName);
    if (!service) continue;
    const ids = entries.map((e) => e.sessionId);
    for (const method of ['readTitleSnapshots', 'readTitleSnapshot', 'titleOf', 'getTitle']) {
      if (typeof service[method] !== 'function') continue;
      try {
        if (method === 'readTitleSnapshots') {
          absorbTitles(await service[method](ids), titles);
        } else {
          for (const id of ids) {
            if (titles.has(id)) continue;
            const title = pickTitle(await service[method](id));
            if (title) titles.set(id, title);
          }
        }
        if (titles.size > 0) return titles;
      } catch (err) {
        logger.debug?.(`session-messaging: ${svcName}.${method} 失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return titles;
}

/** 宿主全文检索会话：返回命中的 sessionId + 片段；不可用时抛出可读原因 */
async function searchByContent(ctx, logger, query, limit) {
  const service = svc(ctx, 'sessionQuery');
  if (!service) throw new Error('无 sessionQuery 服务');
  const reasons = [];
  for (const method of ['searchSessions', 'search', 'findSessions', 'query']) {
    if (typeof service[method] !== 'function') continue;
    try {
      // 只传文档里声明的字段（多余字段会被严格归一化拒掉）
      const raw = await service[method]({ query, limit });
      return { method, raw };
    } catch (err) {
      reasons.push(`${method}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(reasons.length > 0 ? reasons.join('; ') : 'sessionQuery 没有可用的检索方法');
}

/** 列出所有持久化会话（id / cwd / createdAt / sizeBytes / title） */
async function loadCatalog(ctx, logger) {
  const persistence = svc(ctx, 'sessionPersistence');
  if (!persistence || typeof persistence.list !== 'function') {
    throw new Error('session-messaging: 宿主没有 sessionPersistence.list()，无法枚举会话');
  }
  let snapshots = [];
  try {
    snapshots = (await persistence.list()) ?? [];
  } catch (err) {
    throw new Error(`session-messaging: 枚举会话失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  const entries = [];
  for (const snap of snapshots) {
    const header = snap?.header ?? {};
    const sessionId = asText(header.id ?? snap?.sessionId ?? snap?.id);
    if (!sessionId) continue;
    entries.push({
      sessionId,
      cwd: asText(header.cwd),
      createdAt: asText(header.createdAt),
      agentPreset: asText(header.agentPreset),
      sizeBytes: typeof snap?.sizeBytes === 'number' ? snap.sizeBytes : 0,
      title: pickTitle(snap),
    });
  }
  const titles = await loadTitles(ctx, entries, logger);
  for (const entry of entries) {
    const title = titles.get(entry.sessionId);
    if (title) entry.title = title;
  }
  return entries;
}

/** 模糊匹配打分（标题权重最高，其次目录；纯小写子串 + 逐字覆盖） */
function scoreEntry(entry, query) {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const title = (entry.title ?? '').toLowerCase();
  const cwd = (entry.cwd ?? '').toLowerCase();
  let score = 0;
  if (title === q) score += 100;
  else if (title.includes(q)) score += 60;
  if (cwd.includes(q)) score += 25;
  if (score === 0) {
    // 中文按字覆盖：查询里的字有一半以上出现在标题里也算相关
    const chars = [...new Set(q.replace(/\s+/g, ''))];
    const hit = chars.filter((c) => title.includes(c)).length;
    if (chars.length > 0 && hit / chars.length >= 0.6) score += 20 + hit;
  }
  return score;
}

/** 强匹配：标题或目录里真的含有查询串。逐字覆盖出来的只算弱匹配，必须人工确认 */
function isStrongMatch(entry, query) {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  return (entry.title ?? '').toLowerCase().includes(q) || (entry.cwd ?? '').toLowerCase().includes(q);
}

function isExactTitle(entry, query) {
  return (entry.title ?? '').toLowerCase() === query.trim().toLowerCase();
}

function toCandidate(entry) {
  return {
    sessionId: entry.sessionId,
    title: entry.title ?? '',
    cwd: entry.cwd ?? '',
    ...(entry.snippet ? { snippet: entry.snippet } : {}),
  };
}

/**
 * 定位唯一目标。
 *
 * 顺序：完整 sessionId → 标题完全相等且唯一 → 其它情况一律要人工确认。
 * **绝不猜**（选错会话的代价比多问一句大得多），具体三条：
 *   - 只有一条命中但它只是「逐字覆盖」出来的弱匹配 → 报错要求确认，不直接投；
 *   - 多条命中里恰好只有一个标题完全相等 → 认定它；
 *   - 其余多命中（含两条都精确相等，比如一条多拿了目录加分）→ 报错列候选。
 * 唯一性一律按**全部命中**判定，不受 `maxCandidates` 截断影响。
 */
async function resolveTarget(ctx, cfg, logger, spec, callerId) {
  const raw = asText(spec).trim();
  if (!raw) throw new Error('session-messaging: 目标会话为空，请传 sessionId 或标题关键词');

  const catalog = await loadCatalog(ctx, logger);
  const byId = catalog.find((e) => e.sessionId === raw);
  if (byId) return byId;

  const scored = catalog
    .map((entry) => ({
      entry,
      score: scoreEntry(entry, raw),
      strong: isStrongMatch(entry, raw),
      exactTitle: isExactTitle(entry, raw),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    const hint = catalog
      .filter((e) => e.sessionId !== callerId)
      .slice(0, cfg.maxCandidates)
      .map((e) => `- ${e.title || '(无标题)'} [${e.sessionId}] ${e.cwd}`)
      .join('\n');
    throw new Error(
      `session-messaging: 没找到匹配「${raw}」的会话。先用 session_find 或 session_search 定位。\n最近会话：\n${hint}`,
    );
  }

  if (scored.length === 1) {
    if (scored[0].strong) return scored[0].entry;
    const only = scored[0].entry;
    throw new Error(
      `session-messaging: 只有一条弱匹配「${only.title || '(无标题)'}」[${only.sessionId}]，`
        + `它的标题和目录都不含「${raw}」（只是零散字面重合）。`
        + '请把这条候选交给用户确认，确认后用完整 sessionId 重发。',
    );
  }

  const exact = scored.filter((x) => x.exactTitle);
  if (exact.length === 1) return exact[0].entry;

  const list = scored
    .slice(0, cfg.maxCandidates)
    .map((x) => `- ${x.entry.title || '(无标题)'} [${x.entry.sessionId}] ${x.entry.cwd}`)
    .join('\n');
  throw new Error(
    `session-messaging: 「${raw}」命中 ${scored.length} 个会话，不能猜。请把候选给用户确认后重发：\n${list}`,
  );
}

// ── 投递 ──

/** 取（必要时恢复）目标会话的 agent */
async function obtainAgent(ctx, logger, sessionId) {
  const agents = ctx.agents ?? svc(ctx, 'agents');
  if (!agents) throw new Error('session-messaging: 宿主没有 agents 服务');
  const live = typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
  if (live) return { agent: live, resumed: false };
  if (typeof agents.resume !== 'function') throw new Error('session-messaging: agents.resume 不可用，目标会话不在线');
  const handle = await agents.resume({ resumeSessionId: sessionId });
  const agent = handle?.agent ?? handle;
  if (!agent) throw new Error(`session-messaging: 恢复会话失败 ${sessionId}`);
  return { agent, resumed: true };
}

/**
 * 投一条 user 角色消息（followup：忙则排队到下一轮），返回这条消息的 id。
 *
 * 必须投**完整**的 UserMessage：宿主 `Agent.followup(message: UserMessage)` 原样
 * 写进会话的 `user/message` 事件，不做补齐；载入时 `assertMessageEventShape` 要求
 * `id` 非空、`role` 与事件类型一致、`content` 为数组，缺项会让该会话判为损坏。
 * 形状对齐宿主 `createUserMessage({content, source})` = `{id, role:'user', content, source}`。
 *
 * 返回 id 是为了让调用方能在对方日志里认出「这条消息被哪一轮消费」——宿主把
 * `user/message` 写在消费它的那一轮的模型步里，id 就是唯一的关联凭据。
 */
function deliver(agent, text) {
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
  agent.followup(message);
  return message.id;
}

/** 等对方回话时的默认轮询间隔（可用 cfg.replyPollMs 覆盖） */
const REPLY_POLL_MS = 250;

/**
 * 对方「我这条消息那一轮」跑完后，把它最终的 assistant 文本投回发起方。
 *
 * 轮次必须按投递消息的 `id` 认领，见 `replyOutcomeSince`：
 * `agent.whenIdle()` 在对方空闲时立刻返回，此时排队消息尚未被消费，取到的是上一轮的文本；
 * 而「fromSeq 之后第一个 turn/start」在多个发起方同时入队时并不唯一，会认领到同一轮。
 */
async function forwardReply({
  ctx,
  cfg,
  logger,
  state,
  targetId,
  targetTitle,
  callerId,
  messageId,
  fromSeq = 0,
}) {
  try {
    const { agent } = await obtainAgent(ctx, logger, targetId);
    const deadline = Date.now() + cfg.replyTimeoutMs;
    const pollMs = Number.isFinite(cfg.replyPollMs) && cfg.replyPollMs > 0 ? cfg.replyPollMs : REPLY_POLL_MS;
    const read = () =>
      replyOutcomeSince(sessionEvents(agent?.session), { messageId, fromSeq, maxChars: cfg.replyChars });
    let outcome = read();
    while (outcome.state === 'waiting' || outcome.state === 'running') {
      if (Date.now() >= deadline) {
        logger.warn(
          `session-messaging: 等 ${targetId} 回话超时（${cfg.replyTimeoutMs}ms，停在 ${outcome.state}）`,
        );
        await notifyCaller(
          ctx,
          callerId,
          `[会话回复超时] ${targetTitle || targetId} 还没跑完，可以稍后让工具再问一次。`,
          logger,
        );
        return;
      }
      await sleep(pollMs);
      outcome = read();
    }

    if (outcome.state === 'failed') {
      logger.warn(`session-messaging: ${targetId} 第 ${outcome.turn ?? '?'} 轮非正常结束（${outcome.reason}）`);
      const tail = outcome.text ? `\n它中断前最后一段输出：\n${outcome.text}` : '';
      await notifyCaller(
        ctx,
        callerId,
        `[会话回复异常] ${targetTitle || targetId} 这一轮没有正常结束（${outcome.reason}），`
          + `不能当成任务已完成。${tail}`,
        logger,
      );
      return;
    }

    if (!outcome.text) {
      logger.warn(
        `session-messaging: ${targetId} 第 ${outcome.turn ?? '?'} 轮已收尾但没有可转发的 assistant 文本`,
      );
      await notifyCaller(ctx, callerId, `[会话回复] ${targetTitle || targetId} 这一轮没有产出正文。`, logger);
      return;
    }

    // 「我最后一次跟谁对过话」：只用于 session_reply 在没人找过我时兜底，不覆盖「谁找我」
    state.lastTargetOf.set(callerId, targetId);
    await notifyCaller(ctx, callerId, `[会话回复 · ${targetTitle || targetId}]\n${outcome.text}`, logger);
  } catch (err) {
    logger.warn(`session-messaging: 转发回复失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 把一条消息投给发起方（它正忙就排队） */
async function notifyCaller(ctx, callerId, text, logger) {
  if (!callerId) return;
  const agents = ctx.agents ?? svc(ctx, 'agents');
  const agent = typeof agents?.get === 'function' ? agents.get(callerId) : undefined;
  if (!agent) {
    logger?.warn?.(`session-messaging: 发起方 ${callerId} 不在线，回复没投出去：[${text.slice(0, 80)}]`);
    return;
  }
  deliver(agent, text);
}

/**
 * 「谁找过我」：按接收方维护先来先服务的队列。
 *
 * 不能用「最后一次发送者」单值：A 正在等我办他的事，B 这时把指令投进来（排队），
 * 单值就会被 B 覆盖，我收尾时用 `session_reply` 不带 `to` 就把 A 的结果发给了 B。
 * 队列取最早那个还没被回复的人 = 当前正在处理的那一单；回完才出队。
 */
const PENDING_SENDERS_MAX = 8;

function rememberSender(state, receiverId, senderId) {
  if (!receiverId || !senderId || receiverId === senderId) return;
  const queue = state.pendingSenders.get(receiverId) ?? [];
  if (queue[queue.length - 1] !== senderId) queue.push(senderId);
  while (queue.length > PENDING_SENDERS_MAX) queue.shift();
  state.pendingSenders.set(receiverId, queue);
}

/** 默认回信对象：最早那个还没被我回过的人；没人找过我时退回「最后一次对上话的人」 */
function defaultReplyTarget(state, selfId) {
  if (!selfId) return '';
  const queue = state.pendingSenders.get(selfId) ?? [];
  return queue[0] ?? state.lastTargetOf?.get?.(selfId) ?? '';
}

/** 回完话把这个人从队列里摘掉 */
function consumeSender(state, selfId, senderId) {
  if (!selfId || !senderId) return;
  const queue = state.pendingSenders.get(selfId) ?? [];
  const at = queue.indexOf(senderId);
  if (at < 0) return;
  queue.splice(at, 1);
  if (queue.length > 0) state.pendingSenders.set(selfId, queue);
  else state.pendingSenders.delete(selfId);
}

// ── 单槽发件箱：同一对会话之间「一条在途」 ──

/**
 * 为什么要有这一层：
 *
 * `deliver()` 投一条就 `agent.followup()` 一条，目标每消费一条要么多开一轮、要么在轮中被
 * `agent/inbox/spliced` 拼进来。实测两个互相核对的会话一天各跑 49/51 轮、合计 13 次上下文压缩，
 * 其中 45/49 轮只含 1 条对端消息——即**一条消息 = 一整轮工作**。发起方连着发 7、8 条，
 * 对方就多烧 7、8 轮；而且后发的内容在对方读到之前往往已经过时，那一轮全花在反驳
 * 已经作废的假设上。
 *
 * 所以按 (目标, 发起方) 开一个单槽发件箱：
 *   - 槽里没有在途消息 → 立刻投（保持原有行为，不额外延迟）；
 *   - 已有在途消息 → 后续内容**攒在槽里**，等对方把在途那条那一轮跑完，再合并成一条投；
 *   - 超过 `mergeMaxHoldMs` 还等不到 → 兜底强投一次（宁可多一条，不能永远压着）；
 *   - 攒超过 `maxPendingMessages` / `maxPendingChars` → 直接拒绝，把「压成一条」交回发起方。
 *
 * 合并只发生在**同一个发起方**内部，所以回信仍然是一条回复对应一次投递，不会串到别人身上。
 */
function slotKey(targetId, callerId) {
  return `${targetId}::${callerId || '__anon__'}`;
}

function slotOf(state, targetId, callerId) {
  const key = slotKey(targetId, callerId);
  let slot = state.outbox.get(key);
  if (!slot) {
    slot = {
      key,
      targetId,
      callerId: callerId || '',
      title: '',
      parts: [],
      outstanding: null,
      expectReply: false,
      firstAt: 0,
      pumping: false,
    };
    state.outbox.set(key, slot);
  }
  return slot;
}

/** 槽里现在有多少条「没拿到手」的：在途 1 条 + 攒着的若干条 */
function pendingOf(slot) {
  return (slot?.parts?.length ?? 0) + (slot?.outstanding ? 1 : 0);
}

function pendingCharsOf(slot) {
  return (slot?.parts ?? []).reduce((n, p) => n + (typeof p === 'string' ? p.length : 0), 0);
}

/**
 * 把攒着的几条拼成一条。多条时加分段标题，并明确「冲突以最后一条为准」——
 * 这正是「排队消息在对方读到之前就已过时」那种病灶：接收方必须知道后面还有更新的版本。
 */
function joinParts(parts) {
  const list = (parts ?? []).filter((p) => typeof p === 'string' && p.trim());
  if (list.length === 0) return '';
  if (list.length === 1) return list[0];
  const body = list.map((p, i) => `--- 第 ${i + 1}/${list.length} 条 ---\n${p}`).join('\n\n');
  return [
    `[同一发起方连续发出的 ${list.length} 条，已合并；按顺序处理，后一条覆盖前一条的结论]`,
    '',
    body,
  ].join('\n');
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

/** 超限就拒绝：不入槽、不静默丢弃，把「压成一条」的责任交回调用方 */
function assertWithinCap(slot, text, cfg) {
  const maxMsg = clampInt(cfg.maxPendingMessages, DEFAULTS.maxPendingMessages, 1, 100);
  const maxChars = clampInt(cfg.maxPendingChars, DEFAULTS.maxPendingChars, 200, 200_000);
  const count = (slot.parts?.length ?? 0) + 1;
  const chars = pendingCharsOf(slot) + text.length;
  if (count > maxMsg || chars > maxChars) {
    throw new Error(
      `session_send: 目标那边还有 ${pendingOf(slot)} 条没读完（本槽已攒 ${pendingCharsOf(slot)} 字符），`
        + `这条不再排队（上限 ${maxMsg} 条 / ${maxChars} 字符）。`
        + '先等它回信，或把要补的内容压成一条重发。',
    );
  }
}

/**
 * 在途那条是否已经「跑完那一轮」。
 *
 * 判定沿用 `replyOutcomeSince`（按投递消息 id 认领轮次）：只有 `waiting` / `running`
 * 算还没放行；`replied` / `empty` / `failed` 都算这一轮已经结束，可以让下一条走了。
 * 注意不能只看「有没有被消费」——被消费但那一轮还在跑时，此时投进去会被 splice 进
 * 正在跑的轮里，正是要避免的「半路插话」。
 */
function outstandingSettled(slot, agent) {
  if (!slot.outstanding) return true;
  const outcome = replyOutcomeSince(sessionEvents(agent?.session), {
    messageId: slot.outstanding.messageId,
    fromSeq: slot.outstanding.fromSeq,
  });
  if (outcome.state === 'waiting' || outcome.state === 'running') return false;
  slot.outstanding = null;
  return true;
}

/**
 * 把槽里攒着的合并投出去。返回投递信息，投不了返回 null。
 *
 * `force=true` 时无视「还有在途消息」（超时兜底用）。目标会话不在线时一律不投，
 * 内容留在槽里等下次。
 */
function flushSlot(ctx, cfg, logger, state, slot, { force = false } = {}) {
  if (slot.parts.length === 0) return null;
  const agents = ctx.agents ?? svc(ctx, 'agents');
  const agent = typeof agents?.get === 'function' ? agents.get(slot.targetId) : undefined;
  if (!agent) return null;
  if (!force && !outstandingSettled(slot, agent)) return null;

  const text = joinParts(slot.parts);
  if (!text) {
    slot.parts = [];
    slot.firstAt = 0;
    return null;
  }
  const count = slot.parts.length;
  const expectReply = slot.expectReply;
  const callerId = slot.callerId;
  const fromSeq = sessionEvents(agent?.session).length;
  const messageId = deliver(agent, text);

  slot.parts = [];
  slot.expectReply = false;
  slot.firstAt = 0;
  slot.outstanding = { messageId, fromSeq };

  if (expectReply && callerId) {
    void forwardReply({
      ctx,
      cfg,
      logger,
      state,
      targetId: slot.targetId,
      targetTitle: slot.title,
      callerId,
      messageId,
      fromSeq,
    });
  }
  logger.info(
    `session-messaging: 投递 → ${slot.targetId}（合并 ${count} 条${force ? '，超时兜底强投' : ''}）`,
  );
  return { messageId, count, expectReply };
}

/**
 * 放行循环：只要槽里还有内容就盯着在途那条，跑完就合并投出。
 * 目标不在线 / 一直不跑 → 到 `mergeMaxHoldMs` 兜底强投一次后退出。
 */
async function pumpSlot(ctx, cfg, logger, state, slot) {
  if (slot.pumping) return;
  slot.pumping = true;
  const pollMs = clampInt(cfg.mergePollMs, DEFAULTS.mergePollMs, 20, 10_000);
  const holdMs = clampInt(cfg.mergeMaxHoldMs, DEFAULTS.mergeMaxHoldMs, 0, 3_600_000);
  try {
    while (slot.parts.length > 0) {
      if (!slot.firstAt) slot.firstAt = Date.now(); // 保险：有内容就一定要有起算时间，否则会等不到兜底
      if (flushSlot(ctx, cfg, logger, state, slot)) continue;
      const waited = slot.firstAt ? Date.now() - slot.firstAt : 0;
      if (holdMs === 0 || waited >= holdMs) {
        if (flushSlot(ctx, cfg, logger, state, slot, { force: true })) continue;
        logger.warn(`session-messaging: ${slot.targetId} 不在线，${slot.parts.length} 条留在发件箱`);
        return;
      }
      await sleep(pollMs);
    }
  } catch (err) {
    logger.warn(`session-messaging: 发件箱放行失败: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    slot.pumping = false;
  }
}

// ── 工具定义 ──

function buildFindTool(ctx, cfg, logger) {
  return {
    name: 'session_find',
    description:
      'Find other DSH sessions to delegate work to. Matches by session title (what the user calls it in the app), '
      + 'project directory, or a description of what the session is about. Returns candidates with sessionId, title '
      + 'and cwd; never returns transcript content. Use this BEFORE session_send when the target session is not '
      + 'already identified by an exact sessionId.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Title fragment, project path fragment, or description of the session.' },
        limit: { type: 'integer', description: 'Max candidates to return (default 5).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ambiguous: { type: 'boolean' },
          candidates: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sessionId: { type: 'string' },
                title: { type: 'string' },
                cwd: { type: 'string' },
                snippet: { type: 'string' },
              },
              required: ['sessionId'],
              additionalProperties: false,
            },
          },
          note: { type: 'string' },
        },
        required: ['ambiguous', 'candidates'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const v = value ?? {};
        const lines = (v.candidates ?? []).map((c) => `- ${c.title || '(无标题)'} [${c.sessionId}] ${c.cwd ?? ''}`);
        const head = v.ambiguous ? '命中多个会话（需要用户确认）：' : '命中的会话：';
        return [{ type: 'text', text: [head, ...lines, v.note ?? ''].filter(Boolean).join('\n') }];
      },
    },
    async execute(args, exec) {
      const query = asText(args?.query).trim();
      if (!query) throw new Error('session_find: `query` 不能为空');
      const callerId = sessionIdOf(exec?.agent);
      const catalog = await loadCatalog(ctx, logger);
      const limit = Math.max(1, Math.min(Number(args?.limit) || cfg.maxCandidates, 20));
      const scored = catalog
        .map((entry) => ({ entry, score: scoreEntry(entry, query) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);
      const picked = scored.slice(0, limit).map((x) => x.entry);
      if (picked.length > 0) {
        // 歧义按**全部命中**判，不能按截断后的 picked 判：limit=1 时后者永远唯一
        const exact = scored.filter((x) => isExactTitle(x.entry, query));
        const ambiguous = scored.length > 1 && exact.length !== 1;
        return {
          ambiguous,
          candidates: picked.map(toCandidate),
          note: ambiguous
            ? '候选不唯一：把标题交给用户确认后用 session_send 的完整 sessionId 再发。'
            : `共 ${catalog.length} 个会话。`,
        };
      }

      // 标题/目录没命中 → 退回内容检索（用户常说「那个聊回测的会话」而不是标题）
      let searchError = '';
      try {
        const { method, raw } = await searchByContent(ctx, logger, query, limit);
        const hits = normalizeHits(raw, catalog, limit);
        if (hits.length > 0) {
          return {
            ambiguous: hits.length > 1,
            candidates: hits.map((h) => ({
              sessionId: h.sessionId,
              title: h.title ?? '',
              cwd: h.cwd ?? '',
              ...(h.snippet ? { snippet: h.snippet } : {}),
            })),
            note: `按内容命中（${method}）。用完整 sessionId 发；片段仅供辨认，不要当对方上下文用。`,
          };
        }
        searchError = `${method} 无命中`;
      } catch (err) {
        searchError = err instanceof Error ? err.message : String(err);
      }

      return {
        ambiguous: false,
        candidates: [],
        note: `没命中（共 ${catalog.length} 个会话；内容检索：${searchError}）。换个关键词，或让用户直接给出会话标题。`,
      };
    },
  };
}

function buildSearchTool(ctx, cfg, logger) {
  return {
    name: 'session_search',
    description:
      'Search sessions by content when the user describes what a session was about rather than naming it. '
      + 'Uses the host session search service when available; otherwise falls back to title matching. '
      + 'Returns sessionId + title (+ a short snippet) only — never the whole transcript.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What the session talked about: keywords, task description, error text.' },
        limit: { type: 'integer', description: 'Max hits (default 5).' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          mode: { type: 'string' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sessionId: { type: 'string' },
                title: { type: 'string' },
                cwd: { type: 'string' },
                snippet: { type: 'string' },
              },
              required: ['sessionId'],
              additionalProperties: false,
            },
          },
          note: { type: 'string' },
        },
        required: ['mode', 'hits'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const v = value ?? {};
        const lines = (v.hits ?? []).map(
          (h) => `- ${h.title || '(无标题)'} [${h.sessionId}]${h.snippet ? `\n  ${h.snippet}` : ''}`,
        );
        return [{ type: 'text', text: [`检索方式：${v.mode}`, ...lines, v.note ?? ''].filter(Boolean).join('\n') }];
      },
    },
    async execute(args) {
      const query = asText(args?.query).trim();
      if (!query) throw new Error('session_search: `query` 不能为空');
      const limit = Math.max(1, Math.min(Number(args?.limit) || cfg.maxCandidates, 20));
      const catalog = await loadCatalog(ctx, logger);

      // 1. 宿主全文检索（SessionSearchRequest 只认 query/limit/filters/cursor）
      let searchError = '';
      try {
        const { method, raw } = await searchByContent(ctx, logger, query, limit);
        const hits = normalizeHits(raw, catalog, limit);
        if (hits.length > 0) return { mode: `sessionQuery.${method}`, hits };
        searchError = `${method} 无命中`;
      } catch (err) {
        searchError = err instanceof Error ? err.message : String(err);
      }

      // 2. 降级：标题/目录匹配
      const scored = catalog
        .map((entry) => ({ entry, score: scoreEntry(entry, query) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
      return {
        mode: 'title-only',
        hits: scored.map((x) => toCandidate(x.entry)),
        note: `全文检索不可用（${searchError}），只按标题/目录匹配；共 ${catalog.length} 个会话。`,
      };
    },
  };
}

/** 归一化检索结果（数组/分页对象/Map 都吃），并补上标题与片段 */
function normalizeHits(raw, catalog, limit) {
  const hits = [];
  const push = (id, title, snippet) => {
    const sessionId = asText(id);
    if (!sessionId || hits.length >= limit || hits.some((h) => h.sessionId === sessionId)) return;
    const entry = catalog.find((e) => e.sessionId === sessionId);
    hits.push({
      sessionId,
      title: asText(title) || entry?.title || '',
      cwd: entry?.cwd ?? '',
      ...(snippet ? { snippet: snippet.slice(0, 160) } : {}),
    });
  };
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.hits)
      ? raw.hits
      : Array.isArray(raw?.items)
        ? raw.items
        : Array.isArray(raw?.sessions)
          ? raw.sessions
          : [];
  for (const item of list) {
    if (typeof item === 'string') push(item);
    else if (item && typeof item === 'object') {
      // SessionSearchHit = SessionRecord + bestMatch（bestMatch 带 snippet）
      const best = item.bestMatch ?? item.match ?? {};
      push(
        item.sessionId ?? item.id ?? item.session?.id ?? best.sessionId,
        pickTitle(item),
        asText(item.snippet ?? item.excerpt ?? item.preview ?? best.snippet) || collectText(item, []).join(' '),
      );
    }
  }
  return hits;
}

function buildSendTool(ctx, cfg, logger, state) {
  return {
    name: 'session_send',
    description:
      'Send an instruction to another DSH session. Contexts stay isolated: only this text is delivered, the peer '
      + 'transcript is never merged. With expect_reply (default true) the peer\'s final answer is delivered back to this '
      + 'session as a "[会话回复]" message once its turn finishes. IMPORTANT: sends to the same peer are serialized — if '
      + 'the peer has not finished the previous message yet, this text is held in an outbox and delivered merged with '
      + 'whatever else you add, once the peer finishes. So do NOT resend or spam: put everything you have to say in one '
      + 'message, and check the returned `pending` count before adding more. Exceeding the per-peer backlog cap is '
      + 'rejected with an error.',
    parameters: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Exact sessionId or a unique title fragment of the target session.' },
        message: { type: 'string', description: 'The instruction. Pointer style: what to do, where the artifact goes, acceptance criteria.' },
        expect_reply: { type: 'boolean', description: 'Wait for the peer to finish and deliver its answer back (default true).' },
      },
      required: ['session', 'message'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          busy: { type: 'boolean' },
          expectReply: { type: 'boolean' },
          delivered: { type: 'boolean' },
          merged: { type: 'integer' },
          pending: { type: 'integer' },
          note: { type: 'string' },
        },
        required: ['ok', 'sessionId'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const v = value ?? {};
        const who = v.title || v.sessionId;
        if (!v.ok) return [{ type: 'text', text: `发送失败：${v.note ?? ''}` }];
        if (!v.delivered) return [{ type: 'text', text: `已存入发件箱（「${who}」还有 ${v.pending ?? 0} 条待送达）` }];
        const merged = v.merged && v.merged > 1 ? `（合并 ${v.merged} 条）` : '';
        return [
          {
            type: 'text',
            text: `已投递给会话「${who}」${merged}${v.busy ? '（对方正忙，已排队到下一轮）' : ''}${v.expectReply ? '，等它回话' : ''}`,
          },
        ];
      },
    },
    async execute(args, exec) {
      const message = asText(args?.message);
      if (!message.trim()) throw new Error('session_send: `message` 不能为空');
      const callerId = sessionIdOf(exec?.agent);
      const target = await resolveTarget(ctx, cfg, logger, args?.session, callerId);
      if (target.sessionId === callerId) throw new Error('session_send: 不能给自己发消息');

      const { agent } = await obtainAgent(ctx, logger, target.sessionId);
      const busy = isBusy(agent);
      const expectReply = args?.expect_reply !== false;

      const slot = slotOf(state, target.sessionId, callerId);
      slot.title = target.title || slot.title;
      assertWithinCap(slot, message, cfg); // 超限先拒绝：不入槽、不静默丢
      if (slot.parts.length === 0) slot.firstAt = Date.now();
      slot.parts.push(message);
      slot.expectReply = slot.expectReply || expectReply;
      rememberSender(state, target.sessionId, callerId);

      // 槽空且没有在途消息 → 立刻投（行为与旧版一致，不额外延迟）；
      // 否则攒着，等对方把在途那条那一轮跑完，再合并成一条投。
      const flushed = flushSlot(ctx, cfg, logger, state, slot);
      if (!flushed) void pumpSlot(ctx, cfg, logger, state, slot);
      const pending = pendingOf(slot);
      return {
        ok: true,
        sessionId: target.sessionId,
        title: target.title ?? '',
        busy,
        expectReply,
        delivered: Boolean(flushed),
        merged: flushed && flushed.count > 1 ? flushed.count : 0,
        pending,
        note: flushed
          ? (flushed.count > 1
            ? `已投递（合并了 ${flushed.count} 条）。对方的最终答复会以「[会话回复]」消息回到这里。`
            : '已投递。对方的最终答复会以「[会话回复]」消息回到这里。')
          : `已存入发件箱（这条会话累计 ${pending} 条待送达）：对方还没跑完在途那条，跑完会自动合并投递，`
            + '不用重发、也别再连发。',
      };
    },
  };
}

function buildReplyTool(ctx, cfg, logger, state) {
  return {
    name: 'session_reply',
    description:
      'Reply back to the session that last sent you an instruction (or an explicit session). Use it when the peer '
      + 'asked a question and is waiting, or to report a result. Keeps contexts isolated.',
    parameters: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Target sessionId or unique title fragment. Omit to reply to the last sender.' },
        message: { type: 'string', description: 'The reply body.' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['ok', 'sessionId'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const v = value ?? {};
        return [{ type: 'text', text: v.ok ? `已回话给「${v.title || v.sessionId}」` : `回话失败：${v.note ?? ''}` }];
      },
    },
    async execute(args, exec) {
      const message = asText(args?.message);
      if (!message.trim()) throw new Error('session_reply: `message` 不能为空');
      const callerId = sessionIdOf(exec?.agent);
      const spec = asText(args?.to).trim() || defaultReplyTarget(state, callerId);
      if (!spec) {
        throw new Error('session_reply: 不知道回给谁。请传 `to`（对方 sessionId 或标题），或先用 session_find 定位。');
      }
      const target = await resolveTarget(ctx, cfg, logger, spec, callerId);
      const { agent } = await obtainAgent(ctx, logger, target.sessionId);
      deliver(agent, `[会话回复 · ${callerId || '另一会话'}]\n${message}`);
      consumeSender(state, callerId, target.sessionId);
      logger.info(`session-messaging: 回话 → ${target.sessionId}`);
      return { ok: true, sessionId: target.sessionId, title: target.title ?? '', note: '' };
    },
  };
}

// ── 插件入口 ──

export async function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const logger = ctx.logger ?? console;
  const state = { pendingSenders: new Map(), lastTargetOf: new Map(), outbox: new Map() };

  const tools = svc(ctx, 'tools');
  if (!tools || typeof tools.register !== 'function') {
    logger.warn('session-messaging: tools 服务不可用，工具未注册');
    return;
  }

  for (const def of [
    buildFindTool(ctx, cfg, logger),
    buildSearchTool(ctx, cfg, logger),
    buildSendTool(ctx, cfg, logger, state),
    buildReplyTool(ctx, cfg, logger, state),
  ]) {
    try {
      tools.register(def);
    } catch (err) {
      logger.error(`session-messaging: 注册 ${def.name} 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 系统提示段落：让所有预设/会话都懂跨会话协作的说话方式
  if (cfg.promptSection !== false) {
    try {
      ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const assembled = await next();
        const sections = Array.isArray(assembled?.sections) ? assembled.sections : [];
        return { ...assembled, sections: [...sections, { name: 'session-messaging:howto', order: 70, text: PROMPT_SECTION }] };
      });
    } catch (err) {
      logger.warn(`session-messaging: 系统提示注入失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  logger.info('session-messaging: 已注册 session_find / session_search / session_send / session_reply');
}

/** 纯函数导出给单测用（宿主不会读这个字段） */
export const __test = {
  PROMPT_SECTION,
  DEFAULTS,
  TURN_END_FAILURE,
  scoreEntry,
  isStrongMatch,
  isExactTitle,
  collectText,
  sessionEvents,
  turnOf,
  assistantTextOf,
  endReasonOf,
  replyOutcomeSince,
  isBusy,
  sessionIdOf,
  pickTitle,
  absorbTitles,
  readTitleFromProjectionCache,
  normalizeHits,
  loadCatalog,
  resolveTarget,
  rememberSender,
  defaultReplyTarget,
  consumeSender,
  slotKey,
  slotOf,
  pendingOf,
  pendingCharsOf,
  joinParts,
  clampInt,
  assertWithinCap,
  outstandingSettled,
  flushSlot,
  pumpSlot,
};
