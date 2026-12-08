#!/usr/bin/env node
// Antigravity Plugin MCP Server: Cross-Agent Local Chat Search + MCP App UI.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { ChatSearchIndex } from './indexer.mjs';
import { AGENT_META } from './adapters.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let dataDir = path.join(os.homedir(), '.gemini', 'config', 'plugin-data', 'agent-chat-search');
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--data-dir=')) {
      dataDir = a.slice('--data-dir='.length);
    } else if (a.startsWith('--data_dir=')) {
      dataDir = a.slice('--data_dir='.length);
    } else if ((a === '--data-dir' || a === '--data_dir') && argv[i + 1]) {
      dataDir = argv[++i];
    }
  }
  return { dataDir };
}

const { dataDir } = parseArgs(process.argv.slice(2));
const index = new ChatSearchIndex(dataDir);

const APP_URI = 'ui://agent-chat-search/app.html';
const VALID_AGENTS = Object.keys(AGENT_META);

function formatDateTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderSearchSummaryText(res) {
  if (!res.results || res.results.length === 0) {
    return res.query
      ? `未找到包含「${res.query}」的历史对话（检索耗时 ${res.duration_ms}ms）。`
      : '当前索引中暂无符合条件的会话。';
  }
  const header = res.query
    ? `关键词「${res.query}」命中 ${res.total_sessions} 个会话（展示前 ${res.results.length} 条，${res.mode}，${res.duration_ms}ms）：`
    : `最近更新的会话（共 ${res.total_sessions} 个，展示前 ${res.results.length} 条）：`;
  const lines = [header, ''];
  for (let i = 0; i < res.results.length; i++) {
    const r = res.results[i];
    const link =
      r.agent === 'antigravity'
        ? `[${r.title}](conversation://${r.session_id})`
        : r.title;
    const cwdPart = r.cwd ? ` | 目录: \`${r.cwd}\`` : '';
    const hitPart = r.hit_count ? ` | 命中 ${r.hit_count} 条` : '';
    lines.push(`${i + 1}. **[${r.agent_label}]** ${link}（${formatDateTime(r.updated_at)}${cwdPart}${hitPart}）`);
    lines.push(`   - \`session_uid\`: \`${r.session_uid}\``);
    for (const m of r.matches.slice(0, 2)) {
      const cleanSnip = m.snippet.replace(/<<H>>/g, '**').replace(/<<\/H>>/g, '**');
      lines.push(`   - [${m.role === 'user' ? '用户' : 'AI'} #${m.seq}] ${cleanSnip}`);
    }
  }
  return lines.join('\n');
}

function loadAppHtml() {
  const htmlPath = process.env.AGENT_CHAT_SEARCH_HTML || path.join(PLUGIN_ROOT, 'dist', 'app.html');
  if (fs.existsSync(htmlPath)) {
    return fs.readFileSync(htmlPath, 'utf8');
  }
  return `<!doctype html><html><body style="font-family:sans-serif;padding:24px;"><h3>UI 未构建</h3><p>缺少 ${htmlPath}</p></body></html>`;
}

const server = new McpServer({
  name: 'agent-chat-search',
  version: '0.1.0',
});

// UI Resource
registerAppResource(
  server,
  '全 Agent 对话搜索面板',
  APP_URI,
  {
    description: '跨 9 大本地 AI Agent 的全文搜索与上下文阅读面板',
    mimeType: RESOURCE_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  })
);

// Tool 1: Open / drive the interactive MCP App panel (global sidebar + aux_pane + inline)
registerAppTool(
  server,
  'open_chat_search',
  {
    title: '全Agent对话搜索',
    description:
      '打开交互式全平台 AI Agent 对话搜索面板（支持侧边栏全页与右侧辅屏）。可传入初始关键词 query 或限定 agents；不传参数时直接打开最近会话浏览界面。',
    inputSchema: {
      query: z.string().optional().describe('可选初始搜索关键词（支持中文子串、空格多词 AND）'),
      agents: z
        .array(z.enum(VALID_AGENTS))
        .optional()
        .describe('可选限定检索的 Agent 列表'),
      role: z.enum(['all', 'user', 'assistant']).optional().describe('角色过滤：all / user / assistant'),
      days: z.number().int().min(0).max(3650).optional().describe('仅看最近 N 天，0 表示不限'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '全Agent对话搜索' },
          { type: 'global', title: '全Agent对话搜索' },
        ],
      },
    },
  },
  async ({ query = '', agents, role = 'all', days = 0 } = {}) => {
    const preStats = index.getStats();
    // If index is empty (first launch), return immediately so the UI opens instantaneously
    // and triggers reindex_chats with a visible progress indicator.
    if (preStats.totals.sessions === 0) {
      const payload = {
        needs_initial_index: true,
        stats: preStats,
        search: {
          query: query || '',
          mode: 'browse',
          duration_ms: 0,
          total_sessions: 0,
          results: [],
        },
        filters: { query: query || '', agents: agents || [], role, days },
      };
      return {
        content: [
          {
            type: 'text',
            text: '已打开「全Agent对话搜索」面板，首次使用正在后台扫描本机 9 大 Agent 建立全文索引。',
          },
        ],
        structuredContent: payload,
      };
    }

    // Fast incremental sync (~180ms) if stale
    index.ensureFresh(45000);
    const search = index.searchChats({
      query,
      agents,
      role,
      days,
      limit: 30,
      autoSync: false,
    });
    const stats = index.getStats();
    const payload = {
      needs_initial_index: false,
      stats,
      search,
      filters: { query: query || '', agents: agents || [], role, days },
    };
    return {
      content: [{ type: 'text', text: renderSearchSummaryText(search) }],
      structuredContent: payload,
    };
  }
);

// Tool 2: Search across all 9 local AI Agents (model + app callable)
registerAppTool(
  server,
  'search_chats',
  {
    title: '搜索全平台 AI 对话',
    description:
      '跨本机 9 大 AI Agent（Antigravity、Codex、WorkBuddy、DeepSeek Harness、Cline、Claude Code、Grok CLI、Cursor、Gemini CLI）全文搜索历史对话，支持中文子串、多词空格 AND、按平台/角色/项目目录/时间范围过滤。',
    inputSchema: {
      query: z.string().optional().describe('搜索关键词，支持空格分隔多词 AND；留空则按时间倒序列出最近会话'),
      agents: z
        .array(z.enum(VALID_AGENTS))
        .optional()
        .describe('限定平台：antigravity, codex, workbuddy, dsh, cline, claude, grok, cursor, gemini_cli'),
      role: z.enum(['all', 'user', 'assistant']).optional().describe('消息角色过滤，默认 all'),
      cwd: z.string().optional().describe('按项目/工作目录子串过滤，例如 my-app、backend'),
      days: z.number().int().min(0).max(3650).optional().describe('仅查最近 N 天，默认 0（不限）'),
      limit: z.number().int().min(1).max(100).optional().describe('最多返回会话数，默认 25'),
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  async ({ query = '', agents, role = 'all', cwd = '', days = 0, limit = 25 } = {}) => {
    const search = index.searchChats({
      query,
      agents,
      role,
      cwd,
      days,
      limit,
      autoSync: true,
    });
    const stats = index.getStats();
    return {
      content: [{ type: 'text', text: renderSearchSummaryText(search) }],
      structuredContent: { search, stats },
    };
  }
);

// Tool 3: Read messages of a specific session
registerAppTool(
  server,
  'get_session_messages',
  {
    title: '读取历史会话详情',
    description:
      '按 session_uid 读取某条历史会话的对话内容（已脱敏）。支持 offset/limit 分页或 around_seq 定位到命中轮次上下文。',
    inputSchema: {
      session_uid: z.string().describe('搜索结果返回的 session_uid，例如 codex:xxxx 或 antigravity:xxxx'),
      offset: z.number().int().min(0).optional().describe('起始消息偏移量，默认 0'),
      limit: z.number().int().min(1).max(120).optional().describe('返回消息条数，默认 40'),
      around_seq: z.number().int().min(0).optional().describe('以指定消息序号为中心加载上下文'),
      query: z.string().optional().describe('可选高亮关键词，用于标记命中的消息'),
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  async ({ session_uid, offset = 0, limit = 40, around_seq, query = '' }) => {
    const data = index.getSessionMessages({ session_uid, offset, limit, around_seq, query });
    if (!data) {
      return {
        isError: true,
        content: [{ type: 'text', text: `未找到会话：${session_uid}` }],
      };
    }
    const s = data.session;
    const lines = [
      `### [${s.agent_label}] ${s.title}`,
      `- 时间: ${formatDateTime(s.updated_at)} | 共 ${s.message_count} 条消息（当前展示 ${data.offset} ~ ${data.offset + data.messages.length - 1}）`,
      s.cwd ? `- 目录: \`${s.cwd}\`` : '',
      s.agent === 'antigravity' ? `- 链接: [打开 Antigravity 对话](conversation://${s.session_id})` : `- 源文件: \`${s.file_path}\``,
      '',
    ].filter(Boolean);

    for (const m of data.messages) {
      const tag = m.role === 'user' ? '用户' : 'AI';
      const hitMark = m.is_hit ? ' ⭐' : '';
      lines.push(`**[${tag} #${m.seq}]** (${formatDateTime(m.ts)})${hitMark}`);
      lines.push(m.text.slice(0, 1800) + (m.text.length > 1800 ? '\n…[摘要截断]' : ''));
      lines.push('');
    }

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: data,
    };
  }
);

// Tool 4: Reindex (incremental or force full rebuild)
registerAppTool(
  server,
  'reindex_chats',
  {
    title: '同步/重建全平台对话索引',
    description: '立即扫描本机 9 大 AI Agent 日志并更新全文索引。默认增量同步（毫秒级），传入 force=true 时全量重建。',
    inputSchema: {
      force: z.boolean().optional().describe('是否强制全量重建索引，默认 false（增量）'),
      agents: z.array(z.enum(VALID_AGENTS)).optional().describe('可选仅同步指定 Agent'),
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  async ({ force = false, agents } = {}) => {
    const report = index.syncIndex({ force, agents });
    const lines = [
      `索引${force ? '全量重建' : '增量同步'}完成，耗时 **${report.duration_ms}ms**。`,
      `当前累计：**${report.totals.sessions}** 个会话 / **${report.totals.messages}** 条消息（本次更新 ${report.sessions_updated} 个会话）。`,
      '',
      '| Agent | 状态 | 会话数 | 耗时 |',
      '| --- | --- | ---: | ---: |',
    ];
    for (const a of report.adapters) {
      const stat = report.by_agent.find((x) => x.agent === a.agent);
      const stText = a.status === 'ok' ? '正常' : `失败: ${a.error}`;
      lines.push(`| ${a.label} | ${stText} | ${stat ? stat.sessions : 0} | ${a.duration_ms}ms |`);
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { report, stats: index.getStats() },
    };
  }
);

// Tool 5: Index statistics
registerAppTool(
  server,
  'get_index_stats',
  {
    title: '查看索引状态与统计',
    description: '查看当前全平台对话索引覆盖的各 Agent 会话数、消息数、数据库大小与同步状态。',
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  async () => {
    const stats = index.getStats();
    const lines = [
      `总计 **${stats.totals.sessions}** 个会话、**${stats.totals.messages}** 条消息，索引大小 **${(stats.db_size_bytes / 1024 / 1024).toFixed(2)} MB**。`,
      '',
      '| Agent | 会话数 | 消息数 | 最近更新 |',
      '| --- | ---: | ---: | --- |',
    ];
    for (const a of stats.by_agent) {
      lines.push(`| ${a.label} | ${a.sessions} | ${a.messages} | ${formatDateTime(a.latest_at)} |`);
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { stats },
    };
  }
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[agent-chat-search] fatal:', err);
  process.exit(1);
});
