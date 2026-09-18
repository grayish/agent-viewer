// Session history readers for each tool's per-profile store.
//
//   Claude Code  <home>/history.jsonl   {display, pastedContents, timestamp(ms), project, sessionId}
//                <home>/projects/<cwd with [^A-Za-z0-9] → '-'>/<sessionId>.jsonl   (transcript)
//   Codex CLI    <home>/history.jsonl   {session_id, ts(s), text}
//                <home>/session_index.jsonl   {id, thread_name, updated_at}
//                <home>/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl   (first line: session_meta with cwd)
//
// Both readers return the same shape:
//   { tool, sessionId, projectPath, title, lastPrompt, firstAt, lastAt, prompts, resumable }
const fs = require('fs');
const path = require('path');

const TITLE_MAX = 120;

function norm(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function shorten(s, max = TITLE_MAX) {
  const t = norm(s);
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// ─── JSONL cache (keyed by mtime+size so unchanged files are not re-parsed) ──

const _rowCache = new Map();

function readJsonl(file) {
  let st;
  try { st = fs.statSync(file); } catch { return []; }
  const key = `${st.mtimeMs}:${st.size}`;
  const cached = _rowCache.get(file);
  if (cached && cached.key === key) return cached.rows;
  const rows = [];
  try {
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch {}
    }
  } catch {
    return [];
  }
  _rowCache.set(file, { key, rows });
  return rows;
}

// ─── Claude Code ─────────────────────────────────────────────────────────────

function encodeClaudeProject(p) {
  return String(p).replace(/[^A-Za-z0-9]/g, '-');
}

function claudeTranscriptPath(homeDir, projectPath, sessionId) {
  return path.join(homeDir, 'projects', encodeClaudeProject(projectPath), `${sessionId}.jsonl`);
}

function listClaudeSessions(homeDir) {
  const rows = readJsonl(path.join(homeDir, 'history.jsonl'));
  const byId = new Map();
  for (const r of rows) {
    if (!r || typeof r !== 'object' || !r.sessionId) continue;
    const ts = Number(r.timestamp) || 0;
    let s = byId.get(r.sessionId);
    if (!s) {
      s = {
        tool: 'claude',
        sessionId: r.sessionId,
        projectPath: r.project || '',
        title: shorten(r.display),
        lastPrompt: '',
        firstAt: ts,
        lastAt: ts,
        prompts: 0,
        resumable: false,
      };
      byId.set(r.sessionId, s);
    }
    s.prompts += 1;
    s.lastPrompt = shorten(r.display);
    if (ts && (!s.firstAt || ts < s.firstAt)) s.firstAt = ts;
    if (ts > s.lastAt) s.lastAt = ts;
    if (!s.projectPath && r.project) s.projectPath = r.project;
  }
  for (const s of byId.values()) {
    s.resumable = !!s.projectPath && fs.existsSync(claudeTranscriptPath(homeDir, s.projectPath, s.sessionId));
  }
  return [...byId.values()];
}

function resolveClaudeSessionId(homeDir, { projectPath, prompt, sinceTs }) {
  const rows = readJsonl(path.join(homeDir, 'history.jsonl'));
  const want = shorten(prompt, 200);
  const floor = (sinceTs || 0) - 5000;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (!r || !r.sessionId) continue;
    const ts = Number(r.timestamp) || 0;
    if (ts < floor) break;            // rows are appended chronologically
    if (r.project !== projectPath) continue;
    if (shorten(r.display, 200) === want) return r.sessionId;
  }
  return null;
}

// ─── Codex CLI ───────────────────────────────────────────────────────────────

const ROLLOUT_RE = /^rollout-.*\.jsonl$/;

// Codex injects <environment_context>, <user_instructions> and "# AGENTS.md
// instructions for …" blocks as user messages before the real prompt.
function isInjectedBlock(text) {
  return /^\s*</.test(text) || /^\s*#\s*AGENTS\.md instructions/i.test(text);
}
const META_READ_BYTES = 256 * 1024;

const _rolloutMetaCache = new Map(); // file -> { key, meta }

// First line is session_meta ({id, cwd, timestamp}); the first user message
// that is not an injected <environment_context>/<user_instructions> block is
// the session's opening prompt.
function readRolloutMeta(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const key = `${st.mtimeMs}:${st.size}`;
  const cached = _rolloutMetaCache.get(file);
  if (cached && cached.key === key) return cached.meta;

  const meta = { id: null, cwd: '', startedAt: 0, firstPrompt: '', mtime: st.mtimeMs };
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(META_READ_BYTES, st.size));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const lines = buf.toString('utf-8', 0, n).split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      const p = e && e.payload;
      if (e.type === 'session_meta' && p) {
        meta.id = p.id || p.session_id || null;
        meta.cwd = p.cwd || '';
        meta.startedAt = Date.parse(p.timestamp || e.timestamp || '') || 0;
        continue;
      }
      if (meta.firstPrompt) continue;
      if (e.type === 'response_item' && p && p.role === 'user' && Array.isArray(p.content)) {
        const text = p.content
          .filter(c => c && (c.type === 'input_text' || c.type === 'text') && typeof c.text === 'string')
          .map(c => c.text)
          .join('\n')
          .trim();
        if (text && !isInjectedBlock(text)) {
          meta.firstPrompt = shorten(text);
          if (meta.id) break;
        }
      }
    }
  } catch {
    // unreadable file: keep whatever we have
  }
  if (!meta.id) {
    const m = path.basename(file).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
    if (m) meta.id = m[1];
  }
  _rolloutMetaCache.set(file, { key, meta });
  return meta;
}

const _rolloutIndexCache = new Map(); // homeDir -> { stamp, byId }

// id -> rollout meta for every session file under <home>/sessions. The walk is
// cheap (YYYY/MM/DD directories); metas are cached per file.
function codexRolloutIndex(homeDir) {
  const root = path.join(homeDir, 'sessions');
  const files = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (depth < 4) walk(full, depth + 1);
      } else if (ROLLOUT_RE.test(ent.name)) {
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        files.push({ full, mtime: st.mtimeMs });
      }
    }
  };
  walk(root, 0);
  const stamp = `${files.length}:${files.reduce((m, f) => Math.max(m, f.mtime), 0)}`;
  const cached = _rolloutIndexCache.get(homeDir);
  if (cached && cached.stamp === stamp) return cached.byId;

  const byId = new Map();
  for (const f of files) {
    const meta = readRolloutMeta(f.full);
    if (!meta || !meta.id) continue;
    const prev = byId.get(meta.id);
    if (!prev || meta.mtime > prev.mtime) byId.set(meta.id, { ...meta, file: f.full });
  }
  _rolloutIndexCache.set(homeDir, { stamp, byId });
  return byId;
}

function codexThreadNames(homeDir) {
  const names = new Map();
  for (const r of readJsonl(path.join(homeDir, 'session_index.jsonl'))) {
    if (r && r.id && r.thread_name) names.set(r.id, shorten(r.thread_name));
  }
  return names;
}

function listCodexSessions(homeDir) {
  const rows = readJsonl(path.join(homeDir, 'history.jsonl'));
  const index = codexRolloutIndex(homeDir);
  const names = codexThreadNames(homeDir);
  const byId = new Map();

  for (const r of rows) {
    if (!r || typeof r !== 'object' || !r.session_id) continue;
    const ts = (Number(r.ts) || 0) * 1000;
    let s = byId.get(r.session_id);
    if (!s) {
      s = {
        tool: 'codex',
        sessionId: r.session_id,
        projectPath: '',
        title: shorten(r.text),
        lastPrompt: '',
        firstAt: ts,
        lastAt: ts,
        prompts: 0,
        resumable: false,
      };
      byId.set(r.session_id, s);
    }
    s.prompts += 1;
    s.lastPrompt = shorten(r.text);
    if (ts && (!s.firstAt || ts < s.firstAt)) s.firstAt = ts;
    if (ts > s.lastAt) s.lastAt = ts;
  }

  // Sessions that only exist as rollouts (desktop/VS Code/exec runs never
  // write history.jsonl) are listed too.
  for (const [id, meta] of index) {
    let s = byId.get(id);
    if (!s) {
      s = {
        tool: 'codex',
        sessionId: id,
        projectPath: '',
        title: '',
        lastPrompt: meta.firstPrompt,
        firstAt: meta.startedAt || meta.mtime,
        lastAt: meta.mtime,
        prompts: meta.firstPrompt ? 1 : 0,
        resumable: false,
      };
      byId.set(id, s);
    }
    s.projectPath = meta.cwd || s.projectPath;
    s.resumable = true;
    if (!s.firstAt || (meta.startedAt && meta.startedAt < s.firstAt)) s.firstAt = meta.startedAt || s.firstAt;
    if (meta.mtime > s.lastAt) s.lastAt = meta.mtime;
    if (!s.title) s.title = meta.firstPrompt;
  }

  for (const s of byId.values()) {
    const named = names.get(s.sessionId);
    // Codex names a thread from its first message, which for exec/desktop
    // runs is the injected AGENTS.md block — prefer the real prompt then.
    if (named && !isInjectedBlock(named)) s.title = named;
    if (!s.title || isInjectedBlock(s.title)) s.title = s.lastPrompt || named || '(untitled)';
  }
  return [...byId.values()];
}

function resolveCodexSessionId(homeDir, { projectPath, prompt, sinceTs }) {
  const rows = readJsonl(path.join(homeDir, 'history.jsonl'));
  const want = shorten(prompt, 200);
  const floor = (sinceTs || 0) - 5000;
  let index = null;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (!r || !r.session_id) continue;
    const ts = (Number(r.ts) || 0) * 1000;
    if (ts < floor) break;
    if (shorten(r.text, 200) !== want) continue;
    if (!index) index = codexRolloutIndex(homeDir);
    const meta = index.get(r.session_id);
    if (meta && meta.cwd && projectPath && meta.cwd !== projectPath) continue;
    return r.session_id;
  }
  return null;
}

// ─── Public API ──────────────────────────────────────────────────────────────

const READERS = {
  claude: { list: listClaudeSessions, resolve: resolveClaudeSessionId },
  codex: { list: listCodexSessions, resolve: resolveCodexSessionId },
};

function listSessions(tool, homeDir, { limit = 200 } = {}) {
  const reader = READERS[tool];
  if (!reader || !homeDir) return [];
  return reader.list(homeDir)
    .sort((a, b) => b.lastAt - a.lastAt)
    .slice(0, limit);
}

// Find the session id behind an agent the viewer spawned: the tool's own
// history log gets a row for the initial prompt shortly after it is sent.
function resolveSessionId(tool, homeDir, opts) {
  const reader = READERS[tool];
  if (!reader || !homeDir || !opts || !opts.prompt) return null;
  try {
    return reader.resolve(homeDir, opts);
  } catch {
    return null;
  }
}

module.exports = { listSessions, resolveSessionId, encodeClaudeProject, claudeTranscriptPath };
