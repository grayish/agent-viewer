// Tool adapters: everything that differs between the agent CLIs the board can
// drive. server.js only talks to these objects — it never hardcodes `claude` or
// `codex` again. Each adapter carries:
//   - how to build the CLI command (spawn / resume / continue-last)
//   - how to recognise the CLI in a process tree
//   - which env vars a ccm profile sets for it
//   - the TUI text patterns used for readiness, running/idle and prompt typing
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const MODEL_RE = /^[A-Za-z0-9._:-]+$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]+$/;

function flagsFor(key, fallback) {
  const envName = `AGENT_VIEWER_${key.toUpperCase()}_FLAGS`;
  return process.env[envName] !== undefined ? process.env[envName] : fallback;
}

function cleanModel(model) {
  if (model === undefined || model === null || model === '') return null;
  if (typeof model !== 'string' || !MODEL_RE.test(model)) {
    throw new Error(`Invalid model name: ${String(model).slice(0, 40)}`);
  }
  return model;
}

function cleanSessionId(id) {
  if (id === undefined || id === null || id === '') return null;
  if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) {
    throw new Error(`Invalid session id: ${String(id).slice(0, 40)}`);
  }
  return id;
}

// Count option lines like "1. Foo" / "2) Bar", optionally prefixed by the
// Codex "›" cursor.
function countNumberedOptions(text) {
  return text.split('\n').filter(l => /^\s*(?:›\s*)?\d+[.)]\s/.test(l)).length;
}

function readTomlModel(homeDir) {
  try {
    const toml = fs.readFileSync(path.join(homeDir, 'config.toml'), 'utf-8');
    const m = toml.match(/^\s*model\s*=\s*"([^"]+)"/m);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// ─── Claude Code ─────────────────────────────────────────────────────────────

const claude = {
  id: 'claude',
  label: 'Claude',
  glyph: '✱',
  binary: 'claude',
  homeEnv: 'CLAUDE_CONFIG_DIR',
  profileEnv: 'CCM_ACTIVE_PROFILE',
  defaultHome: () => path.join(os.homedir(), '.claude'),

  // Match "claude" as a command or versioned binary (e.g. .local/share/claude/versions/2.1.76)
  matchesProcess: cmd => /(?:^|\/)claude(?:\s|$)/.test(cmd) || /claude\/versions\//.test(cmd),

  buildCommand({ model, resumeSessionId, continueLast } = {}) {
    const parts = ['claude'];
    const sid = cleanSessionId(resumeSessionId);
    if (sid) parts.push('--resume', sid);
    else if (continueLast) parts.push('--continue');
    const m = cleanModel(model);
    if (m) parts.push('--model', m);
    const flags = (sid || continueLast)
      ? flagsFor('claude_resume', '--dangerously-skip-permissions')
      : flagsFor('claude', '--chrome --dangerously-skip-permissions');
    if (flags) parts.push(flags);
    return parts.join(' ');
  },

  // Startup prompts that block the REPL before it accepts input. Only known
  // STARTUP prompts are listed — user-facing selection prompts during a task
  // must never be auto-dismissed. First match wins.
  startupPrompts: [
    { name: 'trust', keys: ['2', 'Enter'],
      test: t => /No, exit/i.test(t) && /Yes, I accept/i.test(t) },
    { name: 'settings-error', keys: ['2', 'Enter'],
      test: t => /Exit and fix manually/i.test(t) && /Continue without/i.test(t) },
    { name: 'bypass-permissions', keys: ['2', 'Enter'],
      test: t => /Bypass Permissions/i.test(t) && /Enter to confirm/i.test(t) && /Esc to cancel/i.test(t) },
    { name: 'info', keys: ['Enter'],
      test: t => /Enter to confirm/i.test(t) && !/space to select/i.test(t) && !/to navigate/i.test(t) },
  ],

  isReady(lines, recentText) {
    if (/esc to interrupt/i.test(recentText)) return true;
    const lastLine = lines[lines.length - 1].trim();
    if (/^>\s*$/.test(lastLine) || /^❯\s*$/.test(lastLine) || /^❯\s+\S/.test(lastLine)) return true;
    return /what.*would.*like/i.test(recentText) || /can i help/i.test(recentText);
  },

  runningPatterns: [/esc to interrupt/i],

  // Checked BEFORE runningPatterns: the status bar may still say "esc to
  // interrupt" while a selection/permission prompt is visible.
  interactivePatterns: [
    /enter to select/i,                    // Single-select TUI prompt
    /space to select/i,                    // Multi-select TUI prompt
    /to navigate.*esc to cancel/i,         // General TUI selection hint
    /Allow\s+(once|always)/i,              // Permission prompt options
    /yes.*no.*always allow/i,              // Permission choice UI
    /ctrl.g to edit/i,                     // Plan approval prompt
  ],

  // Persistent chrome (status bar, separators, empty prompt) and transient
  // post-response spinners ("✻ Brewed for 2s") — never the "last content line".
  uiNoise: [
    /bypass permissions/i,
    /shift.?tab to cycle/i,
    /ctrl.?t to hide/i,
    /^[─━═]+$/,
    /^❯\s*$/,
    /^[✻●◯○]\s+\w+\s+for\s+\d+/i,
    /for agents/i,
  ],

  idlePatterns: [
    /^>\s*$/,
    /^>\s+$/,
    /^\$\s*$/,
    /^❯\s*$/,
    /^❯\s+\S/,
    /has completed/i,
    /what.*would.*like/i,
    /anything.*else/i,
    /can i help/i,
    /waiting for input/i,
  ],

  waitingForInputPatterns: [
    /do you want to proceed/i,
    /shall I proceed/i,
    /should I proceed/i,
    /approve|deny|reject/i,
    /\(y\/n\)/i,
    /enter a value|enter to confirm/i,
    /select.*option/i,
    /choose.*from/i,
    /press enter to send/i,
  ],

  // Extra lines hidden from the card's "last activity" preview.
  activityNoise: [
    /bypass permissions/i,
    /shift.?tab to cycle/i,
    /ctrl.?t to hide/i,
    /press enter to send/i,
    /waiting for input/i,
    /^[>❯$]\s*$/,
  ],

  // 'select' | 'multiselect' | 'permission' | 'yesno' | 'plan' | null
  promptType(t) {
    if (/space to select/i.test(t) && /enter to confirm/i.test(t)) return 'multiselect';
    if (/allow\s+(once|always)/i.test(t) && /deny/i.test(t)) return 'permission';
    // Plan approval before generic select: plan prompts also show "enter to select"
    if (/ctrl.g to edit/i.test(t) ||
        (/manually approve/i.test(t) && /\d\.\s/.test(t)) ||
        (/execute.*plan/i.test(t) && /\d\.\s/.test(t))) return 'plan';
    if (/enter to select/i.test(t) && /to navigate/i.test(t)) return 'select';
    if (/\(y\/n\)/i.test(t) || (/yes.*no/i.test(t) && /do you want|shall i|should i/i.test(t))) return 'yesno';
    if (countNumberedOptions(t) >= 2) return 'select';
    return null;
  },

  modelSuggestions() {
    return ['opus', 'sonnet', 'haiku', 'max'];
  },
};

// ─── Codex CLI ───────────────────────────────────────────────────────────────

const codex = {
  id: 'codex',
  label: 'Codex',
  glyph: '⬢',
  binary: 'codex',
  homeEnv: 'CODEX_HOME',
  profileEnv: 'CCM_CODEX_ACTIVE_PROFILE',
  defaultHome: () => path.join(os.homedir(), '.codex'),

  matchesProcess: cmd => /(?:^|\/)codex(?:\s|$)/.test(cmd),

  buildCommand({ model, resumeSessionId, continueLast } = {}) {
    const parts = ['codex'];
    const sid = cleanSessionId(resumeSessionId);
    if (sid) parts.push('resume', sid);
    else if (continueLast) parts.push('resume', '--last');
    const m = cleanModel(model);
    if (m) parts.push('-m', m);
    const flags = flagsFor('codex', '--dangerously-bypass-approvals-and-sandbox');
    if (flags) parts.push(flags);
    return parts.join(' ');
  },

  // Codex asks whether to trust the directory on first use; option 1
  // ("Yes, continue") is preselected, so Enter accepts it.
  startupPrompts: [
    { name: 'trust-directory', keys: ['Enter'],
      test: t => /do you trust the contents/i.test(t) && /press enter to continue/i.test(t) },
  ],

  // The composer line "› Ask Codex to do anything" (or "› <typed text>") sits
  // above a footer line, so look at the last few lines. A "› 1. Yes, continue"
  // line is a menu cursor, not the composer.
  isReady(lines, recentText) {
    if (/esc to interrupt/i.test(recentText)) return true;
    return lines.slice(-6).some(l => {
      const t = l.trim();
      return /^›\s*$/.test(t) || /^›\s+(?!\d+[.)]\s)\S/.test(t);
    });
  },

  // "• Working (3s • esc to interrupt)" / "• Reconnecting... (7s • esc to interrupt)"
  runningPatterns: [/esc to interrupt/i],

  interactivePatterns: [
    /would you like to (run|make|grant|send)/i,   // command / edit / permission / terminal approvals
    /tell codex what to do differently/i,         // "No, and tell Codex what to do differently"
    /approve .*tool call/i,                       // app tool call approval
    /press enter to (continue|confirm)/i,         // numbered-option prompts
    /do you trust the contents/i,                 // directory trust prompt
  ],

  uiNoise: [
    /^›\s*(ask codex to do anything)?$/i,         // empty composer
    /^[\w.\-]+(?:\s+\w+)?\s+·\s+\S/,              // footer: "gpt-5 high · /path · 90% context left"
    /^[╭╰│├┤╮╯]/,                                 // banner boxes
    /^tip:/i,
    /^•\s+worked for/i,                           // post-turn summary
    /^⚠ model metadata/i,
  ],

  idlePatterns: [
    /^›\s*$/,
    /^›\s+ask codex/i,
    /\(y\/n\)/i,
  ],

  waitingForInputPatterns: [
    /would you like to/i,
    /press enter to/i,
    /\(y\/n\)/i,
  ],

  activityNoise: [
    /^›\s*(ask codex to do anything)?$/i,
    /^[\w.\-]+(?:\s+\w+)?\s+·\s+\S/,
    /^[╭╰│├┤╮╯]/,
    /^tip:/i,
  ],

  promptType(t) {
    if (/tell codex what to do differently/i.test(t) ||
        /would you like to (run|make|grant|send)/i.test(t) ||
        /approve .*tool call/i.test(t)) return 'permission';
    if (/\(y\/n\)/i.test(t)) return 'yesno';
    if (countNumberedOptions(t) >= 2 || /press enter to (continue|confirm)/i.test(t)) return 'select';
    return null;
  },

  modelSuggestions(homeDir) {
    const out = [];
    const configured = homeDir ? readTomlModel(homeDir) : null;
    if (configured) out.push(configured);
    for (const m of ['gpt-5-codex', 'gpt-5']) if (!out.includes(m)) out.push(m);
    return out;
  },
};

// ─── Registry ────────────────────────────────────────────────────────────────

const TOOLS = { claude, codex };
const DEFAULT_TOOL = 'claude';

function has(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(TOOLS, id);
}

// Registry entries written before tool support have no `tool` field → claude.
function get(id) {
  return has(id) ? TOOLS[id] : TOOLS[DEFAULT_TOOL];
}

function normalizeId(id) {
  return has(id) ? id : DEFAULT_TOOL;
}

const _installed = new Map();
function isInstalled(id) {
  const tool = get(id);
  if (_installed.has(tool.id)) return _installed.get(tool.id);
  let ok = false;
  try {
    execSync(`which ${tool.binary}`, { encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    ok = true;
  } catch {}
  _installed.set(tool.id, ok);
  return ok;
}

function list() {
  return Object.values(TOOLS).map(t => ({
    id: t.id, label: t.label, glyph: t.glyph, binary: t.binary, installed: isInstalled(t.id),
  }));
}

// Walk a process tree from `pid` and return the first descendant that is one
// of our tools: { tool: 'claude'|'codex', pid } or null.
function findAgentProcess(pid, tree) {
  const queue = [String(pid)];
  const visited = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    visited.add(current);
    const cmd = tree.commands[current] || '';
    for (const t of Object.values(TOOLS)) {
      if (t.matchesProcess(cmd)) return { tool: t.id, pid: parseInt(current, 10) };
    }
    queue.push(...(tree.children[current] || []));
  }
  return null;
}

module.exports = {
  DEFAULT_TOOL, has, get, normalizeId, isInstalled, list, findAgentProcess,
  cleanModel, cleanSessionId, countNumberedOptions,
};
