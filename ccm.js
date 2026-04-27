const { execSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

let _ccmAvailable = null;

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

function getActiveProfile() {
  if (process.env.CCM_ACTIVE_PROFILE) {
    return process.env.CCM_ACTIVE_PROFILE;
  }
  const cfgDir = process.env.CLAUDE_CONFIG_DIR;
  if (cfgDir) {
    const m = path.basename(cfgDir).match(/^\.claude-(.+)$/);
    if (m) return m[1];
  }
  return null;
}

let _profileCache = null;
let _profileCacheTime = 0;
const PROFILE_CACHE_TTL = 30000;

function listProfiles() {
  if (!isCcmAvailable()) return [];
  const now = Date.now();
  if (_profileCache && (now - _profileCacheTime) < PROFILE_CACHE_TTL) {
    return _profileCache;
  }
  try {
    const out = execSync('ccm list 2>&1', {
      encoding: 'utf-8',
      timeout: 5000,
    });
    const profiles = [];
    for (const line of out.split('\n')) {
      // ccm list emits rows like:  "  ●  sunae            (sunae · 2분 전 · ✓ 인증됨)"
      const m = line.match(/^\s*●\s+(\S+)/);
      if (!m) continue;
      const name = m[1];
      const authenticated = /✓|\bauthenticated\b/i.test(line);
      const configDir = path.join(os.homedir(), `.claude-${name}`);
      if (fs.existsSync(configDir)) {
        profiles.push({ name, configDir, authenticated });
      }
    }
    _profileCache = profiles;
    _profileCacheTime = now;
    return profiles;
  } catch (e) {
    console.log(`[CCM] listProfiles failed: ${e.message}`);
    return _profileCache || [];
  }
}

const _pidProfileCache = new Map();

function detectProfileFromPid(pid) {
  if (!pid) return null;
  if (_pidProfileCache.has(pid)) return _pidProfileCache.get(pid);

  let result = null;
  try {
    // `ps eww` exposes the process environment for owned processes on macOS.
    const out = execSync(`ps eww -p ${pid} -o command= 2>/dev/null`, {
      encoding: 'utf-8',
      timeout: 3000,
    });
    const m = out.match(/CLAUDE_CONFIG_DIR=(\S+)/);
    if (m) {
      const cfgDir = m[1];
      const profiles = listProfiles();
      const found = profiles.find(p => p.configDir === cfgDir);
      if (found) {
        result = found.name;
      } else {
        const bm = path.basename(cfgDir).match(/^\.claude-(.+)$/);
        if (bm) result = bm[1];
      }
    }
  } catch {
    // Process may have died or env not readable; fail closed.
  }

  _pidProfileCache.set(pid, result);
  return result;
}

module.exports = { isCcmAvailable, getActiveProfile, listProfiles, detectProfileFromPid };
