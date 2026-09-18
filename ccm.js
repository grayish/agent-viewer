// ccm (https://github.com/grayish/ccmulti) integration. ccm >= 0.4 manages
// both Claude Code and Codex profiles and prints them with `ccm list --json`:
//   { Tool, Name, Dir, Email, Authenticated, LastUsedAt, ... }
// Activating a profile is an env change only:
//   claude → CLAUDE_CONFIG_DIR + CCM_ACTIVE_PROFILE
//   codex  → CODEX_HOME        + CCM_CODEX_ACTIVE_PROFILE
// The env var names come from the tool adapters so nothing here is tool-specific.
const { execSync } = require('child_process');
const fs = require('fs');
const tools = require('./tools');

let _ccmAvailable = null;
let _jsonUnsupported = false;

function isCcmAvailable() {
  if (_ccmAvailable !== null) return _ccmAvailable;
  try {
    execSync('which ccm', {
      encoding: 'utf-8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    _ccmAvailable = true;
  } catch {
    _ccmAvailable = false;
  }
  return _ccmAvailable;
}

let _profileCache = null;
let _profileCacheTime = 0;
const PROFILE_CACHE_TTL = 30000;

// [{ name, tool, configDir, authenticated, email, lastUsedAt }]
function listProfiles() {
  if (!isCcmAvailable() || _jsonUnsupported) return _profileCache || [];
  const now = Date.now();
  if (_profileCache && (now - _profileCacheTime) < PROFILE_CACHE_TTL) {
    return _profileCache;
  }
  let out;
  try {
    out = execSync('ccm list --json 2>/dev/null', { encoding: 'utf-8', timeout: 5000 });
  } catch (e) {
    console.log(`[CCM] ccm list failed: ${e.message.split('\n')[0]}`);
    return _profileCache || [];
  }
  let rows;
  try {
    rows = JSON.parse(out);
  } catch {
    if (!_jsonUnsupported) {
      console.log('[CCM] `ccm list --json` did not return JSON — ccm >= 0.4 is required; profile features disabled');
    }
    _jsonUnsupported = true;
    return [];
  }
  const profiles = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const tool = String(r.Tool || tools.DEFAULT_TOOL).toLowerCase();
    if (!tools.has(tool)) continue;
    const name = r.Name;
    const configDir = r.Dir;
    if (!name || !configDir || !fs.existsSync(configDir)) continue;
    profiles.push({
      name,
      tool,
      configDir,
      authenticated: !!r.Authenticated,
      email: r.Email || '',
      lastUsedAt: r.LastUsedAt || null,
    });
  }
  _profileCache = profiles;
  _profileCacheTime = now;
  return profiles;
}

// "/Users/me/.ccmulti/codex/profiles/work" → "work" (also the legacy
// ~/.claude-<name> layout from ccm 0.1).
function profileNameFromDir(dir, toolId) {
  if (!dir) return null;
  const clean = String(dir).replace(/\/+$/, '');
  const m = clean.match(/\.ccmulti\/([^/]+)\/profiles\/([^/]+)$/);
  if (m && (!toolId || m[1] === toolId)) return m[2];
  if (!toolId || toolId === 'claude') {
    const legacy = clean.match(/\/\.claude-([^/]+)$/);
    if (legacy) return legacy[1];
  }
  return null;
}

// Profile pinned in the server's own shell for this tool, if any.
function getActiveProfile(toolId = tools.DEFAULT_TOOL) {
  const tool = tools.get(toolId);
  if (process.env[tool.profileEnv]) return process.env[tool.profileEnv];
  return profileNameFromDir(process.env[tool.homeEnv], tool.id);
}

function findProfile(name, toolId) {
  if (!name) return null;
  return listProfiles().find(p => p.name === name && (!toolId || p.tool === toolId)) || null;
}

// { CODEX_HOME: '/…/profiles/work', CCM_CODEX_ACTIVE_PROFILE: 'work' } or {}
function envForProfile(name, toolId) {
  const p = findProfile(name, toolId);
  if (!p) return {};
  const tool = tools.get(p.tool);
  return { [tool.homeEnv]: p.configDir, [tool.profileEnv]: p.name };
}

function shellQuote(v) {
  return `'${String(v).replace(/'/g, "'\\''")}'`;
}

// "-e CODEX_HOME='…' -e CCM_CODEX_ACTIVE_PROFILE='work'" for tmux new-session
function envFlagsForProfile(name, toolId) {
  return Object.entries(envForProfile(name, toolId))
    .map(([k, v]) => `-e ${k}=${shellQuote(v)}`)
    .join(' ');
}

// Config/home directory a tool would use: the named profile's dir, else the
// server's own env override, else the tool's default (~/.claude, ~/.codex).
function homeDirFor(toolId, profileName) {
  const tool = tools.get(toolId);
  const p = findProfile(profileName, tool.id);
  if (p) return p.configDir;
  return process.env[tool.homeEnv] || tool.defaultHome();
}

const _pidProfileCache = new Map();

// Read the env of a live process (`ps eww` shows it for owned processes on
// macOS) and map the tool's home env var back to a profile name. Only the
// variable that belongs to `toolId` is consulted — a shell often carries both
// CLAUDE_CONFIG_DIR and CODEX_HOME.
function detectProfileFromPid(pid, toolId = tools.DEFAULT_TOOL) {
  if (!pid) return null;
  const tool = tools.get(toolId);
  const key = `${pid}:${tool.id}`;
  if (_pidProfileCache.has(key)) return _pidProfileCache.get(key);

  let result = null;
  try {
    const out = execSync(`ps eww -p ${pid} -o command= 2>/dev/null`, {
      encoding: 'utf-8',
      timeout: 3000,
    });
    const m = out.match(new RegExp(`(?:^|\\s)${tool.homeEnv}=(\\S+)`));
    if (m) {
      const dir = m[1].replace(/\/+$/, '');
      const found = listProfiles().find(p => p.tool === tool.id && p.configDir.replace(/\/+$/, '') === dir);
      result = found ? found.name : profileNameFromDir(dir, tool.id);
    }
  } catch {
    // Process may have died or env not readable; fail closed.
  }

  _pidProfileCache.set(key, result);
  return result;
}

module.exports = {
  isCcmAvailable,
  listProfiles,
  getActiveProfile,
  findProfile,
  envForProfile,
  envFlagsForProfile,
  homeDirFor,
  detectProfileFromPid,
  profileNameFromDir,
};
