// SQLite FTS5 (trigram) incremental indexer and search engine for 9 local AI Agents.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ADAPTERS, AGENT_META } from './adapters.mjs';
import { redactSecrets } from './sanitize.mjs';

function escapeFtsPhrase(term) {
  return `"${term.replace(/"/g, '""')}"`;
}

function escapeLike(term) {
  return term.replace(/[\\%_]/g, '\\$&');
}

function buildHighlightedSnippet(text, terms, maxLen = 220) {
  const safe = redactSecrets(String(text || '')).replace(/\s+/g, ' ').trim();
  if (!safe) return '';
  if (!terms || terms.length === 0) {
    return safe.length > maxLen ? safe.slice(0, maxLen) + '…' : safe;
  }

  const lower = safe.toLowerCase();
  let firstIdx = -1;
  for (const t of terms) {
    const idx = lower.indexOf(t.toLowerCase());
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }

  let start = 0;
  let end = safe.length;
  if (safe.length > maxLen) {
    if (firstIdx !== -1) {
      start = Math.max(0, firstIdx - Math.floor(maxLen * 0.35));
      end = Math.min(safe.length, start + maxLen);
      if (end - start < maxLen) start = Math.max(0, end - maxLen);
    } else {
      end = maxLen;
    }
  }

  let slice = safe.slice(start, end);
  if (start > 0) slice = '…' + slice;
  if (end < safe.length) slice = slice + '…';

  // Wrap matched terms with safe markers <<H>>...<</H>>
  const escaped = terms
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (escaped.length > 0) {
    const re = new RegExp(`(${escaped.join('|')})`, 'gi');
    slice = slice.replace(re, '<<H>>$1<</H>>');
  }
  return slice;
}

export class ChatSearchIndex {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, 'agent-chat-index.db');
    this.db = new DatabaseSync(this.dbPath);
    this.lastSyncAt = 0;
    this.lastAdapterReport = [];
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS source_files (
        source_key TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        file_path TEXT NOT NULL,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_uid TEXT PRIMARY KEY,
        source_key TEXT NOT NULL,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        file_path TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        preview TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_uid TEXT NOT NULL,
        agent TEXT NOT NULL,
        role TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        text TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        title,
        text,
        tokenize='trigram'
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_agent_updated ON sessions(agent, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_source_key ON sessions(source_key);
      CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_uid, seq);
    `);
  }

  _deleteSourceKeyData(sourceKey) {
    this.db.prepare(`
      DELETE FROM messages_fts WHERE rowid IN (
        SELECT m.id FROM messages m
        JOIN sessions s ON s.session_uid = m.session_uid
        WHERE s.source_key = ?
      )
    `).run(sourceKey);

    this.db.prepare(`
      DELETE FROM messages WHERE session_uid IN (
        SELECT session_uid FROM sessions WHERE source_key = ?
      )
    `).run(sourceKey);

    this.db.prepare('DELETE FROM sessions WHERE source_key = ?').run(sourceKey);
  }

  _deleteSessionUid(sessionUid) {
    this.db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM messages WHERE session_uid = ?)').run(sessionUid);
    this.db.prepare('DELETE FROM messages WHERE session_uid = ?').run(sessionUid);
    this.db.prepare('DELETE FROM sessions WHERE session_uid = ?').run(sessionUid);
  }

  syncIndex({ force = false, agents = null } = {}) {
    const t0 = Date.now();
    const targetSet = Array.isArray(agents) && agents.length > 0 ? new Set(agents) : null;

    if (force && !targetSet) {
      this.db.exec('DELETE FROM messages_fts; DELETE FROM messages; DELETE FROM sessions; DELETE FROM source_files;');
    }

    const existingStmt = this.db.prepare('SELECT mtime_ms, size_bytes FROM source_files WHERE source_key = ?');
    const upsertFileStmt = this.db.prepare(`
      INSERT INTO source_files (source_key, agent, file_path, mtime_ms, size_bytes, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key) DO UPDATE SET
        file_path = excluded.file_path,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        indexed_at = excluded.indexed_at
    `);
    const insertSessionStmt = this.db.prepare(`
      INSERT OR REPLACE INTO sessions
        (session_uid, source_key, agent, session_id, title, cwd, created_at, updated_at, file_path, message_count, preview)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertMsgStmt = this.db.prepare(`
      INSERT INTO messages (session_uid, agent, role, seq, ts, text)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertFtsStmt = this.db.prepare(`
      INSERT INTO messages_fts (rowid, title, text)
      VALUES (?, ?, ?)
    `);

    const report = [];
    let totalUpdatedSessions = 0;
    let totalUpdatedMessages = 0;

    for (const adapter of ADAPTERS) {
      if (targetSet && !targetSet.has(adapter.id)) continue;
      const a0 = Date.now();
      try {
        const shouldParse = (sourceKey, mtimeMs, sizeBytes) => {
          if (force) return true;
          const prev = existingStmt.get(sourceKey);
          if (!prev) return true;
          return prev.mtime_ms !== mtimeMs || prev.size_bytes !== sizeBytes;
        };

        const { sessions, touchedKeys, skipped } = adapter.fn(shouldParse);

        // Group parsed sessions by sourceKey
        const bySourceKey = new Map();
        for (const item of sessions) {
          let arr = bySourceKey.get(item.sourceKey);
          if (!arr) {
            arr = [];
            bySourceKey.set(item.sourceKey, arr);
          }
          arr.push(item.session);
        }

        const touchedSet = new Set(touchedKeys.map((k) => k.sourceKey));
        const nowMs = Date.now();

        this.db.exec('BEGIN');
        try {
          // Prune deleted source files for this agent
          const prevRows = this.db.prepare('SELECT source_key FROM source_files WHERE agent = ?').all(adapter.id);
          for (const r of prevRows) {
            if (!touchedSet.has(r.source_key)) {
              this._deleteSourceKeyData(r.source_key);
              this.db.prepare('DELETE FROM source_files WHERE source_key = ?').run(r.source_key);
            }
          }

          // Update changed source keys
          for (const tk of touchedKeys) {
            const parsedList = bySourceKey.get(tk.sourceKey);
            if (!parsedList) {
              // Either skipped (unchanged) or empty file; if new empty file, still record fingerprint
              const prev = existingStmt.get(tk.sourceKey);
              if (!prev || force || prev.mtime_ms !== tk.mtimeMs || prev.size_bytes !== tk.sizeBytes) {
                this._deleteSourceKeyData(tk.sourceKey);
                upsertFileStmt.run(tk.sourceKey, adapter.id, tk.filePath, tk.mtimeMs, tk.sizeBytes, nowMs);
              }
              continue;
            }

            this._deleteSourceKeyData(tk.sourceKey);
            for (const s of parsedList) {
              // Ensure no stale duplicate UID from another path
              this._deleteSessionUid(s.session_uid);
              insertSessionStmt.run(
                s.session_uid,
                tk.sourceKey,
                s.agent,
                s.session_id,
                s.title,
                s.cwd,
                s.created_at,
                s.updated_at,
                s.file_path,
                s.message_count,
                s.preview
              );
              totalUpdatedSessions++;
              for (const m of s.messages) {
                const info = insertMsgStmt.run(s.session_uid, s.agent, m.role, m.seq, m.ts, m.text);
                insertFtsStmt.run(info.lastInsertRowid, s.title, m.text);
                totalUpdatedMessages++;
              }
            }
            upsertFileStmt.run(tk.sourceKey, adapter.id, tk.filePath, tk.mtimeMs, tk.sizeBytes, nowMs);
          }
          this.db.exec('COMMIT');
        } catch (txErr) {
          this.db.exec('ROLLBACK');
          throw txErr;
        }

        report.push({
          agent: adapter.id,
          label: AGENT_META[adapter.id].label,
          status: 'ok',
          files_seen: touchedKeys.length,
          files_skipped: skipped,
          sessions_updated: sessions.length,
          duration_ms: Date.now() - a0,
        });
      } catch (err) {
        report.push({
          agent: adapter.id,
          label: AGENT_META[adapter.id].label,
          status: 'error',
          error: String(err && err.message ? err.message : err),
          duration_ms: Date.now() - a0,
        });
      }
    }

    this.lastSyncAt = Date.now();
    this.lastAdapterReport = report;
    const stats = this.getStats();
    return {
      duration_ms: Date.now() - t0,
      sessions_updated: totalUpdatedSessions,
      messages_updated: totalUpdatedMessages,
      adapters: report,
      totals: stats.totals,
      by_agent: stats.by_agent,
    };
  }

  ensureFresh(maxAgeMs = 45000) {
    const cnt = this.db.prepare('SELECT COUNT(*) as c FROM sessions').get().c;
    if (cnt === 0 || Date.now() - this.lastSyncAt > maxAgeMs) {
      return this.syncIndex({ force: false });
    }
    return null;
  }

  getStats() {
    const byAgentRows = this.db
      .prepare('SELECT agent, COUNT(*) as sessions, COALESCE(SUM(message_count), 0) as messages, MAX(updated_at) as latest_at FROM sessions GROUP BY agent')
      .all();
    const map = new Map(byAgentRows.map((r) => [r.agent, r]));

    const by_agent = Object.values(AGENT_META).map((meta) => {
      const r = map.get(meta.id);
      const rep = this.lastAdapterReport.find((x) => x.agent === meta.id);
      return {
        agent: meta.id,
        label: meta.label,
        color: meta.color,
        sessions: r ? Number(r.sessions) : 0,
        messages: r ? Number(r.messages) : 0,
        latest_at: r ? Number(r.latest_at || 0) : 0,
        status: rep ? rep.status : 'ready',
        error: rep && rep.error ? rep.error : null,
      };
    });

    const totalSessions = by_agent.reduce((a, b) => a + b.sessions, 0);
    const totalMessages = by_agent.reduce((a, b) => a + b.messages, 0);
    const dbSize = fs.existsSync(this.dbPath) ? fs.statSync(this.dbPath).size : 0;

    return {
      db_path: this.dbPath,
      db_size_bytes: dbSize,
      last_sync_at: this.lastSyncAt,
      totals: { sessions: totalSessions, messages: totalMessages },
      by_agent,
    };
  }

  searchChats({
    query = '',
    agents = null,
    role = 'all',
    cwd = '',
    days = 0,
    limit = 25,
    autoSync = true,
  } = {}) {
    if (autoSync) {
      this.ensureFresh();
    }

    const t0 = Date.now();
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    const cleanQuery = String(query || '').trim();
    const agentList = Array.isArray(agents)
      ? agents.filter((a) => Boolean(AGENT_META[a]))
      : typeof agents === 'string' && AGENT_META[agents]
        ? [agents]
        : [];
    const cutoffMs = days && Number(days) > 0 ? Date.now() - Number(days) * 86400 * 1000 : 0;
    const cleanCwd = String(cwd || '').trim();

    // Browse mode when query is empty
    if (!cleanQuery) {
      const where = [];
      const params = [];
      if (agentList.length > 0) {
        where.push(`agent IN (${agentList.map(() => '?').join(',')})`);
        params.push(...agentList);
      }
      if (cutoffMs > 0) {
        where.push('updated_at >= ?');
        params.push(cutoffMs);
      }
      if (cleanCwd) {
        where.push("lower(cwd) LIKE ? ESCAPE '\\'");
        params.push(`%${escapeLike(cleanCwd.toLowerCase())}%`);
      }
      const whereSql = where.length > 0 ? 'WHERE ' + where.join(' AND ') : '';
      const totalMatched = this.db.prepare(`SELECT COUNT(*) as c FROM sessions ${whereSql}`).get(...params).c;
      const rows = this.db
        .prepare(
          `SELECT session_uid, agent, session_id, title, cwd, created_at, updated_at, file_path, message_count, preview
           FROM sessions ${whereSql}
           ORDER BY updated_at DESC
           LIMIT ?`
        )
        .all(...params, safeLimit);

      return {
        query: '',
        mode: 'browse',
        duration_ms: Date.now() - t0,
        total_sessions: Number(totalMatched),
        results: rows.map((r) => ({
          session_uid: r.session_uid,
          agent: r.agent,
          agent_label: AGENT_META[r.agent]?.label || r.agent,
          agent_color: AGENT_META[r.agent]?.color || '#64748B',
          session_id: r.session_id,
          title: r.title,
          cwd: r.cwd,
          created_at: Number(r.created_at),
          updated_at: Number(r.updated_at),
          file_path: r.file_path,
          message_count: Number(r.message_count),
          hit_count: 0,
          matches: r.preview ? [{ seq: 0, role: 'user', ts: Number(r.updated_at), snippet: r.preview }] : [],
        })),
      };
    }

    // Parse query into whitespace-separated AND terms
    const terms = Array.from(new Set(cleanQuery.split(/\s+/).filter(Boolean))).slice(0, 6);
    const ftsTerms = terms.filter((t) => t.length >= 3);
    const likeTerms = terms.filter((t) => t.length < 3);

    const where = [];
    const params = [];
    let fromClause = 'FROM messages m JOIN sessions s ON s.session_uid = m.session_uid';

    if (ftsTerms.length > 0) {
      fromClause =
        'FROM messages_fts f JOIN messages m ON m.id = f.rowid JOIN sessions s ON s.session_uid = m.session_uid';
      where.push('messages_fts MATCH ?');
      params.push(ftsTerms.map(escapeFtsPhrase).join(' '));
    }

    for (const lt of likeTerms) {
      where.push("(lower(m.text) LIKE ? ESCAPE '\\' OR lower(s.title) LIKE ? ESCAPE '\\')");
      const pat = `%${escapeLike(lt.toLowerCase())}%`;
      params.push(pat, pat);
    }

    if (agentList.length > 0) {
      where.push(`s.agent IN (${agentList.map(() => '?').join(',')})`);
      params.push(...agentList);
    }
    if (role === 'user' || role === 'assistant') {
      where.push('m.role = ?');
      params.push(role);
    }
    if (cutoffMs > 0) {
      where.push('s.updated_at >= ?');
      params.push(cutoffMs);
    }
    if (cleanCwd) {
      where.push("lower(s.cwd) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeLike(cleanCwd.toLowerCase())}%`);
    }

    const whereSql = where.length > 0 ? 'WHERE ' + where.join(' AND ') : '';

    // Fetch up to 800 matching messages ordered by session recency, then aggregate by session
    const rawRows = this.db
      .prepare(
        `SELECT
           m.id as msg_id, m.session_uid, m.role, m.seq, m.ts, m.text,
           s.agent, s.session_id, s.title, s.cwd, s.created_at, s.updated_at, s.file_path, s.message_count
         ${fromClause}
         ${whereSql}
         ORDER BY s.updated_at DESC, m.seq ASC
         LIMIT 1200`
      )
      .all(...params);

    const bySession = new Map();
    for (const r of rawRows) {
      let entry = bySession.get(r.session_uid);
      if (!entry) {
        entry = {
          session_uid: r.session_uid,
          agent: r.agent,
          agent_label: AGENT_META[r.agent]?.label || r.agent,
          agent_color: AGENT_META[r.agent]?.color || '#64748B',
          session_id: r.session_id,
          title: r.title,
          cwd: r.cwd,
          created_at: Number(r.created_at),
          updated_at: Number(r.updated_at),
          file_path: r.file_path,
          message_count: Number(r.message_count),
          hit_count: 0,
          title_hit: terms.every((t) => r.title.toLowerCase().includes(t.toLowerCase())),
          matches: [],
        };
        bySession.set(r.session_uid, entry);
      }
      entry.hit_count++;
      if (entry.matches.length < 3) {
        entry.matches.push({
          seq: Number(r.seq),
          role: r.role,
          ts: Number(r.ts),
          snippet: buildHighlightedSnippet(r.text, terms, 220),
        });
      }
    }

    // Rank: title hit boost + user hit boost + hit_count + recency
    const ranked = Array.from(bySession.values()).sort((a, b) => {
      if (a.title_hit !== b.title_hit) return a.title_hit ? -1 : 1;
      const aHasUser = a.matches.some((m) => m.role === 'user');
      const bHasUser = b.matches.some((m) => m.role === 'user');
      if (aHasUser !== bHasUser) return aHasUser ? -1 : 1;
      if (b.updated_at !== a.updated_at) return b.updated_at - a.updated_at;
      return b.hit_count - a.hit_count;
    });

    return {
      query: cleanQuery,
      terms,
      mode: ftsTerms.length > 0 ? 'fts5_trigram' : 'like_short_term',
      duration_ms: Date.now() - t0,
      total_sessions: ranked.length,
      results: ranked.slice(0, safeLimit),
    };
  }

  getSessionMessages({ session_uid, offset = 0, limit = 40, around_seq = null, query = '' } = {}) {
    const sess = this.db
      .prepare(
        'SELECT session_uid, agent, session_id, title, cwd, created_at, updated_at, file_path, message_count FROM sessions WHERE session_uid = ?'
      )
      .get(session_uid);
    if (!sess) return null;

    const safeLimit = Math.max(1, Math.min(120, Number(limit) || 40));
    let safeOffset = Math.max(0, Number(offset) || 0);
    if (around_seq !== null && around_seq !== undefined && Number.isFinite(Number(around_seq))) {
      safeOffset = Math.max(0, Number(around_seq) - Math.floor(safeLimit / 3));
    }

    const rows = this.db
      .prepare(
        'SELECT seq, role, ts, text FROM messages WHERE session_uid = ? ORDER BY seq ASC LIMIT ? OFFSET ?'
      )
      .all(session_uid, safeLimit, safeOffset);

    const terms = String(query || '').trim().split(/\s+/).filter(Boolean);
    const messages = rows.map((r) => {
      const safeText = redactSecrets(r.text);
      const isHit =
        terms.length > 0 && terms.every((t) => safeText.toLowerCase().includes(t.toLowerCase()));
      return {
        seq: Number(r.seq),
        role: r.role,
        ts: Number(r.ts),
        is_hit: isHit,
        text: safeText.length > 6000 ? safeText.slice(0, 6000) + '\n…[单条消息已截断]' : safeText,
      };
    });

    return {
      session: {
        session_uid: sess.session_uid,
        agent: sess.agent,
        agent_label: AGENT_META[sess.agent]?.label || sess.agent,
        agent_color: AGENT_META[sess.agent]?.color || '#64748B',
        session_id: sess.session_id,
        title: sess.title,
        cwd: sess.cwd,
        created_at: Number(sess.created_at),
        updated_at: Number(sess.updated_at),
        file_path: sess.file_path,
        message_count: Number(sess.message_count),
      },
      offset: safeOffset,
      limit: safeLimit,
      total: Number(sess.message_count),
      messages,
    };
  }
}
