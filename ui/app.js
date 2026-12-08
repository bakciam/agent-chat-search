// MCP App frontend for Antigravity "全Agent对话搜索" panel.
// Bundled into a single self-contained HTML file (no external network requests).

import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'agent-chat-search', version: '0.1.0' }, {});

const state = {
  stats: null,
  results: [],
  totalSessions: 0,
  mode: 'browse',
  durationMs: 0,
  query: '',
  selectedAgents: new Set(),
  role: 'all',
  days: 0,
  cwd: '',
  loading: false,
  syncing: false,
  activeSessionUid: null,
  sessionDetail: null,
  loadingDetail: false,
  capabilities: {},
  statusText: '',
  mobileShowDetail: false,
};

const el = {};
let searchTimer = null;
let initializedFromTool = false;

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderHighlightedHtml(str) {
  const escaped = escapeHtml(str);
  return escaped.replace(/&lt;&lt;H&gt;&gt;([\s\S]*?)&lt;&lt;\/H&gt;&gt;/g, '<mark>$1</mark>');
}

function highlightRawText(text, query) {
  let html = escapeHtml(text);
  const terms = String(query || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (terms.length > 0) {
    const escaped = terms.map((t) =>
      escapeHtml(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    );
    const re = new RegExp(`(${escaped.join('|')})`, 'gi');
    html = html.replace(re, '<mark>$1</mark>');
  }
  return html;
}

function formatTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const now = new Date();
  const diffMs = now.getTime() - ms;
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (diffMs >= 0 && diffMs < 86400000 && d.getDate() === now.getDate()) {
    return `今天 ${hhmm}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm}`;
  }
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function shortCwd(cwd) {
  if (!cwd) return '';
  const norm = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = norm.split('/');
  if (parts.length <= 2) return cwd;
  return '…/' + parts.slice(-2).join('/');
}

function showToast(msg) {
  const t = $('toast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.remove('show'), 2200);
}

function renderAgentPills() {
  const wrap = $('agentPills');
  if (!wrap) return;
  const byAgent = state.stats?.by_agent || [];
  const total = state.stats?.totals?.sessions ?? 0;

  const pills = [];
  const allActive = state.selectedAgents.size === 0;
  pills.push(`
    <button class="pill ${allActive ? 'active' : ''}" data-agent="">
      <span class="dot" style="background: var(--accent)"></span>
      <span>全部</span>
      <span class="cnt">${total}</span>
    </button>
  `);

  for (const a of byAgent) {
    const active = state.selectedAgents.has(a.agent);
    pills.push(`
      <button class="pill ${active ? 'active' : ''}" data-agent="${escapeHtml(a.agent)}" title="${escapeHtml(a.label)} (${a.messages} 条消息)">
        <span class="dot" style="background:${escapeHtml(a.color)}"></span>
        <span>${escapeHtml(a.label)}</span>
        <span class="cnt">${a.sessions}</span>
      </button>
    `);
  }
  wrap.innerHTML = pills.join('');
}

function renderHeaderStats() {
  const badge = $('statsBadge');
  if (!badge) return;
  if (state.syncing) {
    badge.textContent = '正在扫描 9 大 Agent 建索引…';
    badge.className = 'stats-badge syncing';
    return;
  }
  const s = state.stats?.totals?.sessions ?? 0;
  const m = state.stats?.totals?.messages ?? 0;
  const mb = state.stats?.db_size_bytes
    ? (state.stats.db_size_bytes / 1024 / 1024).toFixed(1) + ' MB'
    : '';
  badge.textContent = `${s} 会话 · ${m.toLocaleString()} 消息${mb ? ' · ' + mb : ''}`;
  badge.className = 'stats-badge';
}

function renderResults() {
  const listEl = $('resultList');
  const metaEl = $('resultMeta');
  if (!listEl || !metaEl) return;

  if (state.syncing && state.results.length === 0) {
    metaEl.textContent = '首次建立全平台索引中…';
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="spinner"></div>
        <div class="empty-title">正在扫描本机 9 大 AI Agent 对话</div>
        <div class="empty-sub">首次全量索引（含 .dsh 压缩日志解压）大约需要 10–20 秒，后续增量同步仅需 ~0.2 秒。</div>
      </div>
    `;
    return;
  }

  if (state.loading) {
    metaEl.textContent = '检索中…';
  } else if (state.query) {
    metaEl.textContent = `命中 ${state.totalSessions} 个会话（显示前 ${state.results.length} 条 · ${state.durationMs}ms）`;
  } else {
    metaEl.textContent = `最近会话（共 ${state.totalSessions} 个 · 显示前 ${state.results.length} 条）`;
  }

  if (state.results.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">${state.query ? '没有匹配的对话' : '暂无已索引会话'}</div>
        <div class="empty-sub">${
          state.query
            ? '试试缩短关键词、去掉空格限定，或切换到「全部」平台；也可以点击右上角「同步索引」获取最新记录。'
            : '点击右上角「同步索引」扫描本机所有 AI Agent 历史会话。'
        }</div>
      </div>
    `;
    return;
  }

  listEl.innerHTML = state.results
    .map((r) => {
      const selected = r.session_uid === state.activeSessionUid ? 'selected' : '';
      const snips = (r.matches || [])
        .slice(0, 2)
        .map(
          (m) => `
          <div class="snippet-row">
            <span class="role-tag ${m.role}">${m.role === 'user' ? '我' : 'AI'}</span>
            <span class="snippet-text">${renderHighlightedHtml(m.snippet)}</span>
          </div>
        `
        )
        .join('');
      const hitBadge = r.hit_count > 0 ? `<span class="hit-badge">${r.hit_count} 处命中</span>` : '';
      const cwdBadge = r.cwd ? `<span class="cwd-tag" title="${escapeHtml(r.cwd)}">${escapeHtml(shortCwd(r.cwd))}</span>` : '';

      return `
        <div class="card ${selected}" data-uid="${escapeHtml(r.session_uid)}" data-seq="${r.matches?.[0]?.seq ?? 0}">
          <div class="card-top">
            <span class="agent-badge" style="--c:${escapeHtml(r.agent_color)}">${escapeHtml(r.agent_label)}</span>
            ${hitBadge}
            <span class="time-text">${escapeHtml(formatTime(r.updated_at))}</span>
          </div>
          <div class="card-title">${highlightRawText(r.title, state.query)}</div>
          ${cwdBadge ? `<div class="card-cwd">${cwdBadge}<span class="msg-cnt">${r.message_count} 条消息</span></div>` : `<div class="card-cwd"><span class="msg-cnt">${r.message_count} 条消息</span></div>`}
          ${snips ? `<div class="card-snippets">${snips}</div>` : ''}
        </div>
      `;
    })
    .join('');
}

function renderDetail() {
  const pane = $('detailPane');
  const mainGrid = $('mainGrid');
  if (!pane || !mainGrid) return;

  mainGrid.classList.toggle('show-detail', Boolean(state.mobileShowDetail && state.activeSessionUid));

  if (state.loadingDetail) {
    pane.innerHTML = `
      <div class="empty-state">
        <div class="spinner"></div>
        <div class="empty-title">加载会话上下文…</div>
      </div>
    `;
    return;
  }

  if (!state.sessionDetail) {
    pane.innerHTML = `
      <div class="empty-state">
        <div class="empty-title">选择左侧任意会话查看详情</div>
        <div class="empty-sub">支持按命中轮次自动定位、复制上下文${
          state.capabilities?.updateModelContext ? '，以及一键引用到当前对话输入框' : ''
        }。</div>
      </div>
    `;
    return;
  }

  const { session: s, messages, offset, total } = state.sessionDetail;
  const canAttach = Boolean(state.capabilities?.updateModelContext);
  const canPrev = offset > 0;
  const canNext = offset + messages.length < total;

  const msgsHtml = messages
    .map(
      (m) => `
      <div class="msg-item ${m.role} ${m.is_hit ? 'hit' : ''}" data-seq="${m.seq}">
        <div class="msg-meta">
          <span class="role-tag ${m.role}">${m.role === 'user' ? '用户' : 'AI'} #${m.seq}</span>
          <span>${escapeHtml(formatTime(m.ts))}</span>
          ${m.is_hit ? '<span class="hit-pill">命中</span>' : ''}
        </div>
        <div class="msg-body">${highlightRawText(m.text, state.query)}</div>
      </div>
    `
    )
    .join('');

  pane.innerHTML = `
    <div class="detail-header">
      <div class="detail-head-row">
        <button class="btn ghost back-btn" id="backBtn">← 返回列表</button>
        <span class="agent-badge" style="--c:${escapeHtml(s.agent_color)}">${escapeHtml(s.agent_label)}</span>
        <span class="detail-time">${escapeHtml(formatTime(s.updated_at))} · 共 ${total} 条</span>
      </div>
      <div class="detail-title">${escapeHtml(s.title)}</div>
      <div class="detail-sub">
        ${s.cwd ? `<span class="mono" title="${escapeHtml(s.cwd)}">目录: ${escapeHtml(s.cwd)}</span>` : ''}
        <span class="mono">ID: ${escapeHtml(s.session_id)}</span>
      </div>
      <div class="detail-actions">
        ${canAttach ? '<button class="btn primary" id="attachCtxBtn">引用到当前对话</button>' : ''}
        <button class="btn" id="copyDetailBtn">复制摘要</button>
        ${canPrev ? `<button class="btn ghost" id="prevPageBtn">上一页</button>` : ''}
        ${canNext ? `<button class="btn ghost" id="nextPageBtn">下一页 (${offset + messages.length}/${total})</button>` : ''}
      </div>
    </div>
    <div class="detail-messages" id="detailMessages">
      ${msgsHtml || '<div class="empty-sub" style="padding:20px">暂无可显示消息</div>'}
    </div>
  `;

  $('backBtn')?.addEventListener('click', () => {
    state.mobileShowDetail = false;
    renderDetail();
  });

  $('copyDetailBtn')?.addEventListener('click', async () => {
    const text = buildContextMarkdown(state.sessionDetail);
    try {
      await navigator.clipboard.writeText(text);
      showToast('已复制会话摘要到剪贴板');
    } catch {
      showToast('剪贴板受限，请手动选中复制');
    }
  });

  $('attachCtxBtn')?.addEventListener('click', async () => {
    try {
      const md = buildContextMarkdown(state.sessionDetail);
      await app.updateModelContext({
        content: [{ type: 'text', text: md }],
      });
      showToast('已引用到当前对话输入框');
    } catch (err) {
      showToast('引用失败: ' + (err?.message || err));
    }
  });

  $('prevPageBtn')?.addEventListener('click', () => {
    const nextOffset = Math.max(0, offset - 40);
    loadSessionDetail(s.session_uid, { offset: nextOffset });
  });

  $('nextPageBtn')?.addEventListener('click', () => {
    loadSessionDetail(s.session_uid, { offset: offset + 40 });
  });

  // Scroll first hit message into view
  const firstHit = pane.querySelector('.msg-item.hit');
  if (firstHit) {
    firstHit.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function buildContextMarkdown(detail) {
  const s = detail.session;
  const header = [
    `[跨Agent历史对话引用]`,
    `- 平台: ${s.agent_label}`,
    `- 标题: ${s.title}`,
    `- 会话ID: ${s.session_id}`,
    s.cwd ? `- 目录: ${s.cwd}` : '',
    `- 时间: ${formatTime(s.updated_at)}`,
    '',
  ]
    .filter(Boolean)
    .join('\n');

  const picked = detail.messages.slice(0, 12);
  const body = picked
    .map((m) => `### ${m.role === 'user' ? '用户' : 'AI'} #${m.seq}\n${m.text.slice(0, 1000)}`)
    .join('\n\n');
  return header + body;
}

async function runSearch() {
  state.loading = true;
  renderResults();
  try {
    const args = {
      query: state.query,
      role: state.role,
      days: state.days,
      cwd: state.cwd,
      limit: 40,
    };
    if (state.selectedAgents.size > 0) {
      args.agents = Array.from(state.selectedAgents);
    }
    const res = await app.callServerTool({ name: 'search_chats', arguments: args });
    const sc = res?.structuredContent;
    if (sc?.stats) state.stats = sc.stats;
    if (sc?.search) {
      state.results = sc.search.results || [];
      state.totalSessions = sc.search.total_sessions || 0;
      state.mode = sc.search.mode || 'browse';
      state.durationMs = sc.search.duration_ms || 0;
    }
  } catch (err) {
    showToast('检索失败: ' + (err?.message || err));
  } finally {
    state.loading = false;
    renderHeaderStats();
    renderAgentPills();
    renderResults();
  }
}

async function loadSessionDetail(sessionUid, opts = {}) {
  state.activeSessionUid = sessionUid;
  state.mobileShowDetail = true;
  state.loadingDetail = true;
  renderResults();
  renderDetail();
  try {
    const args = {
      session_uid: sessionUid,
      limit: 40,
      query: state.query,
    };
    if (typeof opts.around_seq === 'number') args.around_seq = opts.around_seq;
    if (typeof opts.offset === 'number') args.offset = opts.offset;

    const res = await app.callServerTool({ name: 'get_session_messages', arguments: args });
    if (res?.structuredContent) {
      state.sessionDetail = res.structuredContent;
    }
  } catch (err) {
    showToast('加载会话失败: ' + (err?.message || err));
  } finally {
    state.loadingDetail = false;
    renderDetail();
  }
}

async function triggerReindex(force = false) {
  if (state.syncing) return;
  state.syncing = true;
  renderHeaderStats();
  renderResults();
  try {
    const res = await app.callServerTool({
      name: 'reindex_chats',
      arguments: { force },
    });
    const sc = res?.structuredContent;
    if (sc?.stats) state.stats = sc.stats;
    const ms = sc?.report?.duration_ms ?? 0;
    const upd = sc?.report?.sessions_updated ?? 0;
    showToast(`${force ? '全量重建' : '增量同步'}完成（${ms}ms，更新 ${upd} 个会话）`);
    await runSearch();
  } catch (err) {
    showToast('同步索引失败: ' + (err?.message || err));
  } finally {
    state.syncing = false;
    renderHeaderStats();
  }
}

function applyPayload(sc) {
  if (!sc) return;
  initializedFromTool = true;
  if (sc.stats) state.stats = sc.stats;
  if (sc.filters) {
    state.query = sc.filters.query || '';
    state.role = sc.filters.role || 'all';
    state.days = sc.filters.days || 0;
    state.selectedAgents = new Set(sc.filters.agents || []);
    if ($('searchInput')) $('searchInput').value = state.query;
    if ($('roleSelect')) $('roleSelect').value = state.role;
    if ($('daysSelect')) $('daysSelect').value = String(state.days);
  }
  if (sc.search) {
    state.results = sc.search.results || [];
    state.totalSessions = sc.search.total_sessions || 0;
    state.mode = sc.search.mode || 'browse';
    state.durationMs = sc.search.duration_ms || 0;
  }
  renderHeaderStats();
  renderAgentPills();
  renderResults();
  renderDetail();

  if (sc.needs_initial_index) {
    triggerReindex(false);
  }
}

function bindEvents() {
  const input = $('searchInput');
  const clearBtn = $('clearBtn');

  input.addEventListener('input', () => {
    state.query = input.value;
    clearBtn.style.display = state.query ? 'inline-flex' : 'none';
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(), 260);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      clearTimeout(searchTimer);
      state.query = input.value;
      runSearch();
    }
  });

  clearBtn.addEventListener('click', () => {
    input.value = '';
    state.query = '';
    clearBtn.style.display = 'none';
    runSearch();
    input.focus();
  });

  $('roleSelect').addEventListener('change', (e) => {
    state.role = e.target.value;
    runSearch();
  });

  $('daysSelect').addEventListener('change', (e) => {
    state.days = Number(e.target.value) || 0;
    runSearch();
  });

  $('cwdInput').addEventListener('input', (e) => {
    state.cwd = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(), 320);
  });

  $('syncBtn').addEventListener('click', () => triggerReindex(false));
  $('rebuildBtn').addEventListener('click', () => triggerReindex(true));

  $('agentPills').addEventListener('click', (e) => {
    const btn = e.target.closest('button.pill');
    if (!btn) return;
    const agent = btn.dataset.agent;
    if (!agent) {
      state.selectedAgents.clear();
    } else if (e.ctrlKey || e.metaKey) {
      if (state.selectedAgents.has(agent)) state.selectedAgents.delete(agent);
      else state.selectedAgents.add(agent);
    } else {
      if (state.selectedAgents.size === 1 && state.selectedAgents.has(agent)) {
        state.selectedAgents.clear();
      } else {
        state.selectedAgents = new Set([agent]);
      }
    }
    renderAgentPills();
    runSearch();
  });

  $('resultList').addEventListener('click', (e) => {
    const card = e.target.closest('.card');
    if (!card) return;
    const uid = card.dataset.uid;
    const seq = Number(card.dataset.seq) || 0;
    loadSessionDetail(uid, state.query ? { around_seq: seq } : { offset: 0 });
  });
}

// Register SDK handlers BEFORE connect()
app.ontoolinput = ({ arguments: args }) => {
  if (args && typeof args.query === 'string' && $('searchInput')) {
    state.query = args.query;
    $('searchInput').value = args.query;
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applyPayload(result.structuredContent);
  }
};

app.onhostcontextchanged = (ctx) => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  bindEvents();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  state.capabilities = app.getHostCapabilities() || {};
  renderDetail();

  // Fallback if opened without initial tool result
  setTimeout(() => {
    if (!initializedFromTool && !state.stats) {
      runSearch();
    }
  }, 500);
}

boot().catch((err) => {
  console.error('MCP App boot failed:', err);
});
