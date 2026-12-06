/**
 * session-messaging 单测：只测纯函数与 apply() 的装配（不碰真实宿主）。
 * 运行：node --test test/
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { apply, name, inject, __test } from '../lib/index.js';

const {
  PROMPT_SECTION,
  scoreEntry,
  isStrongMatch,
  collectText,
  turnOf,
  assistantTextOf,
  endReasonOf,
  replyOutcomeSince,
  isBusy,
  sessionIdOf,
  pickTitle,
  absorbTitles,
  normalizeHits,
  resolveTarget,
  rememberSender,
  defaultReplyTarget,
  consumeSender,
  slotKey,
  slotOf,
  pendingOf,
  pendingCharsOf,
  joinParts,
  assertWithinCap,
  outstandingSettled,
} = __test;

// ── 宿主真实事件形状（@deepseek-ai/dsh-session 的 SessionEventMap） ──
// 事件是 { type, seq, time, data:{…} }，正文在 data.message.content[]

function evTurnStart(turn, seq = 0) {
  return { type: 'turn/start', seq, time: 0, data: { turn } };
}

function evAssistant(turn, text, seq = 0, step = 1) {
  return {
    type: 'assistant/message',
    seq,
    time: 0,
    data: { turn, step, message: { content: [{ type: 'text', text }] } },
  };
}

function evTurnEnd(turn, seq = 0, kind = 'completed') {
  return { type: 'turn/end', seq, time: 0, data: { turn, reason: { kind } } };
}

// 宿主在「消费这条消息的那一轮」的模型步里写入这条事件，id 就是投递时的 message.id
function evUserMessage(id, seq = 0) {
  return {
    type: 'user/message',
    seq,
    time: 0,
    data: { id, role: 'user', content: [{ type: 'text', text: '指令' }], source: { kind: 'user' } },
  };
}

// ── 宿主替身 ──

function makeCtx({ sessions = [], titles = new Map(), agents = new Map(), extra = {} } = {}) {
  const registered = [];
  const handlers = new Map();
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    agents: {
      get: (id) => agents.get(id),
      resume: async ({ resumeSessionId }) => {
        const agent = { id: resumeSessionId, whenIdle: async () => {}, followup() {} };
        agents.set(resumeSessionId, agent);
        return { agent, dispose: async () => {} };
      },
    },
    get(serviceName) {
      if (serviceName === 'tools') return { register: (def) => registered.push(def) };
      if (serviceName === 'sessionPersistence') {
        return { list: async () => sessions.map((s) => ({ header: { id: s.sessionId, cwd: s.cwd }, sizeBytes: 0 })) };
      }
      if (serviceName === 'sessionQuery') return { readTitleSnapshots: async (ids) => ids.map((id) => ({ sessionId: id, title: titles.get(id) })) };
      return extra[serviceName];
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
    __registered: registered,
    __handlers: handlers,
  };
  return ctx;
}

test('插件元数据：名字与注入项符合约定', () => {
  assert.equal(name, 'session-messaging');
  assert.deepEqual(inject, ['agents']);
  assert.match(PROMPT_SECTION, /session_find/);
  assert.match(PROMPT_SECTION, /不许猜/);
});

// ── 打分与目录 ──

test('scoreEntry：标题精确 > 标题包含 > 目录包含 > 无命中', () => {
  const entry = { sessionId: 's1', title: '指标口径梳理', cwd: 'D:\\work\\demo' };
  assert.ok(scoreEntry(entry, '指标口径梳理') > scoreEntry(entry, '指标口径'));
  assert.ok(scoreEntry(entry, '指标口径') > scoreEntry(entry, 'demo'));
  assert.equal(scoreEntry(entry, '跟本会话无关的词'), 0);
  assert.equal(scoreEntry(entry, '   '), 0);
});

test('scoreEntry：中文逐字覆盖算弱命中（用户只记得几个字时也能找到）', () => {
  const entry = { sessionId: 's1', title: '月度报告提纲', cwd: '' };
  assert.ok(scoreEntry(entry, '月度报告') >= 60);
  assert.ok(scoreEntry(entry, '提纲报告') > 0);
  assert.equal(scoreEntry(entry, '完全无关'), 0);
});

test('pickTitle / absorbTitles：吃字符串、对象、Map、数组', () => {
  assert.equal(pickTitle('标题A'), '标题A');
  assert.equal(pickTitle({ title: '标题B' }), '标题B');
  assert.equal(pickTitle({ text: '标题C' }), '标题C');
  assert.equal(pickTitle({ header: { title: '标题D' } }), '标题D');
  assert.equal(pickTitle({ nope: 1 }), '');

  const into = new Map();
  absorbTitles(new Map([['a', { title: 'A' }]]), into);
  absorbTitles([{ sessionId: 'b', title: 'B' }], into);
  absorbTitles({ c: { title: 'C' } }, into);
  assert.deepEqual([...into.keys()].sort(), ['a', 'b', 'c']);
});

test('normalizeHits：去重、补标题、截断片段、遵守 limit', () => {
  const catalog = [{ sessionId: 's1', title: '已知标题', cwd: 'D:\\x' }];
  const hits = normalizeHits(
    [
      { sessionId: 's1', snippet: 'x'.repeat(500) },
      { id: 's2', title: '标题2' },
      { sessionId: 's1' },
      { sessionId: 's3' },
    ],
    catalog,
    2,
  );
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, '已知标题'); // 目录里有的用目录标题
  assert.ok((hits[0].snippet ?? '').length <= 160);
  assert.equal(hits[1].title, '标题2');
});

// ── 事件与状态 ──

test('collectText：递归取 text 片段', () => {
  const ev = {
    type: 'assistant/message',
    message: { content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] },
  };
  assert.deepEqual(collectText(ev, []), ['第一段', '第二段']);
  assert.deepEqual(collectText({ content: 'plain' }, []), []);
});

test('collectText：真实事件形状（正文在 data.message.content 里）', () => {
  const ev = evAssistant(3, '真实正文');
  assert.deepEqual(collectText(ev, []), ['真实正文']);
  assert.equal(assistantTextOf(ev), '真实正文');
  // 工具调用块不算正文
  const mixed = {
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { content: [{ type: 'tool-call', name: 'pwsh' }, { type: 'text', text: '结果' }] } },
  };
  assert.equal(assistantTextOf(mixed), '结果');
});

test('turnOf：从 data.turn 取轮次号', () => {
  assert.equal(turnOf(evTurnStart(7)), 7);
  assert.equal(turnOf(evTurnEnd(8)), 8);
  assert.equal(turnOf({ type: 'user/message', data: {} }), undefined);
  assert.equal(turnOf(undefined), undefined);
});

// ── 认领「我这条消息那一轮」：按 user/message 的 id 关联 ──

test('replyOutcomeSince：按消息 id 认领轮次，只取那一轮的正文', () => {
  const events = [
    evTurnStart(1), evAssistant(1, '上一轮的旧回答'), evTurnEnd(1), // 投递前
    evTurnStart(2), evUserMessage('m-1'), evAssistant(2, '中间过程'),
    evAssistant(2, '这一轮的最终回答'), evTurnEnd(2),
  ];
  const out = replyOutcomeSince(events, { messageId: 'm-1', fromSeq: 3, maxChars: 4000 });
  assert.equal(out.turn, 2);
  assert.equal(out.state, 'replied');
  assert.equal(out.text, '这一轮的最终回答');
});

test('replyOutcomeSince：还没被任何一轮消费 → waiting，不许把上一轮中途的正文当回话', () => {
  // 投递时对方还在跑上一轮：我的 user/message 尚未写入日志
  const events = [evTurnStart(1), evAssistant(1, '正在跑的上一轮')];
  const out = replyOutcomeSince(events, { messageId: 'm-1', fromSeq: 2, maxChars: 4000 });
  assert.equal(out.state, 'waiting');
  assert.equal(out.text, '');
});

test('replyOutcomeSince：已被消费但那一轮没结束 → running', () => {
  const events = [evTurnStart(1), evUserMessage('m-1'), evAssistant(1, '半截')];
  const out = replyOutcomeSince(events, { messageId: 'm-1', fromSeq: 0, maxChars: 4000 });
  assert.equal(out.state, 'running');
  assert.equal(out.text, '');
  assert.equal(out.turn, 1);
});

test('replyOutcomeSince：这一轮正常收尾但没正文 → empty', () => {
  const events = [evTurnStart(1), evUserMessage('m-1'), evTurnEnd(1)];
  const out = replyOutcomeSince(events, { messageId: 'm-1', fromSeq: 0, maxChars: 4000 });
  assert.equal(out.state, 'empty');
  assert.equal(out.text, '');
});

test('replyOutcomeSince：两个发起方先后入队 → 各自认领各自的轮次（不串轮）', () => {
  const events = [
    evTurnStart(1),
    evUserMessage('m-A'), evAssistant(1, 'A 这一单的结果'), evTurnEnd(1),
    evTurnStart(2),
    evUserMessage('m-B'), evAssistant(2, 'B 这一单的结果'), evTurnEnd(2),
  ];
  const a = replyOutcomeSince(events, { messageId: 'm-A', fromSeq: 0, maxChars: 4000 });
  const b = replyOutcomeSince(events, { messageId: 'm-B', fromSeq: 0, maxChars: 4000 });
  assert.equal(a.text, 'A 这一单的结果');
  assert.equal(b.text, 'B 这一单的结果');
  assert.equal(a.turn, 1);
  assert.equal(b.turn, 2);
});

test('replyOutcomeSince：轮次非正常结束 → failed，半截输出不许冒充最终答复', () => {
  const events = [
    evTurnStart(1), evUserMessage('m-1'), evAssistant(1, '我先检查一下'),
    evTurnEnd(1, 0, 'error'),
  ];
  const out = replyOutcomeSince(events, { messageId: 'm-1', fromSeq: 0, maxChars: 4000 });
  assert.equal(out.state, 'failed');
  assert.equal(out.reason, 'error');
  assert.equal(out.text, '我先检查一下');
});

test('replyOutcomeSince：data.message.id 形状也认得出', () => {
  const events = [
    evTurnStart(1),
    { type: 'user/message', seq: 1, time: 0, data: { message: { id: 'm-2', content: [] } } },
    evAssistant(1, '答案'),
    evTurnEnd(1),
  ];
  assert.equal(replyOutcomeSince(events, { messageId: 'm-2', fromSeq: 0 }).text, '答案');
});

test('endReasonOf：兼容对象与字符串两种 reason 形状', () => {
  assert.equal(endReasonOf({ data: { reason: { kind: 'completed' } } }), 'completed');
  assert.equal(endReasonOf({ data: { reason: 'aborted' } }), 'aborted');
  assert.equal(endReasonOf({ data: {} }), undefined);
});

test('isBusy / sessionIdOf', () => {
  assert.equal(isBusy({ status: 'idle' }), false);
  assert.equal(isBusy({ status: 'idled' }), false);
  assert.equal(isBusy({ status: 'running' }), true);
  assert.equal(isBusy({}), false);
  assert.equal(sessionIdOf({ id: 'abc' }), 'abc');
  assert.equal(sessionIdOf({ session: { id: 'def' } }), 'def');
  assert.equal(sessionIdOf(undefined), '');
});

// ── 目标定位（禁止猜） ──

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const cfg = { maxCandidates: 5 };

test('resolveTarget：完整 sessionId 直接命中', async () => {
  const ctx = makeCtx({ sessions: [{ sessionId: 's1', cwd: 'D:\\a' }], titles: new Map([['s1', '甲']]) });
  const hit = await resolveTarget(ctx, cfg, logger, 's1', 'me');
  assert.equal(hit.sessionId, 's1');
});

test('resolveTarget：标题唯一命中', async () => {
  const ctx = makeCtx({
    sessions: [{ sessionId: 's1', cwd: 'D:\\a' }, { sessionId: 's2', cwd: 'D:\\b' }],
    titles: new Map([['s1', '指标口径梳理'], ['s2', '周报整理']]),
  });
  const hit = await resolveTarget(ctx, cfg, logger, '指标口径梳理', 'me');
  assert.equal(hit.sessionId, 's1');
});

test('resolveTarget：多命中必须报错并列出候选', async () => {
  const ctx = makeCtx({
    sessions: [{ sessionId: 's1', cwd: 'D:\\a' }, { sessionId: 's2', cwd: 'D:\\b' }],
    titles: new Map([['s1', '回测-甲'], ['s2', '回测-乙']]),
  });
  await assert.rejects(() => resolveTarget(ctx, cfg, logger, '回测', 'me'), /命中 2 个会话.*不能猜/s);
});

test('resolveTarget：找不到时报错并给最近会话提示', async () => {
  const ctx = makeCtx({ sessions: [{ sessionId: 's1', cwd: 'D:\\a' }], titles: new Map([['s1', '甲']]) });
  await assert.rejects(() => resolveTarget(ctx, cfg, logger, 'zzz', 'me'), /没找到匹配/);
});

test('resolveTarget：空目标直接报错', async () => {
  const ctx = makeCtx();
  await assert.rejects(() => resolveTarget(ctx, cfg, logger, '  ', 'me'), /目标会话为空/);
});

// ── 装配 ──

test('resolveTarget：两条都精确命中标题时不许直接选（哪怕一条多拿目录加分）', async () => {
  const ctx = makeCtx({
    sessions: [{ sessionId: 's1', cwd: '' }, { sessionId: 's2', cwd: 'D:\\周报整理' }],
    titles: new Map([['s1', '周报整理'], ['s2', '周报整理']]),
  });
  await assert.rejects(() => resolveTarget(ctx, cfg, logger, '周报整理', 'me'), /不能猜/);
});

test('resolveTarget：唯一但只是逐字覆盖的弱匹配 → 要求确认，不直接投', async () => {
  const entry = { sessionId: 's1', cwd: '', title: '戊甲丙' };
  assert.equal(isStrongMatch(entry, '甲乙丙丁戊'), false, '零散字面重合不算强匹配');
  const ctx = makeCtx({
    sessions: [{ sessionId: 's1', cwd: '' }],
    titles: new Map([['s1', '戊甲丙']]),
  });
  await assert.rejects(() => resolveTarget(ctx, cfg, logger, '甲乙丙丁戊', 'me'), /弱匹配/);
});

test('session_find：limit=1 时也要如实报歧义（按全部命中判，不按截断后判）', async () => {
  const ctx = makeCtx({
    sessions: [{ sessionId: 's1', cwd: 'D:\\a' }, { sessionId: 's2', cwd: 'D:\\b' }],
    titles: new Map([['s1', '回测-甲'], ['s2', '回测-乙']]),
  });
  await apply(ctx, {});
  const find = ctx.__registered.find((d) => d.name === 'session_find');
  const value = await find.execute({ query: '回测', limit: 1 }, { agent: { id: 'me' } });
  assert.equal(value.candidates.length, 1);
  assert.equal(value.ambiguous, true, 'limit 截断不能把「多命中」说成唯一');
});

test('apply：注册 4 个工具 + 注入系统提示段', async () => {
  const ctx = makeCtx();
  await apply(ctx, {});
  const names = ctx.__registered.map((d) => d.name).sort();
  assert.deepEqual(names, ['session_find', 'session_reply', 'session_search', 'session_send']);
  for (const def of ctx.__registered) {
    assert.equal(def.parameters.type, 'object');
    assert.equal(typeof def.execute, 'function');
    assert.equal(typeof def.output.render, 'function');
    assert.ok(def.description.length > 40, `${def.name} 描述太短`);
  }

  const assemble = ctx.__handlers.get('system-prompt/assemble');
  assert.equal(typeof assemble, 'function');
  const assembled = await assemble({}, { agent: {} }, async () => ({ sections: [{ name: 'base', text: 'x' }] }));
  assert.equal(assembled.sections.length, 2);
  assert.equal(assembled.sections[1].name, 'session-messaging:howto');
  assert.match(assembled.sections[1].text, /session_send/);
});

test('apply：promptSection=false 时不注入提示段', async () => {
  const ctx = makeCtx();
  await apply(ctx, { promptSection: false });
  assert.equal(ctx.__handlers.has('system-prompt/assemble'), false);
  assert.equal(ctx.__registered.length, 4);
});

test('apply：tools 服务缺失时优雅退出（不抛错）', async () => {
  const ctx = { logger: { info() {}, warn() {}, error() {} }, agents: { get: () => undefined, resume: async () => {} }, get: () => undefined, on() {} };
  await apply(ctx, {});
});

test('session_send：投递文本进 followup，忙则排队标记', async () => {
  const sent = [];
  const target = { id: 's2', status: 'running', followup: (m) => sent.push(m), whenIdle: async () => {} };
  const callerSend = [];
  const caller = { id: 's1', whenIdle: async () => {}, followup: (m) => callerSend.push(m) };
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', caller], ['s2', target]]),
  });
  await apply(ctx, { replyTimeoutMs: 50 });
  const def = ctx.__registered.find((d) => d.name === 'session_send');
  const value = await def.execute({ session: '目标会话', message: '跑一下上周的回测', expect_reply: false }, { agent: caller });
  assert.equal(value.ok, true);
  assert.equal(value.sessionId, 's2');
  assert.equal(value.busy, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content[0].text, '跑一下上周的回测');
  assert.deepEqual(sent[0].source, { kind: 'user' });
  // 宿主把 followup 的入参原样落盘成 user/message 事件，载入时校验
  // identified message（id 非空字符串 + role 匹配事件类型）。
  assert.equal(typeof sent[0].id, 'string');
  assert.ok(sent[0].id.length > 0, '投递的消息必须自带 id');
  assert.equal(sent[0].role, 'user');
});

test('session_send：expect_reply 会把对方这一轮的最终回答投回发起方', async () => {
  const targetSend = [];
  const events = [evTurnStart(1), evAssistant(1, '上一轮的话'), evTurnEnd(1)]; // 投递前已有一轮
  let whenIdleCalls = 0;
  const target = {
    id: 's2',
    status: 'idle',
    session: { snapshotEvents: () => events },
    followup: (m) => {
      targetSend.push(m);
      // 模拟宿主：消息排队后异步跑一轮，并在那一轮的模型步里写入 user/message
      setTimeout(() => {
        events.push(evTurnStart(2));
        events.push(evUserMessage(m.id));
        events.push(evAssistant(2, '回测跑完了，报告在 D:\\out\\r.md'));
        events.push(evTurnEnd(2));
      }, 5);
    },
    // 若实现退回用 whenIdle 判断「这一轮跑完了」，这里立刻返回 → 会拿到上一轮的文本
    whenIdle: () => {
      whenIdleCalls += 1;
      return Promise.resolve();
    },
  };
  const callerSend = [];
  const caller = { id: 's1', whenIdle: async () => {}, followup: (m) => callerSend.push(m) };
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', caller], ['s2', target]]),
  });
  await apply(ctx, { replyTimeoutMs: 2000, replyPollMs: 10 });
  const def = ctx.__registered.find((d) => d.name === 'session_send');
  await def.execute({ session: 's2', message: '跑回测' }, { agent: caller });
  assert.equal(targetSend.length, 1);
  // 等异步转发落地
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(callerSend.length, 1);
  assert.match(callerSend[0].content[0].text, /\[会话回复 · 目标会话\]/);
  assert.match(callerSend[0].content[0].text, /报告在 D:\\out\\r\.md/);
  assert.doesNotMatch(callerSend[0].content[0].text, /上一轮的话/);
  assert.doesNotMatch(callerSend[0].content[0].text, /没有产出正文/);
  assert.equal(whenIdleCalls, 0, '不该再用 whenIdle 判断轮次是否结束');
});

test('session_send：对方这一轮没产出正文时如实回执（不是空转发）', async () => {
  const events = [];
  const target = {
    id: 's2',
    status: 'idle',
    session: { snapshotEvents: () => events },
    followup: (m) => {
      setTimeout(() => {
        events.push(evTurnStart(1));
        events.push(evUserMessage(m.id));
        events.push(evTurnEnd(1));
      }, 5);
    },
    whenIdle: async () => {},
  };
  const callerSend = [];
  const caller = { id: 's1', followup: (m) => callerSend.push(m) };
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', caller], ['s2', target]]),
  });
  await apply(ctx, { replyTimeoutMs: 2000, replyPollMs: 10 });
  const def = ctx.__registered.find((d) => d.name === 'session_send');
  await def.execute({ session: 's2', message: '跑回测' }, { agent: caller });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(callerSend.length, 1);
  assert.match(callerSend[0].content[0].text, /没有产出正文/);
});

test('session_send：对方一直没开跑 → 超时提示（不是「没有正文」）', async () => {
  const target = {
    id: 's2',
    status: 'idle',
    session: { snapshotEvents: () => [] },
    followup: () => {},
    whenIdle: async () => {},
  };
  const callerSend = [];
  const caller = { id: 's1', followup: (m) => callerSend.push(m) };
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', caller], ['s2', target]]),
  });
  await apply(ctx, { replyTimeoutMs: 60, replyPollMs: 10 });
  const def = ctx.__registered.find((d) => d.name === 'session_send');
  await def.execute({ session: 's2', message: '跑回测' }, { agent: caller });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(callerSend.length, 1);
  assert.match(callerSend[0].content[0].text, /\[会话回复超时\]/);
});

test('session_send：两个发起方先后投给同一目标 → 各自收到自己那一单的答复（不串轮）', async () => {
  const events = [];
  let turnNo = 0;
  const target = {
    id: 't',
    status: 'idle',
    session: { snapshotEvents: () => events },
    followup: (m) => {
      const turn = ++turnNo;
      setTimeout(() => {
        events.push(evTurnStart(turn));
        events.push(evUserMessage(m.id));
        events.push(evAssistant(turn, `第${turn}单的结果`));
        events.push(evTurnEnd(turn));
      }, 5 * turn);
    },
    whenIdle: async () => {},
  };
  const gotA = [];
  const gotB = [];
  const a = { id: 's1', followup: (m) => gotA.push(m), whenIdle: async () => {} };
  const b = { id: 's3', followup: (m) => gotB.push(m), whenIdle: async () => {} };
  const ctx = makeCtx({
    sessions: [{ sessionId: 't', cwd: 'D:\\a' }],
    titles: new Map([['t', '目标会话']]),
    agents: new Map([['s1', a], ['s3', b], ['t', target]]),
  });
  await apply(ctx, { replyTimeoutMs: 2000, replyPollMs: 10 });
  const send = ctx.__registered.find((d) => d.name === 'session_send');
  await send.execute({ session: '目标会话', message: 'A 的活儿' }, { agent: a });
  await send.execute({ session: '目标会话', message: 'B 的活儿' }, { agent: b });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(gotA.length, 1);
  assert.equal(gotB.length, 1);
  assert.match(gotA[0].content[0].text, /第1单的结果/);
  assert.match(gotB[0].content[0].text, /第2单的结果/);
  assert.doesNotMatch(gotA[0].content[0].text, /第2单/);
  assert.doesNotMatch(gotB[0].content[0].text, /第1单/);
});

test('session_send：对方那一轮非正常结束 → 报异常，不冒充成功回话', async () => {
  const events = [];
  const target = {
    id: 't',
    status: 'idle',
    session: { snapshotEvents: () => events },
    followup: (m) => {
      setTimeout(() => {
        events.push(evTurnStart(1));
        events.push(evUserMessage(m.id));
        events.push(evAssistant(1, '我先检查一下'));
        events.push(evTurnEnd(1, 0, 'error'));
      }, 5);
    },
    whenIdle: async () => {},
  };
  const got = [];
  const caller = { id: 's1', followup: (m) => got.push(m), whenIdle: async () => {} };
  const ctx = makeCtx({
    sessions: [{ sessionId: 't', cwd: 'D:\\a' }],
    titles: new Map([['t', '目标会话']]),
    agents: new Map([['s1', caller], ['t', target]]),
  });
  await apply(ctx, { replyTimeoutMs: 2000, replyPollMs: 10 });
  const send = ctx.__registered.find((d) => d.name === 'session_send');
  await send.execute({ session: '目标会话', message: '跑一下' }, { agent: caller });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(got.length, 1);
  assert.match(got[0].content[0].text, /\[会话回复异常\]/);
  assert.match(got[0].content[0].text, /error/);
  assert.match(got[0].content[0].text, /不能当成任务已完成/);
});

test('session_send：给自己发消息被拒绝', async () => {
  const caller = { id: 's1', followup() {}, whenIdle: async () => {} };
  const ctx = makeCtx({ sessions: [{ sessionId: 's1', cwd: 'D:\\a' }], titles: new Map([['s1', '自己']]), agents: new Map([['s1', caller]]) });
  await apply(ctx, {});
  const def = ctx.__registered.find((d) => d.name === 'session_send');
  await assert.rejects(() => def.execute({ session: 's1', message: 'hi' }, { agent: caller }), /不能给自己发消息/);
});

test('session_reply：默认回给上一个找我的人', async () => {
  const sender = { id: 's1', followup() {}, whenIdle: async () => {} };
  const replier = { id: 's2', followup() {}, whenIdle: async () => {} };
  const got = [];
  const sentToReplier = [];
  sender.followup = (m) => got.push(m);
  replier.followup = (m) => sentToReplier.push(m);
  const ctx = makeCtx({
    sessions: [{ sessionId: 's1', cwd: 'D:\\a' }, { sessionId: 's2', cwd: 'D:\\b' }],
    titles: new Map([['s1', '发起方'], ['s2', '执行方']]),
    agents: new Map([['s1', sender], ['s2', replier]]),
  });
  await apply(ctx, {});
  const send = ctx.__registered.find((d) => d.name === 'session_send');
  const reply = ctx.__registered.find((d) => d.name === 'session_reply');
  await send.execute({ session: '执行方', message: '跑一下', expect_reply: false }, { agent: sender });
  const value = await reply.execute({ message: '跑完了' }, { agent: replier });
  assert.equal(value.ok, true);
  assert.equal(value.sessionId, 's1');
  assert.equal(got.length, 1);
  // 回复头标注的是「谁回的」（回话方 sessionId），接收方据此判断来源
  assert.match(got[0].content[0].text, /^\[会话回复 · s2\]/);
  assert.match(got[0].content[0].text, /跑完了/);
  // 回执同样是 user/message，同样要带 id/role（见上一条测试的说明）
  assert.equal(typeof got[0].id, 'string');
  assert.ok(got[0].id.length > 0, '回执消息必须自带 id');
  assert.equal(got[0].role, 'user');
  // 两条消息各用各的 id，不能复用（复用等于同一个 message 出现两次）
  assert.notEqual(got[0].id, sentToReplier[0].id);
});

test('session_reply：后一个发起方入队不会劫持前一个的默认回信对象', async () => {
  const toA = [];
  const toB = [];
  const a = { id: 's1', followup: (m) => toA.push(m), whenIdle: async () => {} };
  const b = { id: 's3', followup: (m) => toB.push(m), whenIdle: async () => {} };
  const x = { id: 's2', followup: () => {}, whenIdle: async () => {} };
  const ctx = makeCtx({
    sessions: [
      { sessionId: 's1', cwd: 'D:\\a' },
      { sessionId: 's3', cwd: 'D:\\c' },
      { sessionId: 's2', cwd: 'D:\\b' },
    ],
    titles: new Map([['s1', '发起方A'], ['s3', '发起方B'], ['s2', '执行方']]),
    agents: new Map([['s1', a], ['s3', b], ['s2', x]]),
  });
  await apply(ctx, {});
  const send = ctx.__registered.find((d) => d.name === 'session_send');
  const reply = ctx.__registered.find((d) => d.name === 'session_reply');
  await send.execute({ session: '执行方', message: 'A 的活儿', expect_reply: false }, { agent: a });
  await send.execute({ session: '执行方', message: 'B 的活儿', expect_reply: false }, { agent: b });
  // X 先办 A 那一单、不带 to 回话：必须发给 A，而不是最后投递的 B
  const first = await reply.execute({ message: 'A 的单办完了' }, { agent: x });
  assert.equal(first.sessionId, 's1');
  const second = await reply.execute({ message: 'B 的单办完了' }, { agent: x });
  assert.equal(second.sessionId, 's3');
  assert.equal(toA.length, 1);
  assert.equal(toB.length, 1);
  assert.match(toA[0].content[0].text, /A 的单办完了/);
  assert.match(toB[0].content[0].text, /B 的单办完了/);
});

test('rememberSender / defaultReplyTarget / consumeSender：先来先服务', () => {
  const state = { pendingSenders: new Map(), lastTargetOf: new Map() };
  assert.equal(defaultReplyTarget(state, 'x'), '');
  rememberSender(state, 'x', 'a');
  rememberSender(state, 'x', 'b');
  assert.equal(defaultReplyTarget(state, 'x'), 'a', '最早找我的人优先');
  consumeSender(state, 'x', 'a');
  assert.equal(defaultReplyTarget(state, 'x'), 'b');
  consumeSender(state, 'x', 'b');
  assert.equal(defaultReplyTarget(state, 'x'), '');
  // 没人找过我时退回「最后一次对上话的人」
  state.lastTargetOf.set('x', 'z');
  assert.equal(defaultReplyTarget(state, 'x'), 'z');
  // 同一发送方连续两次不重复入队
  rememberSender(state, 'x', 'a');
  rememberSender(state, 'x', 'a');
  assert.equal(state.pendingSenders.get('x').length, 1);
});

test('session_search 用文档声明的最小请求形状（只 query+limit），并采用 bestMatch.snippet', async () => {
  const seen = [];
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    agents: { get: () => undefined, resume: async () => ({ agent: {} }) },
    get(n) {
      if (n === 'tools') return { register() {} };
      if (n === 'sessionPersistence') {
        return { list: async () => [{ header: { id: 'sess-A', cwd: 'D:\\work\\demo' }, sizeBytes: 10 }] };
      }
      if (n === 'sessionQuery') {
        return {
          async searchSessions(request) {
            seen.push(request);
            return { items: [{ id: 'sess-A', bestMatch: { snippet: '我们跑了 2015-2024 的回测…' } }] };
          },
        };
      }
      return undefined;
    },
    on() {},
  };
  const registered = [];
  ctx.get = ((orig) => (n) => (n === 'tools' ? { register: (d) => registered.push(d) } : orig(n)))(ctx.get.bind(ctx));
  await apply(ctx, {});
  const def = registered.find((d) => d.name === 'session_search');
  const value = await def.execute({ query: '回测' }, {});
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['limit', 'query']);
  assert.equal(value.mode, 'sessionQuery.searchSessions');
  assert.equal(value.hits[0].sessionId, 'sess-A');
  assert.match(value.hits[0].snippet, /回测/);
});

test('readTitleFromProjectionCache：从投影缓存读软件端显示的标题', async () => {
  const { readTitleFromProjectionCache } = __test;
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'dsh-home-'));
  const dir = join(home, 'storages', 'session_projcache', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'sess-x.json'),
    JSON.stringify({ version: 1, record: { rows: { title: { ver: 1, seq: 9, val: '  指标口径梳理  ' } } } }),
  );
  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    assert.equal(readTitleFromProjectionCache('sess-x'), '指标口径梳理');
    assert.equal(readTitleFromProjectionCache('sess-missing'), '');
    assert.equal(readTitleFromProjectionCache(''), '');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  }
});

// ── 单槽发件箱（2026-12-03：连发不再各占一轮） ──

/** 目标替身：每条 followup 后异步跑一轮（turn/start → user/message → assistant → turn/end） */
function makeRunTarget({ turnDelay = 5, runs = true } = {}) {
  const send = [];
  const events = [];
  let turn = 0;
  const target = {
    id: 's2',
    status: 'idle',
    session: { snapshotEvents: () => events },
    followup: (m) => {
      send.push(m);
      if (!runs) return;
      turn += 1;
      const t = turn;
      setTimeout(() => {
        events.push(evTurnStart(t));
        events.push(evUserMessage(m.id));
        events.push(evAssistant(t, `第 ${t} 轮跑完`));
        events.push(evTurnEnd(t));
      }, turnDelay);
    },
    whenIdle: async () => {},
  };
  return { target, send, events };
}

test('joinParts：单条原样透传，多条加分段标题并要求「后一条覆盖前一条」', () => {
  assert.equal(joinParts([]), '');
  assert.equal(joinParts(['只有一条']), '只有一条');
  const merged = joinParts(['第一件事', '第二件事', '第三件事']);
  assert.match(merged, /连续发出的 3 条/);
  assert.match(merged, /后一条覆盖前一条/);
  assert.match(merged, /第 1\/3 条/);
  assert.match(merged, /第 3\/3 条/);
  assert.ok(merged.indexOf('第一件事') < merged.indexOf('第三件事'), '保持发送顺序');
  // 空白条目不算一条
  assert.equal(joinParts(['只有一条', '   ']), '只有一条');
});

test('assertWithinCap：超条数/字符上限直接拒绝，错误里分别给出「等对方跑完」与「压短」', () => {
  const state = { outbox: new Map() };
  const slot = slotOf(state, 't', 'c');
  assert.equal(pendingOf(slot), 0);
  assert.doesNotThrow(() => assertWithinCap(slot, 'x', { maxPendingMessages: 2, maxPendingChars: 8000 }));
  slot.parts.push('aaa');
  assert.equal(pendingOf(slot), 1);
  assert.equal(pendingCharsOf(slot), 3);
  slot.parts.push('bbb');
  assert.equal(pendingOf(slot), 2);
  // 第 3 条（count = 2 + 1 = 3 > 2）被拒
  assert.throws(
    () => assertWithinCap(slot, 'ccc', { maxPendingMessages: 2, maxPendingChars: 8000 }),
    /槽里已有 2 条待投.*上限 2 条.*等对方跑完/s,
  );
  // 字符上限同样拦（上限下限被 clamp 到 200，所以用超 200 字符的正文）
  assert.throws(
    () => assertWithinCap(slot, 'x'.repeat(300), { maxPendingMessages: 9, maxPendingChars: 200 }),
    /超过上限 200 字符.*压短/,
  );
  // 在途那条也算进计数
  slot.outstanding = { messageId: 'm', fromSeq: 0 };
  assert.equal(pendingOf(slot), 3);
});

test('slotOf：同一对会话共用一个槽，不同发起方各自成槽', () => {
  const state = { outbox: new Map() };
  const a1 = slotOf(state, 'target', 'A');
  const a2 = slotOf(state, 'target', 'A');
  const b = slotOf(state, 'target', 'B');
  assert.equal(a1, a2, '同一对会话必须复用同一个槽');
  assert.notEqual(a1, b, '不同发起方不能合并在一个槽里');
  assert.notEqual(slotKey('t', 'A'), slotKey('t', 'B'));
  assert.equal(state.outbox.size, 2);
});

test('session_send：同一发起方连发 3 条 → 只投 2 次（后两条合并，等前一条跑完再投）', async () => {
  const { target, send } = makeRunTarget({ turnDelay: 5 });
  const callerSend = [];
  const caller = { id: 's1', followup: (m) => callerSend.push(m), whenIdle: async () => {} };
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', caller], ['s2', target]]),
  });
  await apply(ctx, { replyTimeoutMs: 300, replyPollMs: 10, mergePollMs: 10, mergeMaxHoldMs: 2000 });
  const def = ctx.__registered.find((d) => d.name === 'session_send');

  const r1 = await def.execute({ session: '目标会话', message: '第一件事' }, { agent: caller });
  const r2 = await def.execute({ session: '目标会话', message: '第二件事' }, { agent: caller });
  const r3 = await def.execute({ session: '目标会话', message: '第三件事' }, { agent: caller });

  assert.equal(r1.delivered, true, '槽空 → 第一条立刻投');
  assert.equal(send.length, 1);
  assert.equal(send[0].content[0].text, '第一件事');
  assert.equal(r2.delivered, false, '对方还没跑完 → 进发件箱');
  assert.equal(r3.delivered, false);
  assert.equal(r2.pending, 2, '在途 1 + 攒 1');
  assert.equal(r3.pending, 3, '在途 1 + 攒 2');
  assert.match(r3.note, /发件箱/);

  await new Promise((r) => setTimeout(r, 300));
  assert.equal(send.length, 2, '后两条合并成一条，不多占一轮');
  const merged = send[1].content[0].text;
  assert.match(merged, /连续发出的 2 条/);
  assert.match(merged, /第二件事/);
  assert.match(merged, /第三件事/);
  assert.ok(merged.indexOf('第二件事') < merged.indexOf('第三件事'));
});

test('session_send：积压超上限 → 拒绝第 N 条；超时兜底强投不留悬空', async () => {
  // runs=false：目标永远不跑，模拟「对方慢了」
  const { target, send } = makeRunTarget({ runs: false });
  const caller = { id: 's1', followup() {}, whenIdle: async () => {} };
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', caller], ['s2', target]]),
  });
  await apply(ctx, {
    replyTimeoutMs: 300,
    replyPollMs: 10,
    mergePollMs: 10,
    mergeMaxHoldMs: 60, // 兜底窗口压到 60ms，避免测试里留长定时器
    maxPendingMessages: 2,
  });
  const def = ctx.__registered.find((d) => d.name === 'session_send');
  const r1 = await def.execute({ session: '目标会话', message: '第1条' }, { agent: caller });
  const r2 = await def.execute({ session: '目标会话', message: '第2条' }, { agent: caller });
  const r3 = await def.execute({ session: '目标会话', message: '第3条' }, { agent: caller });
  assert.equal(r1.delivered, true);
  assert.equal(r2.delivered, false);
  assert.equal(r3.delivered, false);
  // 上限 2：在途 1 + 攒 2 = 3 → 第 4 条必须被拒
  await assert.rejects(
    () => def.execute({ session: '目标会话', message: '第4条' }, { agent: caller }),
    /上限 2 条.*等对方跑完/s,
  );
  // 兜底：到 mergeMaxHoldMs 强制投一次，内容不会永远压在槽里
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(send.length, 2, '在途 1 条 + 兜底强投合并 1 条');
  const forced = send[1].content[0].text;
  assert.match(forced, /第2条/);
  assert.match(forced, /第3条/);
  assert.doesNotMatch(forced, /第4条/, '被拒的那条不许偷偷入槽');
});

test('session_send：不同发起方各自成槽，不会被合并到别人的消息里', async () => {
  const { target, send } = makeRunTarget({ turnDelay: 5 });
  const a = { id: 's1', followup() {}, whenIdle: async () => {} };
  const b = { id: 's3', followup() {}, whenIdle: async () => {} };
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', a], ['s3', b], ['s2', target]]),
  });
  await apply(ctx, { replyTimeoutMs: 200, replyPollMs: 10, mergePollMs: 10, mergeMaxHoldMs: 2000 });
  const def = ctx.__registered.find((d) => d.name === 'session_send');
  await def.execute({ session: '目标会话', message: 'A 的第一条' }, { agent: a });
  const a2 = await def.execute({ session: '目标会话', message: 'A 的第二条' }, { agent: a });
  const b1 = await def.execute({ session: '目标会话', message: 'B 的活儿' }, { agent: b });
  assert.equal(a2.delivered, false, 'A 的第二条要等 A 的在途那条');
  assert.equal(b1.delivered, true, 'B 有自己的空槽，不该被 A 的事卡住');
  assert.equal(b1.merged, 0);
  assert.equal(send.length, 2);
  assert.equal(send[1].content[0].text, 'B 的活儿');
  assert.doesNotMatch(send[1].content[0].text, /A 的/);
});

// 负向回归（2026-12-07）：槽满 + 目标离线 → pumpSlot 兜底强投失败后退出，槽里内容留着；
// 目标恢复在线后，容量检查若排在放行之前，这条会话会被永久拒绝，而错误提示说的
// 「等对方跑完这轮再发」此时根本不成立（那一轮早跑完了）。修法是先放行再判限额。
test('session_send：槽满且放行循环已退出 → 目标恢复在线后能继续发，不被永久拒绝', async () => {
  const { target, send } = makeRunTarget({ turnDelay: 10 });
  const caller = { id: 's1', followup() {}, whenIdle: async () => {} };
  let online = true;
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', caller], ['s2', target]]),
  });
  ctx.agents.get = (id) => (id === 's2' ? (online ? target : undefined) : id === 's1' ? caller : undefined);
  ctx.agents.resume = async () => {
    throw new Error('目标会话不在线');
  };
  await apply(ctx, {
    replyTimeoutMs: 200,
    replyPollMs: 10,
    mergePollMs: 5,
    mergeMaxHoldMs: 15, // 兜底窗口压短，让放行循环在测试内就跑完并退出
    maxPendingMessages: 1,
  });
  const def = ctx.__registered.find((d) => d.name === 'session_send');

  const r1 = await def.execute({ session: '目标会话', message: '第1条' }, { agent: caller });
  assert.equal(r1.delivered, true, '槽空 → 立刻投');
  const r2 = await def.execute({ session: '目标会话', message: '第2条' }, { agent: caller });
  assert.equal(r2.delivered, false, '第1条还没跑完 → 第2条进发件箱');
  assert.equal(r2.pending, 2);

  online = false; // 目标掉线：放行循环兜底强投失败后退出，槽里留 1 条
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(send.length, 1, '离线期间不许再多投一条');

  online = true; // 恢复在线，且第1条那一轮早已跑完
  const r3 = await def.execute({ session: '目标会话', message: '第3条' }, { agent: caller });
  assert.equal(send.length, 2, '应当先把槽里那条放行，而不是直接拒绝新消息');
  assert.equal(send[1].content[0].text, '第2条');
  assert.equal(r3.delivered, false, '第3条要等第2条那一轮跑完再投');

  await new Promise((r) => setTimeout(r, 150));
  assert.ok(
    send.some((m) => m.content[0].text.includes('第3条')),
    '被接受的新消息最终也要真投出去',
  );
});

// 同一病灶的字符配额版：槽里待投正文正好占满字符上限时，
// 「把内容压短再发」无解（任何非空正文都会超限）；先放行才能腾出配额。
test('session_send：字符配额被待投正文占满 → 先放行再入槽，而不是永远「压短再发」', async () => {
  const { target, send } = makeRunTarget({ turnDelay: 10 });
  const caller = { id: 's1', followup() {}, whenIdle: async () => {} };
  let online = true;
  const ctx = makeCtx({
    sessions: [{ sessionId: 's2', cwd: 'D:\\a' }],
    titles: new Map([['s2', '目标会话']]),
    agents: new Map([['s1', caller], ['s2', target]]),
  });
  ctx.agents.get = (id) => (id === 's2' ? (online ? target : undefined) : id === 's1' ? caller : undefined);
  ctx.agents.resume = async () => {
    throw new Error('目标会话不在线');
  };
  await apply(ctx, {
    replyTimeoutMs: 200,
    replyPollMs: 10,
    mergePollMs: 5,
    mergeMaxHoldMs: 15,
    maxPendingChars: 200,
  });
  const def = ctx.__registered.find((d) => d.name === 'session_send');

  await def.execute({ session: '目标会话', message: '第1条' }, { agent: caller });
  const full = 'x'.repeat(200); // 正好等于字符上限
  const r2 = await def.execute({ session: '目标会话', message: full }, { agent: caller });
  assert.equal(r2.delivered, false);

  online = false;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(send.length, 1);

  online = true;
  // 槽里 200 字符 → 旧逻辑下任何非空正文都会被拒，且「压短」也腾不出空间
  const r3 = await def.execute({ session: '目标会话', message: '就一个字' }, { agent: caller });
  assert.equal(send.length, 2, '应当先放行占满配额的那条');
  assert.equal(send[1].content[0].text, full);
  assert.equal(r3.delivered, false);
});

