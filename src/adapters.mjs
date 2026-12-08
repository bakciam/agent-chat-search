// Read-only adapters for 9 local AI Agent chat stores.
// Every adapter is strictly read-only and isolated so a format change in one
// agent never breaks indexing for the others.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import {
  cleanMessageText,
  flattenContent,
  makeTitle,
  normalizeTimestamp,
  redactSecrets,
} from './sanitize.mjs';

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

function getCursorGlobalDbPath() {
  if (process.platform === 'darwin') {
    return path.join(HOME, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  if (process.platform === 'linux') {
    return path.join(HOME, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
  return path.join(APPDATA, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export const AGENT_META = {
  antigravity: { id: 'antigravity', label: 'Antigravity', color: '#4285F4' },
  codex: { id: 'codex', label: 'Codex', color: '#10A37F' },
  workbuddy: { id: 'workbuddy', label: 'WorkBuddy', color: '#F59E0B' },
  dsh: { id: 'dsh', label: 'DeepSeek Harness', color: '#6366F1' },
  cline: { id: 'cline', label: 'Cline', color: '#EC4899' },
  claude: { id: 'claude', label: 'Claude Code', color: '#D97706' },
  grok: { id: 'grok', label: 'Grok CLI', color: '#64748B' },
  cursor: { id: 'cursor', label: 'Cursor', color: '#06B6D4' },
  gemini_cli: { id: 'gemini_cli', label: 'Gemini CLI', color: '#8B5CF6' },
};

function safeStat(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

function listFiles(dir, predicate, maxDepth = 4, depth = 0, out = []) {
  if (depth > maxDepth) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name === 'chunks' || ent.name === 'modify_backup' || ent.name === 'modify_backup_v2') {
        continue;
      }
      listFiles(full, predicate, maxDepth, depth + 1, out);
    } else if (ent.isFile() && predicate(full, ent.name)) {
      out.push(full);
    }
  }
  return out;
}

function openSqliteReadOnly(dbPath) {
  try {
    return { db: new DatabaseSync(dbPath, { readOnly: true }), cleanup: () => {} };
  } catch {
    // Fallback: copy to temp snapshot if main DB is locked by running app
    const tmpBase = path.join(os.tmpdir(), `acs_ro_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.db`);
    fs.copyFileSync(dbPath, tmpBase);
    for (const suf of ['-wal', '-shm']) {
      if (fs.existsSync(dbPath + suf)) {
        try { fs.copyFileSync(dbPath + suf, tmpBase + suf); } catch {}
      }
    }
    const db = new DatabaseSync(tmpBase, { readOnly: true });
    return {
      db,
      cleanup: () => {
        try { db.close(); } catch {}
        for (const f of [tmpBase, tmpBase + '-wal', tmpBase + '-shm']) {
          try { fs.unlinkSync(f); } catch {}
        }
      },
    };
  }
}

function dbFingerprint(dbPath) {
  const st = safeStat(dbPath);
  if (!st) return null;
  const wal = safeStat(dbPath + '-wal');
  const mtimeMs = Math.max(st.mtimeMs, wal ? wal.mtimeMs : 0);
  const sizeBytes = st.size + (wal ? wal.size : 0);
  return { mtimeMs: Math.round(mtimeMs), sizeBytes };
}

function decodeDshProjectName(encoded) {
  // e.g. --D-my-app-- or --D-~4E2D~6587--
  let s = encoded.replace(/^--|--$/g, '');
  s = s.replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  if (/^[A-Za-z]-/.test(s)) {
    s = s[0] + ':\\' + s.slice(2).replace(/-/g, '\\');
  }
  return s;
}

function decompressMultiFrameZstd(buf) {
  const chunks = [];
  let pos = 0;
  while (pos < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos);
    if (idx === -1) break;
    try {
      const dec = zlib.zstdDecompressSync(buf.subarray(idx));
      chunks.push(dec);
    } catch {
      // False magic match inside compressed payload; continue scanning
    }
    pos = idx + 4;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function buildPreview(messages) {
  const first = messages.find((m) => m.role === 'user' && m.text) || messages[0];
  if (!first) return '';
  return redactSecrets(first.text).replace(/\s+/g, ' ').slice(0, 220);
}

function finalizeSession(base) {
  const messages = [];
  let seq = 0;
  for (const m of base.messages) {
    const cleaned = cleanMessageText(m.text, m.role);
    if (!cleaned) continue;
    messages.push({
      role: m.role,
      seq: seq++,
      ts: normalizeTimestamp(m.ts, base.updated_at || base.created_at || 0),
      text: cleaned,
    });
  }
  if (messages.length === 0) return null;
  const created = base.created_at || messages[0].ts || 0;
  const updated = base.updated_at || messages[messages.length - 1].ts || created;
  return {
    session_uid: `${base.agent}:${base.session_id}`,
    agent: base.agent,
    session_id: base.session_id,
    title: makeTitle(base.title, messages),
    cwd: (base.cwd || '').replace(/^\\\\\?\\/, ''),
    created_at: created,
    updated_at: updated,
    file_path: base.file_path || '',
    message_count: messages.length,
    preview: buildPreview(messages),
    messages,
  };
}

// =========================================================================
// 1. Antigravity (~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl)
// =========================================================================
function collectAntigravity(shouldParseFile) {
  const root = path.join(HOME, '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(root)) return { sessions: [], touchedKeys: [], skipped: 0 };
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return { sessions: [], touchedKeys: [], skipped: 0 };
  }

  const sessions = [];
  const touchedKeys = [];
  let skipped = 0;

  for (const d of dirs) {
    const fp = path.join(root, d.name, '.system_generated', 'logs', 'transcript.jsonl');
    const st = safeStat(fp);
    if (!st) continue;
    const sourceKey = `antigravity:${fp}`;
    touchedKeys.push({ sourceKey, filePath: fp, mtimeMs: Math.round(st.mtimeMs), sizeBytes: st.size });
    if (!shouldParseFile(sourceKey, Math.round(st.mtimeMs), st.size)) {
      skipped++;
      continue;
    }

    const raw = fs.readFileSync(fp, 'utf8');
    const msgs = [];
    let createdAt = 0;
    let updatedAt = Math.round(st.mtimeMs);
    for (const line of raw.split('\n')) {
      if (!line.trim() || line[0] !== '{') continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const ts = normalizeTimestamp(o.created_at, 0);
      if (ts && (!createdAt || ts < createdAt)) createdAt = ts;
      if (ts && ts > updatedAt) updatedAt = ts;

      if (o.type === 'USER_INPUT' && o.content) {
        msgs.push({ role: 'user', ts, text: String(o.content) });
      } else if (o.type === 'PLANNER_RESPONSE' && o.content) {
        msgs.push({ role: 'assistant', ts, text: String(o.content) });
      }
    }
    const s = finalizeSession({
      agent: 'antigravity',
      session_id: d.name,
      title: '',
      cwd: '',
      created_at: createdAt || Math.round(st.birthtimeMs || st.mtimeMs),
      updated_at: updatedAt,
      file_path: fp,
      messages: msgs,
    });
    if (s) sessions.push({ sourceKey, session: s });
  }
  return { sessions, touchedKeys, skipped };
}

// =========================================================================
// 2. Codex (~/.codex/state_5.sqlite + thread_history_1.sqlite)
// =========================================================================
function collectCodex(shouldParseFile) {
  const stateDbPath = path.join(HOME, '.codex', 'state_5.sqlite');
  const histDbPath = path.join(HOME, '.codex', 'thread_history_1.sqlite');
  const fpState = dbFingerprint(stateDbPath);
  const fpHist = dbFingerprint(histDbPath);
  if (!fpState || !fpHist) return { sessions: [], touchedKeys: [], skipped: 0 };

  const sourceKey = `codex:${histDbPath}`;
  const mtimeMs = Math.max(fpState.mtimeMs, fpHist.mtimeMs);
  const sizeBytes = fpState.sizeBytes + fpHist.sizeBytes;
  const touchedKeys = [{ sourceKey, filePath: histDbPath, mtimeMs, sizeBytes }];

  if (!shouldParseFile(sourceKey, mtimeMs, sizeBytes)) {
    return { sessions: [], touchedKeys, skipped: 1 };
  }

  const sConn = openSqliteReadOnly(stateDbPath);
  const hConn = openSqliteReadOnly(histDbPath);
  const sessions = [];

  try {
    const metaMap = new Map();
    const threads = sConn.db
      .prepare('SELECT id, title, cwd, created_at, updated_at, rollout_path FROM threads')
      .all();
    for (const t of threads) {
      metaMap.set(t.id, t);
    }

    const items = hConn.db
      .prepare(
        "SELECT thread_id, item_type, created_at_ms, item_json FROM thread_items WHERE item_type IN ('userMessage', 'agentMessage') ORDER BY thread_id, rollout_ordinal ASC"
      )
      .all();

    const byThread = new Map();
    for (const row of items) {
      let o;
      try { o = JSON.parse(row.item_json); } catch { continue; }
      const role = row.item_type === 'userMessage' ? 'user' : 'assistant';
      const text = role === 'user' ? flattenContent(o.content) : String(o.text || flattenContent(o.content));
      if (!text) continue;
      let arr = byThread.get(row.thread_id);
      if (!arr) {
        arr = [];
        byThread.set(row.thread_id, arr);
      }
      arr.push({ role, ts: normalizeTimestamp(row.created_at_ms, 0), text });
    }

    for (const [tid, msgs] of byThread.entries()) {
      const meta = metaMap.get(tid);
      // Skip internal Guardian review sub-threads
      if (meta && meta.title === 'Guardian review') continue;
      const s = finalizeSession({
        agent: 'codex',
        session_id: tid,
        title: meta ? meta.title : '',
        cwd: meta ? meta.cwd : '',
        created_at: meta ? normalizeTimestamp(meta.created_at, 0) : 0,
        updated_at: meta ? normalizeTimestamp(meta.updated_at, 0) : 0,
        file_path: (meta && meta.rollout_path) || histDbPath,
        messages: msgs,
      });
      if (s) sessions.push({ sourceKey, session: s });
    }
  } finally {
    sConn.cleanup();
    hConn.cleanup();
    try { sConn.db.close(); } catch {}
    try { hConn.db.close(); } catch {}
  }

  return { sessions, touchedKeys, skipped: 0 };
}

// =========================================================================
// 3. WorkBuddy & WorkBuddy AI (~/.workbuddy/projects/*/*.jsonl)
// =========================================================================
function collectWorkBuddy(shouldParseFile) {
  const roots = [
    path.join(HOME, '.workbuddy', 'projects'),
    path.join(HOME, '.workbuddy-ai', 'projects'),
  ];
  const files = [];
  for (const r of roots) {
    if (fs.existsSync(r)) {
      listFiles(r, (fp, name) => name.endsWith('.jsonl'), 2, 0, files);
    }
  }

  const sessions = [];
  const touchedKeys = [];
  let skipped = 0;

  for (const fp of files) {
    const st = safeStat(fp);
    if (!st) continue;
    const sourceKey = `workbuddy:${fp}`;
    touchedKeys.push({ sourceKey, filePath: fp, mtimeMs: Math.round(st.mtimeMs), sizeBytes: st.size });
    if (!shouldParseFile(sourceKey, Math.round(st.mtimeMs), st.size)) {
      skipped++;
      continue;
    }

    const sid = path.basename(fp, '.jsonl');
    const raw = fs.readFileSync(fp, 'utf8');
    const msgs = [];
    let title = '';
    let cwd = '';
    let createdAt = 0;
    let updatedAt = Math.round(st.mtimeMs);

    for (const line of raw.split('\n')) {
      if (!line.trim() || line[0] !== '{') continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!cwd && o.cwd) cwd = String(o.cwd);
      if (o.type === 'ai-title' && o.aiTitle) {
        title = String(o.aiTitle);
        continue;
      }
      if (o.type === 'message' && (o.role === 'user' || o.role === 'assistant')) {
        const ts = normalizeTimestamp(o.timestamp, 0);
        if (ts && (!createdAt || ts < createdAt)) createdAt = ts;
        if (ts && ts > updatedAt) updatedAt = ts;
        const text = flattenContent(o.content);
        if (text) msgs.push({ role: o.role, ts, text });
      }
    }

    const s = finalizeSession({
      agent: 'workbuddy',
      session_id: sid,
      title,
      cwd: cwd || path.basename(path.dirname(fp)),
      created_at: createdAt || Math.round(st.birthtimeMs || st.mtimeMs),
      updated_at: updatedAt,
      file_path: fp,
      messages: msgs,
    });
    if (s) sessions.push({ sourceKey, session: s });
  }
  return { sessions, touchedKeys, skipped };
}

// =========================================================================
// 4. DeepSeek Harness (~/.dsh/sessions/*/*/*.jsonl.zstd)
// =========================================================================
function collectDsh(shouldParseFile) {
  const root = path.join(HOME, '.dsh', 'sessions');
  if (!fs.existsSync(root)) return { sessions: [], touchedKeys: [], skipped: 0 };
  const files = listFiles(root, (fp, name) => name.endsWith('.jsonl.zstd'), 3);

  const sessions = [];
  const touchedKeys = [];
  let skipped = 0;

  for (const fp of files) {
    const st = safeStat(fp);
    if (!st) continue;
    const sourceKey = `dsh:${fp}`;
    touchedKeys.push({ sourceKey, filePath: fp, mtimeMs: Math.round(st.mtimeMs), sizeBytes: st.size });
    if (!shouldParseFile(sourceKey, Math.round(st.mtimeMs), st.size)) {
      skipped++;
      continue;
    }

    let raw;
    try {
      raw = decompressMultiFrameZstd(fs.readFileSync(fp));
    } catch {
      continue;
    }

    const folderSid = path.basename(path.dirname(fp));
    const projEnc = path.basename(path.dirname(path.dirname(fp)));
    let sid = folderSid;
    let cwd = decodeDshProjectName(projEnc);
    let title = '';
    let createdAt = 0;
    let updatedAt = Math.round(st.mtimeMs);
    const msgs = [];

    for (const line of raw.split('\n')) {
      if (!line.trim() || line[0] !== '{') continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type === 'session') {
        if (o.id) sid = String(o.id);
        if (o.cwd) cwd = String(o.cwd);
        if (o.createdAt) createdAt = normalizeTimestamp(o.createdAt, 0);
      } else if (o.type === 'session/title' && o.data && o.data.title) {
        title = String(o.data.title);
      } else if (o.type === 'user/message' && o.data) {
        const ts = normalizeTimestamp(o.time, 0);
        if (ts > updatedAt) updatedAt = ts;
        const text = flattenContent(o.data.content);
        if (text) msgs.push({ role: 'user', ts, text });
      } else if (o.type === 'assistant/message' && o.data && o.data.message) {
        const ts = normalizeTimestamp(o.time, 0);
        if (ts > updatedAt) updatedAt = ts;
        const text = flattenContent(o.data.message.content);
        if (text) msgs.push({ role: 'assistant', ts, text });
      }
    }

    // Disambiguate if both session.jsonl.zstd and session.v4.jsonl.zstd exist in same folder
    const versionTag = path.basename(fp).includes('.v4.') ? '' : ':legacy';
    const s = finalizeSession({
      agent: 'dsh',
      session_id: sid + versionTag,
      title,
      cwd,
      created_at: createdAt || Math.round(st.birthtimeMs || st.mtimeMs),
      updated_at: updatedAt,
      file_path: fp,
      messages: msgs,
    });
    if (s) sessions.push({ sourceKey, session: s });
  }
  return { sessions, touchedKeys, skipped };
}

// =========================================================================
// 5. Cline (~/.cline/data/sessions/*/*.messages.json + session-search.db)
// =========================================================================
function collectCline(shouldParseFile) {
  const sdir = path.join(HOME, '.cline', 'data', 'sessions');
  if (!fs.existsSync(sdir)) return { sessions: [], touchedKeys: [], skipped: 0 };

  const titleMap = new Map();
  const searchDbPath = path.join(HOME, '.cline', 'data', 'db', 'session-search.db');
  if (fs.existsSync(searchDbPath)) {
    const conn = openSqliteReadOnly(searchDbPath);
    try {
      for (const r of conn.db.prepare('SELECT session_id, title FROM indexed_sessions').all()) {
        if (r.title) titleMap.set(r.session_id, r.title);
      }
    } catch {} finally {
      conn.cleanup();
      try { conn.db.close(); } catch {}
    }
  }

  const files = listFiles(sdir, (fp, name) => name.endsWith('.messages.json'), 2);
  const sessions = [];
  const touchedKeys = [];
  let skipped = 0;

  for (const fp of files) {
    const st = safeStat(fp);
    if (!st) continue;
    const sourceKey = `cline:${fp}`;
    touchedKeys.push({ sourceKey, filePath: fp, mtimeMs: Math.round(st.mtimeMs), sizeBytes: st.size });
    if (!shouldParseFile(sourceKey, Math.round(st.mtimeMs), st.size)) {
      skipped++;
      continue;
    }

    let d;
    try { d = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
    const sid = d.sessionId || path.basename(path.dirname(fp));
    let cwd = '';
    const metaFile = path.join(path.dirname(fp), `${sid}.json`);
    if (fs.existsSync(metaFile)) {
      try {
        const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        cwd = m.cwd || m.workspacePath || '';
      } catch {}
    }

    const msgs = [];
    let createdAt = 0;
    let updatedAt = normalizeTimestamp(d.updated_at, Math.round(st.mtimeMs));
    for (const m of d.messages || []) {
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      const ts = normalizeTimestamp(m.ts, 0);
      if (ts && (!createdAt || ts < createdAt)) createdAt = ts;
      if (ts && ts > updatedAt) updatedAt = ts;
      const text = flattenContent(m.content);
      if (text) msgs.push({ role: m.role, ts, text });
    }

    const s = finalizeSession({
      agent: 'cline',
      session_id: sid,
      title: titleMap.get(sid) || '',
      cwd,
      created_at: createdAt || Math.round(st.birthtimeMs || st.mtimeMs),
      updated_at: updatedAt,
      file_path: fp,
      messages: msgs,
    });
    if (s) sessions.push({ sourceKey, session: s });
  }
  return { sessions, touchedKeys, skipped };
}

// =========================================================================
// 6. Claude Code (~/.claude/projects/*/*.jsonl)
// =========================================================================
function collectClaude(shouldParseFile) {
  const root = path.join(HOME, '.claude', 'projects');
  if (!fs.existsSync(root)) return { sessions: [], touchedKeys: [], skipped: 0 };
  const files = listFiles(root, (fp, name) => name.endsWith('.jsonl') && !fp.includes(`${path.sep}subagents${path.sep}`), 2);

  const sessions = [];
  const touchedKeys = [];
  let skipped = 0;

  for (const fp of files) {
    const st = safeStat(fp);
    if (!st) continue;
    const sourceKey = `claude:${fp}`;
    touchedKeys.push({ sourceKey, filePath: fp, mtimeMs: Math.round(st.mtimeMs), sizeBytes: st.size });
    if (!shouldParseFile(sourceKey, Math.round(st.mtimeMs), st.size)) {
      skipped++;
      continue;
    }

    const sid = path.basename(fp, '.jsonl');
    const raw = fs.readFileSync(fp, 'utf8');
    const msgs = [];
    let cwd = '';
    let title = '';
    let createdAt = 0;
    let updatedAt = Math.round(st.mtimeMs);

    for (const line of raw.split('\n')) {
      if (!line.trim() || line[0] !== '{') continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!cwd && o.cwd) cwd = String(o.cwd);
      if (o.type === 'summary' && o.summary) {
        title = String(o.summary);
        continue;
      }
      if (o.type === 'user' || o.type === 'assistant') {
        const ts = normalizeTimestamp(o.timestamp, 0);
        if (ts && (!createdAt || ts < createdAt)) createdAt = ts;
        if (ts && ts > updatedAt) updatedAt = ts;
        const text = flattenContent(o.message ? o.message.content : o.content);
        if (text) msgs.push({ role: o.type, ts, text });
      }
    }

    const s = finalizeSession({
      agent: 'claude',
      session_id: sid,
      title,
      cwd: cwd || path.basename(path.dirname(fp)),
      created_at: createdAt || Math.round(st.birthtimeMs || st.mtimeMs),
      updated_at: updatedAt,
      file_path: fp,
      messages: msgs,
    });
    if (s) sessions.push({ sourceKey, session: s });
  }
  return { sessions, touchedKeys, skipped };
}

// =========================================================================
// 7. Grok CLI (~/.grok/sessions/*/*/chat_history.jsonl + session_search.sqlite)
// =========================================================================
function collectGrok(shouldParseFile) {
  const root = path.join(HOME, '.grok', 'sessions');
  if (!fs.existsSync(root)) return { sessions: [], touchedKeys: [], skipped: 0 };

  const titleMap = new Map();
  const sdb = path.join(root, 'session_search.sqlite');
  if (fs.existsSync(sdb)) {
    const conn = openSqliteReadOnly(sdb);
    try {
      for (const r of conn.db.prepare('SELECT session_id, title, cwd FROM session_docs').all()) {
        titleMap.set(r.session_id, { title: r.title || '', cwd: r.cwd || '' });
      }
    } catch {} finally {
      conn.cleanup();
      try { conn.db.close(); } catch {}
    }
  }

  const files = listFiles(root, (fp, name) => name === 'chat_history.jsonl', 3);
  const sessions = [];
  const touchedKeys = [];
  let skipped = 0;

  for (const fp of files) {
    const st = safeStat(fp);
    if (!st) continue;
    const sourceKey = `grok:${fp}`;
    touchedKeys.push({ sourceKey, filePath: fp, mtimeMs: Math.round(st.mtimeMs), sizeBytes: st.size });
    if (!shouldParseFile(sourceKey, Math.round(st.mtimeMs), st.size)) {
      skipped++;
      continue;
    }

    const sid = path.basename(path.dirname(fp));
    let cwd = '';
    try { cwd = decodeURIComponent(path.basename(path.dirname(path.dirname(fp)))); } catch {}
    const meta = titleMap.get(sid);
    if (meta && meta.cwd) cwd = meta.cwd;

    const raw = fs.readFileSync(fp, 'utf8');
    const msgs = [];
    for (const line of raw.split('\n')) {
      if (!line.trim() || line[0] !== '{') continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type === 'user' && !o.synthetic_reason) {
        const text = flattenContent(o.content);
        if (text) msgs.push({ role: 'user', ts: Math.round(st.mtimeMs), text });
      } else if (o.type === 'assistant') {
        const text = flattenContent(o.content);
        if (text) msgs.push({ role: 'assistant', ts: Math.round(st.mtimeMs), text });
      }
    }

    const s = finalizeSession({
      agent: 'grok',
      session_id: sid,
      title: meta ? meta.title : '',
      cwd,
      created_at: Math.round(st.birthtimeMs || st.mtimeMs),
      updated_at: Math.round(st.mtimeMs),
      file_path: fp,
      messages: msgs,
    });
    if (s) sessions.push({ sourceKey, session: s });
  }
  return { sessions, touchedKeys, skipped };
}

// =========================================================================
// 8. Cursor (%APPDATA%/Cursor/User/globalStorage/state.vscdb)
// =========================================================================
function collectCursor(shouldParseFile) {
  const dbPath = getCursorGlobalDbPath();
  const fp = dbFingerprint(dbPath);
  if (!fp) return { sessions: [], touchedKeys: [], skipped: 0 };

  const sourceKey = `cursor:${dbPath}`;
  const touchedKeys = [{ sourceKey, filePath: dbPath, mtimeMs: fp.mtimeMs, sizeBytes: fp.sizeBytes }];
  if (!shouldParseFile(sourceKey, fp.mtimeMs, fp.sizeBytes)) {
    return { sessions: [], touchedKeys, skipped: 1 };
  }

  const conn = openSqliteReadOnly(dbPath);
  const sessions = [];
  try {
    const composers = new Map();
    for (const row of conn.db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all()) {
      try {
        const cid = row.key.slice('composerData:'.length);
        const obj = JSON.parse(row.value);
        composers.set(cid, {
          name: obj.name || obj.title || '',
          createdAt: normalizeTimestamp(obj.createdAt, 0),
          updatedAt: normalizeTimestamp(obj.lastUpdatedAt || obj.updatedAt || obj.createdAt, 0),
        });
      } catch {}
    }

    const bubblesByComposer = new Map();
    for (const row of conn.db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'bubbleId:%'").all()) {
      try {
        const parts = row.key.split(':');
        if (parts.length < 3) continue;
        const cid = parts[1];
        const obj = JSON.parse(row.value);
        const role = obj.type === 1 ? 'user' : obj.type === 2 ? 'assistant' : null;
        if (!role) continue;
        const text = String(obj.text || '').trim();
        if (!text) continue;
        let arr = bubblesByComposer.get(cid);
        if (!arr) {
          arr = [];
          bubblesByComposer.set(cid, arr);
        }
        arr.push({
          role,
          ts: normalizeTimestamp(obj.createdAt || obj.timestamp, 0),
          text,
        });
      } catch {}
    }

    for (const [cid, msgs] of bubblesByComposer.entries()) {
      const meta = composers.get(cid) || {};
      const s = finalizeSession({
        agent: 'cursor',
        session_id: cid,
        title: meta.name || '',
        cwd: '',
        created_at: meta.createdAt || 0,
        updated_at: meta.updatedAt || meta.createdAt || fp.mtimeMs,
        file_path: dbPath,
        messages: msgs,
      });
      if (s) sessions.push({ sourceKey, session: s });
    }
  } finally {
    conn.cleanup();
    try { conn.db.close(); } catch {}
  }

  return { sessions, touchedKeys, skipped: 0 };
}

// =========================================================================
// 9. Gemini CLI (~/.gemini/tmp/*/chats/session-*.json)
// =========================================================================
function collectGeminiCli(shouldParseFile) {
  const root = path.join(HOME, '.gemini', 'tmp');
  if (!fs.existsSync(root)) return { sessions: [], touchedKeys: [], skipped: 0 };
  const files = listFiles(root, (fp, name) => fp.includes(`${path.sep}chats${path.sep}`) && name.endsWith('.json'), 3);

  const sessions = [];
  const touchedKeys = [];
  let skipped = 0;

  for (const fp of files) {
    const st = safeStat(fp);
    if (!st) continue;
    const sourceKey = `gemini_cli:${fp}`;
    touchedKeys.push({ sourceKey, filePath: fp, mtimeMs: Math.round(st.mtimeMs), sizeBytes: st.size });
    if (!shouldParseFile(sourceKey, Math.round(st.mtimeMs), st.size)) {
      skipped++;
      continue;
    }

    let d;
    try { d = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
    const sid = d.sessionId || path.basename(fp, '.json');
    const proj = path.basename(path.dirname(path.dirname(fp)));
    const msgs = [];
    for (const m of d.messages || []) {
      if (m.type !== 'user' && m.type !== 'gemini' && m.type !== 'model') continue;
      const role = m.type === 'user' ? 'user' : 'assistant';
      const text = flattenContent(m.content);
      if (text) msgs.push({ role, ts: normalizeTimestamp(m.timestamp, 0), text });
    }

    const s = finalizeSession({
      agent: 'gemini_cli',
      session_id: sid,
      title: '',
      cwd: proj,
      created_at: normalizeTimestamp(d.startTime, Math.round(st.birthtimeMs || st.mtimeMs)),
      updated_at: normalizeTimestamp(d.lastUpdated, Math.round(st.mtimeMs)),
      file_path: fp,
      messages: msgs,
    });
    if (s) sessions.push({ sourceKey, session: s });
  }
  return { sessions, touchedKeys, skipped };
}

export const ADAPTERS = [
  { id: 'antigravity', fn: collectAntigravity },
  { id: 'codex', fn: collectCodex },
  { id: 'workbuddy', fn: collectWorkBuddy },
  { id: 'dsh', fn: collectDsh },
  { id: 'cline', fn: collectCline },
  { id: 'claude', fn: collectClaude },
  { id: 'grok', fn: collectGrok },
  { id: 'cursor', fn: collectCursor },
  { id: 'gemini_cli', fn: collectGeminiCli },
];
