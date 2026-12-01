# dsh-session-messaging

> 跨会话派活插件，补 DSH 缺的那块：**一个会话能不能给另一个会话下指令、并收到回话**。
>
> 包名（`package.json` 的 `name`）目前仍是 `@local/dsh-session-messaging`，`cordis.patch.yml` 引用的就是它。换成公开 scope 需要连同 profile 的 `link:` 一起改，留待后续版本。

## 解决什么

用户的话 | 落到哪个工具
---|---
「跟 XX 会话交代一下这件事」「委托 XX 会话做」 | `session_find` → `session_send`
「先问 XX 会话相关内容，然后再动手」 | `session_send`（默认等回信）→ 拿到答复再干
「XX 会话那边进展怎么样」 | `session_send` 追问，对方答复以「[会话回复]」回到本会话

所有预设/会话都会看到一段系统提示，知道上面这些说法该怎么落地——不需要用户先解释工具名。

## 四个工具

| 工具 | 作用 |
|---|---|
| `session_find` | 按**标题**（软件端显示的那个名字）、**项目目录**、**内容描述**找目标会话，返回候选（sessionId + 标题 + 目录）。命中不唯一时 `ambiguous=true`，必须让用户确认。 |
| `session_search` | 按内容检索。宿主有检索服务就用全文，没有就降级成标题匹配并在 `mode` 里写明。 |
| `session_send` | 把指令投给目标会话；**对方忙就排队**（`followup` 语义，不打断、不丢弃）。`expect_reply` 默认 true：对方这一轮跑完，其最终 assistant 消息以「[会话回复 · 标题]」投回本会话。 |
| `session_reply` | 被派活的一方主动回话给「上一个找我的人」（也可显式 `to`）。 |

## 三条硬约束

1. **上下文隔离**：只投递文本指令、只带回对方明确的回复，不搬运对方的 transcript，
   也不把两个会话的历史合并。检索结果最多带 160 字片段（仅用于认出是哪个会话）。
2. **定位要准**：一次只认一个目标。多命中就报错并列出候选，**不许猜**——选错会话的代价远大于多问一句。
3. **回复能收到**：发起方正忙时，回复以 `followup` 排队进下一轮，不会打断正在进行的回答。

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

安装后**彻底退出 Desktop 再冷启动**才生效（运行中改 profile 会触发 HMR 拆会话）。

本包只有一个运行时依赖来源：Node 内置模块。没有 `postinstall` / 构建步骤，pnpm 不会因
依赖脚本被拦下。

## 配置（cordis.patch.yml）

| 字段 | 默认 | 说明 |
|---|---|---|
| `replyTimeoutMs` | 600000 | 等对方回话上限，超时只提示不重试 |
| `maxCandidates` | 5 | `session_find`/`session_search` 返回候选上限 |
| `replyChars` | 4000 | 回复正文转发字符上限（超出截断并标注） |
| `promptSection` | true | 是否注入系统提示段 |

## 已知边界

- 标题来源依赖宿主 `sessionQuery.readTitleSnapshots`；拿不到标题时只按目录/内容匹配。
- `session_send` 对不在线的会话会尝试 `agents.resume` 恢复；宿主若禁止恢复则返回错误而不是静默失败。
- 自动转发只取**「我这条消息被消费的那一轮」**的最后一条 assistant 消息：宿主把 `user/message`
  写在消费它的那一轮的模型步里，插件按投递消息的 `id` 关联，所以两个会话同时给你派活也不会串轮。
- 对方那一轮**不是正常结束**（报错 / 被取消 / 被中断）时，回执标为「会话回复异常」并附中断前
  最后一段输出，**不会当成任务已完成**。
- 多条候选里只有一个标题完全相等才自动认定；只靠零散字面重合的「弱匹配」一律要人工确认。
