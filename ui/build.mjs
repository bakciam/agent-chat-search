// Bundles ui/app.js + styles into a single self-contained dist/app.html for MCP App CSP.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const result = await esbuild.build({
  entryPoints: [path.join(__dirname, 'app.js')],
  bundle: true,
  format: 'esm',
  minify: true,
  write: false,
  target: ['es2022'],
});

const jsCode = result.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');

const css = `
:root {
  --bg: var(--color-background-primary, #ffffff);
  --bg-2: var(--color-background-secondary, #f6f7f9);
  --bg-3: var(--color-background-tertiary, #eef0f4);
  --fg: var(--color-text-primary, #171a1f);
  --fg-2: var(--color-text-secondary, #525b68);
  --fg-3: var(--color-text-tertiary, #7f8998);
  --border: var(--color-border-primary, #e2e6ec);
  --border-2: var(--color-border-secondary, #d0d6e0);
  --accent: var(--color-background-info, #2563eb);
  --accent-text: #2563eb;
  --font: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
[data-theme="dark"] {
  --bg: var(--color-background-primary, #13151a);
  --bg-2: var(--color-background-secondary, #1b1f27);
  --bg-3: var(--color-background-tertiary, #252b36);
  --fg: var(--color-text-primary, #e8edf5);
  --fg-2: var(--color-text-secondary, #a7b1c2);
  --fg-3: var(--color-text-tertiary, #788396);
  --border: var(--color-border-primary, #2a313d);
  --border-2: var(--color-border-secondary, #384152);
  --accent-text: #60a5fa;
}
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0; height: 100%; width: 100%;
  background: var(--bg); color: var(--fg);
  font-family: var(--font); font-size: 13px; line-height: 1.5;
  overflow: hidden;
}
.app-shell {
  display: flex; flex-direction: column; height: 100vh; width: 100%;
}
.topbar {
  padding: 12px 14px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
  flex-shrink: 0;
  display: flex; flex-direction: column; gap: 8px;
}
.title-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
}
.brand {
  display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px;
}
.brand-dot {
  width: 9px; height: 9px; border-radius: 50%; background: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59,130,246,0.18);
}
.stats-badge {
  font-size: 11px; color: var(--fg-2); background: var(--bg-2);
  padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border);
}
.stats-badge.syncing {
  color: #2563eb; border-color: rgba(37,99,235,0.4); background: rgba(37,99,235,0.08);
}
.top-actions { display: flex; gap: 6px; align-items: center; }
.search-row {
  display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
}
.search-box {
  position: relative; flex: 1; min-width: 200px; display: flex; align-items: center;
}
.search-box input {
  width: 100%; padding: 7px 28px 7px 11px;
  border: 1px solid var(--border-2); border-radius: 8px;
  background: var(--bg-2); color: var(--fg); font-size: 13px; outline: none;
  transition: border-color .15s, box-shadow .15s;
}
.search-box input:focus {
  border-color: #3b82f6; box-shadow: 0 0 0 2px rgba(59,130,246,0.18); background: var(--bg);
}
.clear-btn {
  position: absolute; right: 6px; border: none; background: transparent;
  color: var(--fg-3); cursor: pointer; font-size: 14px; padding: 2px 5px;
  display: none; align-items: center; justify-content: center;
}
.clear-btn:hover { color: var(--fg); }
.filter-select, .cwd-input {
  padding: 6px 8px; border-radius: 7px; border: 1px solid var(--border);
  background: var(--bg-2); color: var(--fg); font-size: 12px; outline: none;
}
.cwd-input { width: 120px; }
.filter-select:focus, .cwd-input:focus { border-color: #3b82f6; }
.btn {
  padding: 5px 10px; border-radius: 7px; border: 1px solid var(--border-2);
  background: var(--bg-2); color: var(--fg); font-size: 12px; cursor: pointer;
  display: inline-flex; align-items: center; gap: 4px; white-space: nowrap;
}
.btn:hover { background: var(--bg-3); }
.btn.primary {
  background: #2563eb; border-color: #2563eb; color: #fff;
}
.btn.primary:hover { background: #1d4ed8; }
.btn.ghost { background: transparent; border-color: transparent; color: var(--fg-2); }
.btn.ghost:hover { background: var(--bg-2); color: var(--fg); }

.pills-row {
  display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px;
  scrollbar-width: thin;
}
.pill {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border);
  background: var(--bg-2); color: var(--fg-2); font-size: 11.5px;
  cursor: pointer; white-space: nowrap; flex-shrink: 0;
  transition: all .12s;
}
.pill:hover { border-color: var(--border-2); color: var(--fg); }
.pill.active {
  background: rgba(37,99,235,0.12); border-color: #3b82f6; color: var(--accent-text); font-weight: 600;
}
.pill .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.pill .cnt { font-size: 10.5px; opacity: 0.78; }

.main-grid {
  flex: 1; min-height: 0; display: grid;
  grid-template-columns: minmax(290px, 42%) 1fr;
}
.list-col {
  border-right: 1px solid var(--border);
  display: flex; flex-direction: column; min-height: 0; background: var(--bg);
}
.list-meta {
  padding: 6px 12px; font-size: 11.5px; color: var(--fg-3);
  border-bottom: 1px solid var(--border); background: var(--bg-2); flex-shrink: 0;
}
.result-list {
  flex: 1; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 7px;
}
.card {
  padding: 10px 11px; border-radius: 9px; border: 1px solid var(--border);
  background: var(--bg); cursor: pointer; transition: border-color .12s, background .12s;
}
.card:hover { border-color: var(--border-2); background: var(--bg-2); }
.card.selected {
  border-color: #3b82f6; background: rgba(37,99,235,0.06);
}
.card-top {
  display: flex; align-items: center; gap: 6px; margin-bottom: 4px;
}
.agent-badge {
  font-size: 10.5px; font-weight: 600; padding: 1px 7px; border-radius: 999px;
  color: var(--c, #3b82f6);
  background: color-mix(in srgb, var(--c, #3b82f6) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--c, #3b82f6) 30%, transparent);
}
.hit-badge {
  font-size: 10.5px; padding: 1px 6px; border-radius: 6px;
  background: rgba(245,158,11,0.14); color: #d97706; font-weight: 600;
}
.time-text { margin-left: auto; font-size: 11px; color: var(--fg-3); }
.card-title {
  font-weight: 600; font-size: 13px; color: var(--fg);
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.card-cwd {
  display: flex; align-items: center; justify-content: space-between; gap: 6px;
  margin-top: 4px; font-size: 11px; color: var(--fg-3);
}
.cwd-tag {
  font-family: var(--mono); background: var(--bg-2); padding: 0 5px; border-radius: 4px;
  max-width: 72%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.card-snippets {
  margin-top: 6px; padding-top: 6px; border-top: 1px dashed var(--border);
  display: flex; flex-direction: column; gap: 4px;
}
.snippet-row { display: flex; gap: 6px; align-items: flex-start; font-size: 12px; color: var(--fg-2); }
.snippet-text {
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  word-break: break-word;
}
.role-tag {
  font-size: 10px; font-weight: 600; padding: 0 5px; border-radius: 4px;
  flex-shrink: 0; line-height: 1.6;
}
.role-tag.user { background: rgba(37,99,235,0.12); color: #2563eb; }
.role-tag.assistant { background: rgba(16,163,127,0.12); color: #059669; }
[data-theme="dark"] .role-tag.user { color: #60a5fa; }
[data-theme="dark"] .role-tag.assistant { color: #34d399; }

mark {
  background: rgba(250, 204, 21, 0.36); color: inherit;
  padding: 0 2px; border-radius: 3px; font-weight: 600;
}
[data-theme="dark"] mark { background: rgba(234, 179, 8, 0.32); }

.detail-col {
  display: flex; flex-direction: column; min-height: 0; background: var(--bg-2);
}
.detail-header {
  padding: 12px 14px; border-bottom: 1px solid var(--border); background: var(--bg);
  flex-shrink: 0; display: flex; flex-direction: column; gap: 6px;
}
.detail-head-row { display: flex; align-items: center; gap: 8px; }
.back-btn { display: none; }
.detail-time { margin-left: auto; font-size: 11.5px; color: var(--fg-3); }
.detail-title { font-weight: 600; font-size: 14px; word-break: break-word; }
.detail-sub {
  display: flex; flex-wrap: wrap; gap: 10px; font-size: 11px; color: var(--fg-3);
}
.mono { font-family: var(--mono); word-break: break-all; }
.detail-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.detail-messages {
  flex: 1; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 10px;
}
.msg-item {
  padding: 9px 12px; border-radius: 9px; border: 1px solid var(--border);
  background: var(--bg);
}
.msg-item.user { border-left: 3px solid #3b82f6; }
.msg-item.assistant { border-left: 3px solid #10b981; }
.msg-item.hit {
  border-color: #f59e0b; box-shadow: 0 0 0 1px rgba(245,158,11,0.35);
}
.msg-meta {
  display: flex; align-items: center; gap: 8px; margin-bottom: 5px; font-size: 11px; color: var(--fg-3);
}
.hit-pill {
  background: rgba(245,158,11,0.18); color: #d97706; padding: 0 6px; border-radius: 999px; font-weight: 600;
}
.msg-body {
  white-space: pre-wrap; word-break: break-word; font-size: 12.5px; line-height: 1.55;
}

.empty-state {
  flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
  text-align: center; padding: 32px 20px; color: var(--fg-2); gap: 8px;
}
.empty-title { font-weight: 600; font-size: 14px; color: var(--fg); }
.empty-sub { font-size: 12px; color: var(--fg-3); max-width: 340px; }
.spinner {
  width: 24px; height: 24px; border: 2.5px solid var(--border-2);
  border-top-color: #3b82f6; border-radius: 50%; animation: spin .75s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }

.toast {
  position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%) translateY(16px);
  background: #1f2937; color: #fff; padding: 7px 14px; border-radius: 8px;
  font-size: 12px; opacity: 0; pointer-events: none; transition: all .2s; z-index: 99;
}
.toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }

/* Narrow side pane adaptive single-column switch */
@media (max-width: 720px) {
  .main-grid { grid-template-columns: 1fr; }
  .detail-col { display: none; }
  .main-grid.show-detail .list-col { display: none; }
  .main-grid.show-detail .detail-col { display: flex; }
  .back-btn { display: inline-flex; padding: 3px 6px; }
}
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>全Agent对话搜索</title>
  <style>${css}</style>
</head>
<body>
  <div class="app-shell">
    <header class="topbar">
      <div class="title-row">
        <div class="brand">
          <span class="brand-dot"></span>
          <span>全 Agent 对话搜索</span>
          <span id="statsBadge" class="stats-badge">初始化中…</span>
        </div>
        <div class="top-actions">
          <button id="syncBtn" class="btn" title="增量同步最新改动">同步索引</button>
          <button id="rebuildBtn" class="btn ghost" title="强制重新扫描所有平台">全量重建</button>
        </div>
      </div>

      <div class="search-row">
        <div class="search-box">
          <input id="searchInput" type="text" placeholder="搜索所有 AI 对话（支持中文子串、空格多词 AND，例如：WebSocket 重连）" autocomplete="off" />
          <button id="clearBtn" class="clear-btn" title="清空">×</button>
        </div>
        <select id="roleSelect" class="filter-select" title="按角色过滤">
          <option value="all">全部角色</option>
          <option value="user">仅用户提问</option>
          <option value="assistant">仅 AI 回复</option>
        </select>
        <select id="daysSelect" class="filter-select" title="按时间过滤">
          <option value="0">全部时间</option>
          <option value="7">近 7 天</option>
          <option value="30">近 30 天</option>
          <option value="90">近 90 天</option>
        </select>
        <input id="cwdInput" class="cwd-input" type="text" placeholder="目录过滤(如 my-app)" />
      </div>

      <div id="agentPills" class="pills-row"></div>
    </header>

    <main id="mainGrid" class="main-grid">
      <section class="list-col">
        <div id="resultMeta" class="list-meta">准备就绪</div>
        <div id="resultList" class="result-list"></div>
      </section>
      <section id="detailPane" class="detail-col"></section>
    </main>
  </div>
  <div id="toast" class="toast"></div>
  <script type="module">${jsCode}</script>
</body>
</html>`;

const outDir = path.join(ROOT, 'dist');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'app.html');
fs.writeFileSync(outFile, html, 'utf8');
console.log(`Built ${outFile} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB)`);
