---
name: agent-chat-search
description: >-
  Search historical conversations across all 9 local AI Agents (Antigravity,
  Codex, WorkBuddy, DeepSeek Harness, Cline, Claude Code, Grok CLI, Cursor,
  Gemini CLI) using an incremental SQLite FTS5 trigram index, or open the
  interactive search side-pane / sidebar app. Use whenever the user asks to
  find, recall, or search past chats, discussions, or solutions across agents.
---

# 全 Agent 对话搜索（agent-chat-search）

当用户要求**搜索历史对话、找之前在某个工具里聊过的问题、回顾过往排查记录，或打开全平台对话搜索面板**时，优先使用本插件提供的 MCP 工具，不要手动写临时脚本扫盘。

## 工具选择

| 用户诉求 | 推荐调用的工具 | 说明 |
| --- | --- | --- |
| 直接问「帮我搜一下之前聊过的 XX」 | `search_chats` | 毫秒级增量同步并返回按会话聚合的脱敏高亮摘要，适合直接总结回答 |
| 需要看某条命中会话的完整上下文 | `get_session_messages` | 传入 `session_uid` 与命中消息的 `around_seq`，按需展开上下文 |
| 想自己打字筛选、浏览列表或一键引用历史上下文 | `open_chat_search` | 在右侧辅屏打开交互式搜索面板（也可传入初始 `query` / `agents`） |
| 刚在别的 Agent 聊完想立刻刷新，或怀疑有漏索引 | `reindex_chats` | 默认增量同步（~0.2s），`force: true` 时全量重建 |
| 查看各平台覆盖了多少会话与索引健康度 | `get_index_stats` | 展示 9 大 Agent 各自的会话数、消息数与数据库大小 |

## 检索技巧

1. **多词组合**：用空格分隔多个核心词（AND 逻辑），例如 `WebSocket 重连`、`docker compose`。
2. **先粗后细**：首次未命中时，拆分核心名词、换用英文缩写或同义词再查；若用户只记得是自己问过的，可设 `role: "user"` 减少噪音。
3. **Antigravity 直达链接**：结果里若 `agent === "antigravity"`，优先用 `[标题](conversation://<session_id>)` 呈现，方便用户一键跳转。
4. **隐私与边界**：结果已自动脱敏常见 API Key 与代理链接；本插件仅覆盖本机 9 大本地 Agent，无法自动抓取浏览器网页版或纯云端历史对话，如未命中应明确告知用户。
