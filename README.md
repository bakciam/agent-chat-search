# Agent Chat Search（全 Agent 对话搜索）

一个用于跨本地多个 AI 编程 Agent 全文检索历史对话的 **Antigravity 原生插件 & 通用 MCP Server**，同时内置 **MCP App 可视化搜索面板**（支持侧边栏全页 `global` 与右侧辅屏 `aux_pane`）。

---

## 核心特性

- **统一检索 9 大本地 AI Agent**：一次搜索覆盖本机主流 Agent 历史会话，不必逐个客户端翻找。
- **增量 SQLite FTS5 (`trigram`) 索引**：
  - 使用 Node.js 24 原生 `node:sqlite` 与 `node:zlib`（零 C++ 编译依赖）。
  - 支持中文任意子串检索、空格分隔多词 `AND` 组合、1–2 字短词自动降级 `LIKE` 匹配。
  - 按源文件 `mtime + size` 增量同步，日常增量更新通常在毫秒级完成。
- **可视化交互面板（MCP App）**：
  - 支持 Antigravity 左侧栏独立全页、右侧辅屏与自适应深浅主题。
  - 9 大平台胶囊筛选（支持 `Ctrl/Cmd + 点击` 多选）、角色过滤（全部 / 仅用户 / 仅 AI）、时间范围与项目目录过滤。
  - 点击会话展开上下文并自动定位命中轮次，辅屏模式支持 **一键引用到当前对话上下文**（`updateModelContext`）。
- **只读挂载 + 噪音剥离 + 敏感脱敏**：
  - 对所有源数据库采用只读打开（锁冲突时临时只读快照兜底），绝不修改任何 Agent 原始日志。
  - 自动剥离 `<system-reminder>`、`base64` 图像/加密块、工具噪音，并对常见 `sk-` / `ghp_` / `AIza` / `Bearer` / 代理凭据进行脱敏。

---

## 支持的本地 AI Agent（9 家）

| Agent | 默认读取路径（只读） | 说明 |
| --- | --- | --- |
| **Antigravity** | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | 结果支持 `conversation://<id>` 直达链接 |
| **Codex** | `~/.codex/state_5.sqlite` + `thread_history_1.sqlite` | 自动跳过内部 `Guardian review` 噪音 |
| **WorkBuddy / WorkBuddy AI** | `~/.workbuddy/projects/*/*.jsonl`、`~/.workbuddy-ai/projects/*/*.jsonl` | 自动提取 `ai-title` 与清洗后正文 |
| **DeepSeek Harness (`.dsh`)** | `~/.dsh/sessions/*/*/*.jsonl.zstd` | 原生多帧 `zstd` 流式解压 |
| **Cline** | `~/.cline/data/sessions/*/*.messages.json` + `session-search.db` | 合并会话标题与完整消息 |
| **Claude Code** | `~/.claude/projects/*/*.jsonl` | 跳过 subagent 碎片日志 |
| **Grok CLI** | `~/.grok/sessions/*/*/chat_history.jsonl` + `session_search.sqlite` | 合并目录与会话标题 |
| **Cursor** | Windows `%APPDATA%/Cursor/...`、macOS `~/Library/Application Support/Cursor/...`、Linux `~/.config/Cursor/...` | 读取 `composerData` 与 `bubbleId` |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/*.json` | 解析本地会话 JSON |

---

## 环境要求

- **Node.js >= 24.0.0**（使用内置 `node:sqlite` 与 `zlib.zstdDecompressSync`）

---

## 安装与使用

### 方式一：作为 Antigravity 插件安装（推荐）

```bash
git clone https://github.com/bakciam/agent-chat-search.git ~/.gemini/config/plugins/agent-chat-search
cd ~/.gemini/config/plugins/agent-chat-search
npm install --omit=dev
```

Antigravity 会自动热加载 `~/.gemini/config/plugins/agent-chat-search` 下的插件（仓库已内置打包好的 `dist/app.html`，无需重新构建）：

1. **可视化面板**：在 Antigravity 左侧栏或右侧辅屏 `+` 菜单点击 **「全Agent对话搜索」**。
2. **对话中直接提问**：在任意对话中直接说「帮我搜一下之前聊过的 XXX」，Agent 会自动调用 `search_chats` / `get_session_messages`。

### 方式二：作为通用 stdio MCP Server 挂载到其他客户端

可直接在 Claude Code、Codex、Cursor、WorkBuddy 等支持 MCP 的客户端配置中接入：

```json
{
  "mcpServers": {
    "agent-chat-search": {
      "command": "node",
      "args": [
        "--no-warnings",
        "/path/to/agent-chat-search/src/server.mjs",
        "--data-dir=/path/to/agent-chat-search-data"
      ]
    }
  }
}
```

---

## 提供的 MCP 工具

| 工具名 | 说明 |
| --- | --- |
| `open_chat_search` | 打开或刷新「全Agent对话搜索」可视化面板（支持 `global` / `aux_pane`） |
| `search_chats` | 跨 9 大 Agent 全文检索，支持 `query`、`agents`、`role`、`cwd`、`days`、`limit` |
| `get_session_messages` | 按 `session_uid` 分页或围绕 `around_seq` 读取完整脱敏上下文 |
| `reindex_chats` | 触发增量同步（默认）或 `force: true` 全量重建索引 |
| `get_index_stats` | 查看各 Agent 已索引的会话数、消息数、库大小与同步状态 |

---

## 开发与重新构建 UI

修改 `ui/app.js` 或 `ui/build.mjs` 后，运行以下命令重新打包单文件 `dist/app.html`：

```bash
npm install
npm run build
```

---

## 隐私与安全边界

- 所有索引数据仅保存在你本机的 `--data-dir`（在 Antigravity 中为 `${PLUGIN_DATA}`），不会上传任何对话内容到外部服务器。
- 仅检索本机磁盘上的本地 Agent 会话；纯网页端或纯云端存储的对话（如 ChatGPT / Gemini / Claude 网页版）不包含在自动扫描范围内。
- 尽管已内置常见密钥与代理链接脱敏规则，在将历史会话引用至新对话前仍建议确认不含自定义内网凭据。

## License

[MIT](./LICENSE)
