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

module.exports = { isCcmAvailable, getActiveProfile };
