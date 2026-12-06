# dsh-session-messaging

> 跨会话派活插件，补 DSH 缺的那块：**一个会话能不能给另一个会话下指令、并收到回话**。
>
> 包名（`package.json` 的 `name`）目前仍是 `@local/dsh-session-messaging`，`cordis.patch.yml` 引用的就是它。换成公开 scope 需要连同 profile 的 `link:` 一起改，留待后续版本。

## 解决什么

用户的话 | 落到哪个工具
---|---
「跟 XX 会话交代一下这件事」「委托 XX 会话做」 | `session_find` → `session_send`
「先问 XX 会话相关内容，然后再动手」 | `session_send`（默认开回信；工具投递或入槽后即返回，答复稍后异步投回）
「XX 会话那边进展怎么样」 | `session_send` 追问，对方答复以「[会话回复]」回到本会话

开 `promptSection`（默认开）且提示钩子注册成功时，系统提示里会带一段纪律，各预设/会话不用用户先解释工具名。

## 四个工具

| 工具 | 作用 |
|---|---|
| `session_find` | 按**标题**（软件端显示的那个名字）、**项目目录**、**内容描述**找目标会话，返回候选（sessionId + 标题 + 目录，内容命中可带短片段）。结果标了 `ambiguous=true` 就让用户确认。 |
| `session_search` | 按内容检索会话；不能全文检索、或全文无命中时退到标题/目录匹配。`mode` 只标 `title-only`，这两种降级原因之一写在 `note` 里。 |
| `session_send` | 把指令投给目标会话，默认开回信。同一对会话的待投内容会在发件箱里合并。投递/合并/限额/回执的机制见下方「口径核对」。 |
| `session_reply` | 被派活的一方主动回话；省略 `to` 时回给待回队列的队首（也可显式指定）。 |

## 协作纪律（随系统提示注入）

纪律原文只有一份，在 `lib/index.js` 的 `PROMPT_SECTION`，改纪律只改那里。这段文字**只进系统提示、不拼进任何消息正文**。
注入时机：开关开着且钩子注册成功后，**每次** `system-prompt/assemble` 回调都会在 `next()` 返回的列表末尾追加一段，不按会话或段名去重。

摘要（**条件以 `PROMPT_SECTION` 原文为准**）：

- 目标还没用准确的 `sessionId` 确定时，先 `session_find`；结果标了 `ambiguous=true` 就列出「标题 + 目录」请用户确认，不猜。
- 内容检索返回的 `sessionId` 可能不在会话目录里，**即使发送成功也可能落到别的会话**：发送前尽量先用目录里的 id 确认目标；
  已投出但标题不符时先确认误投会话是否已执行，**不要直接补发**（否则两边都会执行同一条指令）。
- 等回信期间不要 sleep、不要反复查状态、不要给同一对端追加指令；`expect_reply` 默认开启，回信可能投不到。
- 还有独立步骤（写代码 / 跑数 / 读料）就继续做；只剩等回信就收尾，别空转。
- 交接消息只发指针：要做什么 + 产物落哪个路径 + 验收标准。
- 对方的结论按待核事实核对；对方那一轮异常结束按未完成处理。

## 口径核对（要确认机制时看源码，本文不复述条件分支）

| 想确认 | 看哪里 |
|---|---|
| 目标怎么解析、什么时候报歧义 | `resolveTarget`、`buildFindTool.execute`、`searchByContent`、`normalizeHits` |
| 自动回信怎么归属轮次、怎么截断、什么时候投不到；主动回信默认回给谁 | `forwardReply`、`replyOutcomeSince`、`truncateText`、`notifyCaller`、`buildReplyTool.execute`、`defaultReplyTarget` |
| 发件箱怎么入槽、合并、放行、限额 | `buildSendTool.execute`、`slotOf`、`joinParts`、`outstandingSettled`、`flushSlot`、`pumpSlot`、`assertWithinCap`、`DEFAULTS` |
| 系统提示怎么注入 | `DEFAULTS.promptSection`、`PROMPT_SECTION`、`apply` 里的 `system-prompt/assemble` 回调 |

为什么只给指针：代码里每条规则都带前提，写成散文必然漏。文档只承担「去哪儿查」，不承担「结论」。

## 已知风险

- **内容检索可能返回不在会话目录里的 id**：`session_send` 精确匹配落空后会按标题/目录打分，**可能投给别的会话而调用仍成功**。已投出但返回的标题不符时，先确认被投错的会话有没有执行过这条指令，**不要直接补发**（两边会各执行一次）。
- `session_find` 只靠零散字面重合命中一条时是 `ambiguous=false`，但同样的关键词直接发给 `session_send` 会要求确认。
- `limit: 0` 会回退成 `maxCandidates` 作为上限；只想取一条请传 `limit: 1`。
- 标题可能缺失，此时候选在错误信息里显示成 `(无标题)` + sessionId。
- 回执有三种结局（正常结束的正文 / 未正常结束或无正文 / 超时）且**不保证送达**，发起方离线时只留告警；同一条指令别盲目重发，可能重复执行。
- 发件箱强投要求目标在线：取不到就不投、内容留槽，等下一次发送才重试。

## 安装

以 bundle 形式安装（含 `cordis.patch.yml`，装完 DSH 启动时自动挂载插件行）。**钉到完整提交**，
这样以后能被 `updateBundle` 更新：

```powershell
# 1) 取当前提交（完整 40 位）
git ls-remote https://github.com/denghy10-png/dsh-session-messaging.git main

# 2) 用上面拿到的 SHA 安装
dsh plugin --profile <你的 profile> add "git+https://github.com/denghy10-png/dsh-session-messaging.git#<提交SHA>"
```

也可以在 Web 侧栏「插件」页安装，spec 相同（`plugin_manager` 的 `install_bundle`）。

生效时机取决于宿主：`plugin_manager` 会立即应用到 live profile；若工具没出现，**彻底退出 Desktop 再冷启动**（运行中改 profile patch 会触发 HMR 拆会话）。

本包只有一个运行时依赖来源：Node 内置模块。没有 `postinstall` / 构建步骤，pnpm 不会因
依赖脚本被拦下。

## 配置（cordis.patch.yml）

| 字段 | 默认 | 说明 |
|---|---|---|
| `replyTimeoutMs` | 600000 | 等对方回话上限，超时只提示不重试 |
| `maxCandidates` | 5 | 未传 `limit`、或传 0/非数字时 `session_find` / `session_search` 的默认候选条数（正整数 `limit` 可覆盖，工具内部夹在 1–20） |
| `replyChars` | 4000 | 回复正文转发字符上限（超出截断并标注） |
| `promptSection` | true | 是否注入系统提示段 |
| `mergePollMs` | 500 | 发件箱放行检查的轮询间隔 |
| `mergeMaxHoldMs` | 120000 | 待投内容从入槽起等多久就尝试强投；`0` = 不等待，立刻尝试（强投仍需目标在线） |
| `maxPendingMessages` | 6 | 同一对会话槽里最多攒几条待投内容，超了拒绝 |
| `maxPendingChars` | 8000 | 同一对会话槽里最多攒多少字符，超了拒绝 |
