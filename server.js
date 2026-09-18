const express = require('express');
const { execSync, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const https = require('https');
const ccm = require('./ccm');
const tools = require('./tools');
const history = require('./history');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const HOST = process.env.HOST || '0.0.0.0';
const PORT = process.env.PORT || 4200;
const REGISTRY_FILE = path.join(__dirname, '.agent-registry.json');
const POLL_INTERVAL = 3000;
const SPAWN_PREFIX = 'agent-';

// ─── Agent Registry ──────────────────────────────────────────────────────────

let registry = {};
const nonAgentCache = new Map(); // sessionName -> timestamp (skip re-checking sessions without a claude/codex process)

// Detect our own tmux session so we can exclude it from discovery
let ownTmuxSession = null;
try {
  ownTmuxSession = execSync("tmux display-message -p '#{session_name}' 2>/dev/null", {
    encoding: 'utf-8', timeout: 3000
  }).trim() || null;
} catch {}
if (ownTmuxSession) console.log(`[INIT] Running in tmux session "${ownTmuxSession}", excluding from discovery`);

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_FILE)) {
      registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf-8'));
      // Entries written before tool support are Claude agents
      for (const reg of Object.values(registry)) {
        if (!reg.tool) reg.tool = tools.DEFAULT_TOOL;
      }
    }
  } catch (e) {
    console.error('Failed to load registry:', e.message);
    registry = {};
  }
}

function saveRegistry() {
  try {
    fs.writeFileSync(REGISTRY_FILE, JSON.stringify(registry, null, 2));
  } catch (e) {
    console.error('Failed to save registry:', e.message);
  }
}

// ─── Label Generation (LLM-powered) ─────────────────────────────────────────

console.log('[LABEL] Using claude CLI for smart label generation');

function fallbackLabel(text) {
  if (!text) return 'task-' + Date.now().toString(36);
  const stop = new Set(['the','a','an','in','on','at','to','for','of','with','and','or','but','is','are','was','were','be','been','have','has','had','do','does','did','will','would','could','should','can','that','this','it','its','i','me','my','we','our','you','your','they','them','their','he','him','his','she','her','from','by','as','all','so','if','then','than','too','very','just','about','up','out','into','over','please','make']);
  const words = text.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w && !stop.has(w));
  return words.slice(0, 4).join('-') || 'task-' + Date.now().toString(36);
}

function callClaude(systemPrompt, userText) {
  return new Promise((resolve, reject) => {
    // Write prompt to temp file to avoid shell escaping issues
    const tmpFile = `/tmp/agent-viewer-label-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`;
    const prompt = `${systemPrompt}\n\n${userText}`;
    try {
      fs.writeFileSync(tmpFile, prompt, 'utf-8');
    } catch (e) {
      return reject(e);
    }
    exec(
      `claude --print --model haiku < '${tmpFile}' 2>/dev/null; rm -f '${tmpFile}'`,
      { encoding: 'utf-8', timeout: 15000 },
      (err, stdout) => {
        // Clean up temp file even on error
        try { fs.unlinkSync(tmpFile); } catch {}
        if (err) {
          console.log(`[LABEL-CLI] Failed: ${err.message.substring(0, 100)}`);
          return reject(err);
        }
        const result = stdout.trim();
        console.log(`[LABEL-CLI] Response: "${result}"`);
        resolve(result);
      }
    );
  });
}

async function generateSmartLabel(text) {
  try {
    const raw = await callClaude(
      'Generate a short label (2-4 lowercase words, hyphenated, no quotes) summarizing this coding task. Reply with ONLY the label.',
      text.substring(0, 300)
    );
    // Sanitize: lowercase, hyphenated, no special chars
    const label = raw.toLowerCase().replace(/[^a-z0-9-\s]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    if (label && label.length > 2 && label.length < 60) return label;
  } catch (e) {
    console.log(`[LABEL] LLM fallback: ${e.message}`);
  }
  return fallbackLabel(text);
}

// Update a discovered agent's label from pane output (async, non-blocking)
async function refreshDiscoveredLabel(sessionName) {
  const reg = registry[sessionName];
  if (!reg || !reg.discovered || reg.labelRefreshed) return;

  const rawOutput = capturePaneOutput(sessionName, 30);
  const output = stripAnsi(rawOutput).trim();
  console.log(`[LABEL] Refreshing label for ${sessionName}, output length: ${output.length}`);
  if (!output || output.length < 20) {
    console.log(`[LABEL] Not enough output yet for ${sessionName}`);
    return;
  }

  reg.labelRefreshed = true;
  try {
    // Write prompt to temp file to avoid shell escaping issues
    const tmpFile = `/tmp/agent-viewer-label-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`;
    const prompt = `This is terminal output from a ${tools.get(reg.tool).label} AI coding agent working on a coding task. Generate a short label (2-4 lowercase words, hyphenated, no quotes) summarizing what this agent is doing. Reply with ONLY the label.\n\n${output.substring(0, 500)}`;
    fs.writeFileSync(tmpFile, prompt, 'utf-8');
    
    const label = await new Promise((resolve, reject) => {
      exec(
        `claude --print --model haiku < '${tmpFile}' 2>/dev/null; rm -f '${tmpFile}'`,
        { encoding: 'utf-8', timeout: 15000 },
        (err, stdout) => {
          try { fs.unlinkSync(tmpFile); } catch {}
          if (err) {
            console.log(`[LABEL-CLI] Failed: ${err.message.substring(0, 100)}`);
            return reject(err);
          }
          resolve(stdout.trim());
        }
      );
    });
    console.log(`[LABEL] Haiku returned for ${sessionName}: "${label}"`);
    const clean = label.toLowerCase().replace(/[^a-z0-9-\s]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
    if (clean && clean.length > 2 && clean.length < 60) {
      reg.label = clean;
      saveRegistry();
      console.log(`[LABEL] Discovered agent ${sessionName} labeled: ${clean}`);
    } else {
      console.log(`[LABEL] Rejected cleaned label: "${clean}"`);
    }
  } catch (e) {
    console.log(`[LABEL] Failed for ${sessionName}: ${e.message}`);
    reg.labelRefreshed = false; // Allow retry
  }
}

// ─── ANSI Stripping ──────────────────────────────────────────────────────────

function stripAnsi(str) {
  // Robust ANSI stripping — handles CSI, OSC, DCS, APC, and other escape sequences
  // without eating printable characters
  return str
    .replace(/\x1B\][^\x07]*\x07/g, '')   // OSC sequences: ESC ] ... BEL
    .replace(/\x1B\[[0-9;?]*[a-zA-Z]/g, '') // CSI sequences: ESC [ params final
    .replace(/\x1B\][^\x1B]*/g, '')        // OSC without BEL
    .replace(/\x1B[P^_][^\x1B\x1B]*[\x1B\\]/g, '') // DCS/PTR/APM sequences
    .replace(/\x1B[A-Za-z]/g, '')          // Simple escape sequences
    .replace(/\x1B\([A-Za-z0-9]/g, '')    // Character set sequences
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''); // Control characters
}

// ─── Process Tree (for agent detection) ──────────────────────────────────────

function buildProcessTree() {
  try {
    const psOutput = execSync('ps -ax -o pid= -o ppid= -o command=', {
      encoding: 'utf-8', timeout: 5000
    });
    const children = {};
    const commands = {};

    for (const line of psOutput.trim().split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (match) {
        const [, pid, ppid, cmd] = match;
        commands[pid] = cmd.trim();
        if (!children[ppid]) children[ppid] = [];
        children[ppid].push(pid);
      }
    }
    return { children, commands };
  } catch {
    return { children: {}, commands: {} };
  }
}

// ─── Tmux Integration ────────────────────────────────────────────────────────

function listTmuxSessions() {
  try {
    const output = execSync(
      "tmux list-sessions -F '#{session_name}|#{session_activity}|#{session_created}' 2>/dev/null",
      { encoding: 'utf-8', timeout: 5000 }
    );
    return output.trim().split('\n').filter(Boolean).map(line => {
      const [name, activity, created] = line.split('|');
      return { name, activity: parseInt(activity) * 1000, created: parseInt(created) * 1000 };
    });
  } catch {
    return [];
  }
}

function capturePaneOutput(sessionName, lines = 200) {
  try {
    const output = execSync(
      `tmux capture-pane -e -t ${sessionName} -p -S -${lines} 2>/dev/null`,
      { encoding: 'utf-8', timeout: 5000 }
    );
    return output;
  } catch {
    return '';
  }
}

function getSessionPid(sessionName) {
  try {
    const output = execSync(
      `tmux list-panes -t ${sessionName} -F '#{pane_pid}' 2>/dev/null`,
      { encoding: 'utf-8', timeout: 5000 }
    );
    return parseInt(output.trim());
  } catch {
    return null;
  }
}

function getPaneCurrentPath(sessionName) {
  try {
    return execSync(
      `tmux display-message -t ${sessionName} -p '#{pane_current_path}' 2>/dev/null`,
      { encoding: 'utf-8', timeout: 3000 }
    ).trim();
  } catch {
    return '';
  }
}

function isProcessAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Poll the tmux pane until the agent CLI is ready for input (past its startup
 * prompts, showing its input prompt). Returns true if ready, false on timeout.
 */
async function waitForReady(sessionName, toolId, timeoutMs = 90000) {
  const tool = tools.get(toolId);
  const pollInterval = 500;
  const maxAttempts = Math.ceil(timeoutMs / pollInterval);

  for (let i = 0; i < maxAttempts; i++) {
    await new Promise(r => setTimeout(r, pollInterval));

    const rawOutput = capturePaneOutput(sessionName, 30);
    const output = stripAnsi(rawOutput);
    const lines = output.split('\n').filter(l => l.trim() !== '');
    if (lines.length === 0) continue;

    const recentText = lines.slice(-8).map(l => l.trim()).join('\n');

    // Dismiss known STARTUP prompts only (trust dialogs, bypass-permission
    // confirmations, info notices). User-facing selection prompts that happen
    // during a task are never auto-dismissed — each adapter's list is explicit.
    const startup = tool.startupPrompts.find(p => p.test(recentText));
    if (startup) {
      console.log(`[SPAWN] ${tool.label} startup prompt "${startup.name}" for ${sessionName}, sending ${startup.keys.join(' ')}...`);
      try {
        for (const key of startup.keys) {
          execSync(`tmux send-keys -t ${sessionName} ${key}`, { encoding: 'utf-8', timeout: 3000 });
          await new Promise(r => setTimeout(r, 300));
        }
      } catch (e) {
        console.log(`[SPAWN] Failed to dismiss prompt for ${sessionName}: ${e.message}`);
      }
      continue;
    }

    if (tool.isReady(lines, recentText)) return true;
  }

  console.log(`[SPAWN] waitForReady(${tool.id}) timed out for ${sessionName} after ${timeoutMs}ms`);
  return false;
}

// "-e CLAUDE_CONFIG_DIR='…' -e CCM_ACTIVE_PROFILE='…'" (or the CODEX_HOME pair)
// for tmux new-session; '' when no profile applies.
function buildEnvFlags(toolId, profileName) {
  if (!profileName) return '';
  return ccm.envFlagsForProfile(profileName, toolId);
}

// Errors caused by bad input get a 400 instead of a 500
function errStatus(e) {
  return /^(Invalid|Unknown tool|Profile |projectPath|sessionId)/.test(e.message || '') ? 400 : 500;
}

/**
 * Spawn a new agent in its own tmux session.
 *   opts.projectPath      working directory
 *   opts.prompt           initial prompt ('' to just open the CLI)
 *   opts.tool             'claude' | 'codex' (default claude)
 *   opts.profile          ccm profile name (default: the tool's active profile in the server env)
 *   opts.model            model override, validated by the tool adapter
 *   opts.resumeSessionId  resume this tool session instead of starting fresh
 *   opts.label            label seed when there is no prompt (e.g. a resumed session's title)
 */
async function spawnAgent(opts) {
  let { projectPath } = opts;
  const prompt = opts.prompt || '';
  const toolId = tools.normalizeId(opts.tool);
  const tool = tools.get(toolId);
  const model = opts.model || null;
  const resumeSessionId = opts.resumeSessionId || null;

  if (!tools.isInstalled(toolId)) {
    throw new Error(`Unknown tool binary: ${tool.binary} is not on PATH`);
  }
  if (opts.profile && !ccm.findProfile(opts.profile, toolId)) {
    throw new Error(`Profile ${opts.profile} is not a ${tool.label} profile`);
  }

  // Expand ~ to home directory
  if (projectPath.startsWith('~')) {
    projectPath = path.join(os.homedir(), projectPath.slice(1));
  }
  // Resolve to absolute path
  projectPath = path.resolve(projectPath);

  // Use fallback label immediately for fast spawn, then upgrade via LLM async
  const labelSource = prompt || opts.label || '';
  const quickLabel = fallbackLabel(labelSource);
  const safeName = SPAWN_PREFIX + quickLabel.replace(/[^a-zA-Z0-9_-]/g, '-');

  // Deduplicate if name exists
  let finalName = safeName;
  const allSessions = listTmuxSessions();
  if (allSessions.find(s => s.name === finalName) || registry[finalName]) {
    finalName = safeName + '-' + Date.now().toString(36).slice(-4);
  }

  // Verify project path exists
  if (!fs.existsSync(projectPath)) {
    throw new Error(`projectPath does not exist: ${projectPath}`);
  }

  // The adapter builds the CLI command (and validates model / session id);
  // the profile becomes tmux -e env flags so the CLI picks up its own config dir.
  const agentCmd = tool.buildCommand({ model, resumeSessionId });
  const effectiveProfile = opts.profile || ccm.getActiveProfile(toolId);
  const envFlags = buildEnvFlags(toolId, effectiveProfile);
  const tmuxCmd = `tmux new-session -d ${envFlags} -s ${finalName} -c "${projectPath}" '${agentCmd}'`;

  console.log(`[SPAWN] tool=${toolId} quickLabel=${quickLabel} name=${finalName}`);
  console.log(`[SPAWN] projectPath=${projectPath}`);
  console.log(`[SPAWN] cmd: ${tmuxCmd}`);

  execSync(tmuxCmd, { encoding: 'utf-8', timeout: 10000 });

  // Verify the session started and is in the right directory
  setTimeout(() => {
    const actualPath = getPaneCurrentPath(finalName);
    console.log(`[SPAWN] session ${finalName} actual cwd: ${actualPath}`);
    if (actualPath && actualPath !== projectPath) {
      console.log(`[SPAWN] WARNING: cwd mismatch! expected=${projectPath} actual=${actualPath}`);
    }
  }, 1000);

  registry[finalName] = {
    tool: toolId,
    label: quickLabel,
    projectPath,
    prompt,
    profile: effectiveProfile,
    model,
    sessionId: resumeSessionId,
    createdAt: Date.now(),
    state: 'running',
    initialPromptSent: false,
  };
  saveRegistry();

  // Async: upgrade label via LLM in background (UI updates via SSE)
  if (labelSource) {
    generateSmartLabel(labelSource).then(smartLabel => {
      if (smartLabel !== quickLabel && registry[finalName]) {
        console.log(`[SPAWN] label upgraded: "${quickLabel}" → "${smartLabel}"`);
        registry[finalName].label = smartLabel;
        saveRegistry();
      }
    }).catch(e => {
      console.log(`[SPAWN] async label upgrade failed, keeping fallback: ${e.message}`);
    });
  }

  if (prompt) {
    // Wait for the CLI to be ready (past its startup prompts) before sending
    waitForReady(finalName, toolId).then(ready => {
      if (!ready) {
        console.log(`[SPAWN] ${tool.label} not ready for ${finalName}, sending prompt anyway`);
      }
      console.log(`[SPAWN] sending initial prompt to ${finalName}: ${prompt.substring(0, 80)}...`);
      const sent = sendToAgent(finalName, prompt);
      console.log(`[SPAWN] send result: ${sent}`);
      if (registry[finalName]) {
        registry[finalName].initialPromptSent = true;
        // Set lastMessageSentAt to engage the 10s "running" grace period
        // (mirrors the explicit /api/agents/:name/send endpoint behavior).
        // Without this, state can flip to `idle` during the banner-render
        // window before the CLI has even seen the prompt — confusing pollers
        // that wait for idle.
        if (sent) {
          registry[finalName].lastMessageSentAt = Date.now();
        }
        saveRegistry();
      }
    });
  }

  return finalName;
}

function sendToAgent(sessionName, message) {
  // Write to tmpFile and deliver via tmux paste buffer. Older versions used
  // `send-keys -l '< "$tmpFile"; rm -f "$tmpFile"'` which assumed claude
  // expanded `<file` as shell-style file inclusion. Current claude CLI does
  // not — it treats the literal string as user input and asks for clarification.
  // load-buffer + paste-buffer types the file content verbatim into the pane.
  const bufName = `agent-viewer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const tmpFile = `/tmp/${bufName}.txt`;
  try {
    fs.writeFileSync(tmpFile, message, 'utf-8');
    console.log(`[SEND] to ${sessionName}: ${message.substring(0, 100)}${message.length > 100 ? '...' : ''}`);

    execSync(`tmux load-buffer -b ${bufName} "${tmpFile}"`, {
      encoding: 'utf-8', timeout: 5000,
    });
    execSync(`tmux paste-buffer -b ${bufName} -t ${sessionName}`, {
      encoding: 'utf-8', timeout: 5000,
    });
    // Drop the buffer + temp file regardless of submission outcome.
    try { execSync(`tmux delete-buffer -b ${bufName}`, { timeout: 3000 }); } catch {}
    try { fs.unlinkSync(tmpFile); } catch {}

    // Submit
    execSync(`tmux send-keys -t ${sessionName} Enter`, {
      encoding: 'utf-8', timeout: 5000,
    });
    console.log(`[SEND] success`);
    return true;
  } catch (e) {
    console.error(`[SEND] FAILED to ${sessionName}:`, e.message);
    try { fs.unlinkSync(tmpFile); } catch {}
    try { execSync(`tmux delete-buffer -b ${bufName}`, { timeout: 3000 }); } catch {}
    return false;
  }
}

function killAgent(sessionName) {
  try {
    execSync(`tmux kill-session -t ${sessionName} 2>/dev/null`, {
      encoding: 'utf-8', timeout: 5000
    });
  } catch {
    // Session might already be dead
  }
  if (registry[sessionName]) {
    registry[sessionName].state = 'completed';
    registry[sessionName].completedAt = Date.now();
    saveRegistry();
  }
}

// ─── State Detection ─────────────────────────────────────────────────────────

function detectAgentState(sessionName, sessionsCache) {
  const reg = registry[sessionName];
  if (!reg) return 'unknown';
  const tool = tools.get(reg.tool);

  const session = sessionsCache
    ? sessionsCache.find(s => s.name === sessionName)
    : listTmuxSessions().find(s => s.name === sessionName);

  if (!session) return 'completed';

  const pid = getSessionPid(sessionName);
  if (!isProcessAlive(pid)) return 'completed';

  // Grace period: if a message was recently sent, treat as running
  // (the CLI may not have started producing output yet)
  if (reg.lastMessageSentAt && (Date.now() - reg.lastMessageSentAt) < 10000) {
    return 'running';
  }

  const rawOutput = capturePaneOutput(sessionName, 50);
  const output = stripAnsi(rawOutput);
  const lines = output.split('\n').filter(l => l.trim() !== '');

  if (lines.length === 0) return 'running';

  const recentText = lines.slice(-8).map(l => l.trim()).join('\n');

  // Check for interactive TUI prompts FIRST (before "esc to interrupt"),
  // because the status bar may show "esc to interrupt" while an
  // interactive selection/permission prompt is also visible.
  if (tool.interactivePatterns.some(p => p.test(recentText))) {
    return 'idle';
  }

  // Both CLIs show "esc to interrupt" only while a turn is running
  if (tool.runningPatterns.some(p => p.test(recentText))) {
    return 'running';
  }

  // Filter out persistent UI elements (status bar, composer, separators) and
  // transient post-response status indicators to find the actual last
  // content line. Claude shows lines like "✻ Churned for 1s" after a turn;
  // Codex keeps its "› Ask Codex to do anything" composer and a footer
  // ("gpt-5 · /path · 90% context left") on screen at all times.
  const contentLines = lines.filter(l => !tool.uiNoise.some(p => p.test(l.trim())));

  if (contentLines.length === 0) return 'running';

  const lastLine = contentLines[contentLines.length - 1].trim();

  if (tool.idlePatterns.some(p => p.test(lastLine))) {
    return 'idle';
  }

  // Check last several content lines for signs the CLI is waiting for user input
  // (permission prompts, questions, plan approvals, etc.)
  const recentContent = contentLines.slice(-8).map(l => l.trim()).join('\n');

  if (tool.waitingForInputPatterns.some(p => p.test(recentContent))) {
    return 'idle';
  }

  // Default fallback: if we've gotten here, we've already excluded
  //   - dead session (completed),
  //   - recent message (running via grace),
  //   - "esc to interrupt" (true active running),
  //   - empty pane (running),
  // and the last content line doesn't match any explicit idle/waiting marker.
  // The REPL in this state is sitting at its empty prompt (`❯` / `›`) — return
  // idle. The previous default of `running` left ended sessions stuck because
  // the CLIs do not naturally show idle-pattern text after a normal response.
  // Hermes-side wait_until_idle requires observing `running` first, so a
  // brief misclassification during in-flight tool calls cannot cause early
  // return.
  return 'idle';
}

/**
 * Detect the type of interactive prompt the CLI is showing (if any).
 * Returns: 'select' | 'multiselect' | 'permission' | 'yesno' | 'plan' | null
 */
function detectPromptType(sessionName, toolId) {
  const rawOutput = capturePaneOutput(sessionName, 50);
  const output = stripAnsi(rawOutput);
  const lines = output.split('\n').filter(l => l.trim() !== '');
  if (lines.length === 0) return null;

  const recentText = lines.slice(-20).map(l => l.trim()).join('\n');
  return tools.get(toolId).promptType(recentText);
}

function getLastActivity(sessionName, toolId) {
  const rawOutput = capturePaneOutput(sessionName, 30);
  const lines = rawOutput.split('\n');
  const noise = tools.get(toolId).activityNoise;

  // Collect last 3 meaningful lines (raw, with ANSI)
  const meaningful = [];
  for (let i = lines.length - 1; i >= 0 && meaningful.length < 3; i--) {
    const clean = stripAnsi(lines[i]).trim();
    if (!clean) continue;
    if (noise.some(p => p.test(clean))) continue;
    meaningful.unshift(lines[i]);
  }
  return meaningful.join('\n');
}

function buildAgentInfo(sessionName, sessionsCache) {
  const reg = registry[sessionName] || {};
  const state = detectAgentState(sessionName, sessionsCache);

  if (registry[sessionName]) {
    // If transitioning to completed, kill the tmux session so it doesn't linger
    if (state === 'completed' && registry[sessionName].state !== 'completed') {
      try {
        execSync(`tmux kill-session -t ${sessionName} 2>/dev/null`, {
          encoding: 'utf-8', timeout: 5000
        });
      } catch {
        // Session might already be dead
      }
      registry[sessionName].completedAt = registry[sessionName].completedAt || Date.now();
    }
    registry[sessionName].state = state;
    if (state === 'idle' && !registry[sessionName].idleSince) {
      registry[sessionName].idleSince = Date.now();
    } else if (state !== 'idle') {
      delete registry[sessionName].idleSince;
      delete registry[sessionName].lastMessageSentAt;
    }
  }

  // Detect interactive prompt type for non-completed agents
  const promptType = state !== 'completed' ? detectPromptType(sessionName, reg.tool) : null;

  return {
    name: sessionName,
    tool: tools.normalizeId(reg.tool),
    label: reg.label || sessionName,
    projectPath: reg.projectPath || '',
    prompt: reg.prompt || '',
    profile: reg.profile || null,
    model: reg.model || null,
    sessionId: reg.sessionId || null,
    state,
    promptType,
    createdAt: reg.createdAt || 0,
    idleSince: reg.idleSince || null,
    completedAt: reg.completedAt || null,
    lastActivity: state !== 'completed' ? getLastActivity(sessionName, reg.tool) : '',
    discovered: reg.discovered || false,
  };
}

// ─── Discovery + Aggregation ─────────────────────────────────────────────────

const SESSION_ID_RETRY_MS = 15000;
const SESSION_ID_MAX_ATTEMPTS = 20;

// Learn the session id behind a viewer-spawned agent: the CLI appends the
// initial prompt to its history log shortly after receiving it. Knowing the id
// lets RESUME target that exact session instead of "most recent in this cwd".
function resolveAgentSessionId(name) {
  const reg = registry[name];
  if (!reg || reg.sessionId || !reg.initialPromptSent || !reg.prompt || reg.state === 'completed') return;
  if ((reg.sessionIdAttempts || 0) >= SESSION_ID_MAX_ATTEMPTS) return;
  if (reg.sessionIdCheckedAt && Date.now() - reg.sessionIdCheckedAt < SESSION_ID_RETRY_MS) return;
  reg.sessionIdCheckedAt = Date.now();
  reg.sessionIdAttempts = (reg.sessionIdAttempts || 0) + 1;

  const toolId = tools.normalizeId(reg.tool);
  const homeDir = ccm.homeDirFor(toolId, reg.profile);
  const sessionId = history.resolveSessionId(toolId, homeDir, {
    projectPath: reg.projectPath,
    prompt: reg.prompt,
    sinceTs: reg.createdAt,
  });
  if (sessionId) {
    reg.sessionId = sessionId;
    delete reg.sessionIdAttempts;
    delete reg.sessionIdCheckedAt;
    console.log(`[SESSION] ${name} → ${toolId} session ${sessionId}`);
  }
}

function getAllAgents() {
  const sessions = listTmuxSessions();
  const processTree = buildProcessTree();

  // Discover claude/codex sessions not yet in registry
  for (const session of sessions) {
    if (session.name === ownTmuxSession) continue;
    if (registry[session.name]) continue;

    // Check non-agent cache (re-check every 30s)
    const cached = nonAgentCache.get(session.name);
    if (cached && Date.now() - cached < 30000) continue;

    const panePid = getSessionPid(session.name);
    if (!panePid) continue;

    const found = tools.findAgentProcess(panePid, processTree);
    if (found) {
      registry[session.name] = {
        tool: found.tool,
        label: session.name,
        projectPath: getPaneCurrentPath(session.name),
        prompt: '',
        // Read the env of the CLI process itself (a shell may carry both
        // CLAUDE_CONFIG_DIR and CODEX_HOME) and only the var for its tool
        profile: ccm.detectProfileFromPid(found.pid, found.tool),
        createdAt: session.created,
        state: 'running',
        discovered: true,
      };
      console.log(`[DISCOVER] ${session.name}: ${found.tool} (pid ${found.pid}, profile ${registry[session.name].profile || '?'})`);
      // Async: generate a smart label from pane output
      refreshDiscoveredLabel(session.name);
    } else {
      nonAgentCache.set(session.name, Date.now());
    }
  }

  // Mark dead registry entries as completed
  const liveNames = new Set(sessions.map(s => s.name));
  for (const name of Object.keys(registry)) {
    if (!liveNames.has(name) && registry[name].state !== 'completed') {
      registry[name].state = 'completed';
      registry[name].completedAt = registry[name].completedAt || Date.now();
    }
  }

  // Retry label refresh for discovered agents still using session name as label
  for (const name of Object.keys(registry)) {
    const r = registry[name];
    if (r.discovered && r.label === name && !r.labelRefreshed && r.state !== 'completed') {
      refreshDiscoveredLabel(name);
    }
  }

  // Build agent info for all known sessions
  const agents = [];
  for (const name of Object.keys(registry)) {
    agents.push(buildAgentInfo(name, sessions));
    resolveAgentSessionId(name);
  }

  saveRegistry();
  return agents;
}

// ─── API Routes ──────────────────────────────────────────────────────────────

app.get('/api/recent-projects', (req, res) => {
  try {
    const seen = new Map(); // path -> most recent createdAt
    for (const agent of Object.values(registry)) {
      if (agent.projectPath) {
        const existing = seen.get(agent.projectPath) || 0;
        const ts = agent.createdAt || 0;
        if (ts > existing) seen.set(agent.projectPath, ts);
      }
    }
    const sorted = [...seen.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([p]) => p);
    res.json(sorted);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Which agent CLIs are installed, plus model suggestions (Codex reads the
// selected profile's config.toml, so pass ?profile= to refresh them)
app.get('/api/tools', (req, res) => {
  try {
    const list = tools.list().map(t => ({
      ...t,
      modelSuggestions: tools.get(t.id).modelSuggestions(ccm.homeDirFor(t.id, req.query.profile)),
    }));
    res.json({ default: tools.DEFAULT_TOOL, tools: list });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/ccm/profiles', (req, res) => {
  try {
    const profiles = ccm.listProfiles();
    const active = Object.fromEntries(tools.list().map(t => [t.id, ccm.getActiveProfile(t.id)]));
    if (!ccm.isCcmAvailable() || profiles.length === 0) {
      return res.json({ available: false, active, profiles: [] });
    }
    res.json({
      available: true,
      active,
      profiles: profiles.map(p => ({
        name: p.name, tool: p.tool, authenticated: p.authenticated, email: p.email,
      })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/agents', (req, res) => {
  try {
    res.json(getAllAgents());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/agents', async (req, res) => {
  try {
    const { projectPath, prompt, profile, model, tool } = req.body;
    if (!projectPath || !prompt) {
      return res.status(400).json({ error: 'projectPath and prompt are required' });
    }
    if (tool && !tools.has(tool)) {
      return res.status(400).json({ error: `Unknown tool: ${tool}` });
    }
    const name = await spawnAgent({ projectPath, prompt, tool, profile, model });
    res.json({ name, status: 'spawned' });
  } catch (e) {
    res.status(errStatus(e)).json({ error: e.message });
  }
});

app.post('/api/agents/:name/send', (req, res) => {
  try {
    const { name } = req.params;
    const { message } = req.body;
    if (!message) {
      return res.status(400).json({ error: 'message is required' });
    }

    const reg = registry[name];

    // If agent is completed/dead, re-spawn it in the same project with the
    // same tool / profile / model — this starts a NEW tool session
    if (reg && reg.state === 'completed') {
      const projectPath = reg.projectPath || '.';
      const toolId = tools.normalizeId(reg.tool);
      const agentCmd = tools.get(toolId).buildCommand({ model: reg.model });
      const envFlags = buildEnvFlags(toolId, reg.profile);

      execSync(
        `tmux new-session -d ${envFlags} -s ${name} -c "${projectPath}" '${agentCmd}'`,
        { encoding: 'utf-8', timeout: 10000 }
      );

      reg.tool = toolId;
      reg.state = 'running';
      reg.prompt = message;
      reg.sessionId = null;          // a fresh session; resolved again from the history log
      reg.initialPromptSent = false;
      delete reg.sessionIdAttempts;
      delete reg.sessionIdCheckedAt;
      delete reg.idleSince;
      delete reg.completedAt;
      saveRegistry();

      // Wait for the CLI to be ready (past startup prompts) before sending
      waitForReady(name, toolId).then(ready => {
        if (!ready) {
          console.log(`[RESPAWN] ${toolId} not ready for ${name}, sending prompt anyway`);
        }
        const sent = sendToAgent(name, message);
        if (registry[name]) {
          registry[name].initialPromptSent = true;
          if (sent) registry[name].lastMessageSentAt = Date.now();
          saveRegistry();
        }
      });

      return res.json({ status: 'respawned' });
    }

    // Otherwise send to live session
    const success = sendToAgent(name, message);
    if (success) {
      if (reg) {
        reg.state = 'running';
        reg.lastMessageSentAt = Date.now();
        delete reg.idleSince;
        saveRegistry();
      }
      res.json({ status: 'sent' });
    } else {
      res.status(500).json({ error: 'Failed to send message' });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Resume a completed agent's conversation. When the session id is known
// (resolved from the history log after spawn, or set by /api/history/resume)
// the exact session is reopened; otherwise the tool's "most recent session in
// this directory" form is used (claude --continue / codex resume --last).
app.post('/api/agents/:name/resume', (req, res) => {
  try {
    const { name } = req.params;
    const reg = registry[name];

    if (!reg) {
      return res.status(404).json({ error: 'Agent not found' });
    }
    if (reg.state !== 'completed') {
      return res.status(400).json({ error: 'Agent is not in completed state' });
    }

    const projectPath = reg.projectPath || '.';
    const toolId = tools.normalizeId(reg.tool);
    const agentCmd = tools.get(toolId).buildCommand({
      model: reg.model,
      resumeSessionId: reg.sessionId || null,
      continueLast: !reg.sessionId,
    });
    const envFlags = buildEnvFlags(toolId, reg.profile);

    execSync(
      `tmux new-session -d ${envFlags} -s ${name} -c "${projectPath}" '${agentCmd}'`,
      { encoding: 'utf-8', timeout: 10000 }
    );

    reg.tool = toolId;
    reg.state = 'running';
    delete reg.idleSince;
    delete reg.completedAt;
    saveRegistry();

    console.log(`[RESUME] Resumed ${toolId} agent ${name} in ${projectPath} (${reg.sessionId ? `session ${reg.sessionId}` : 'most recent session'})`);
    res.json({ status: 'resumed', sessionId: reg.sessionId || null });
  } catch (e) {
    res.status(errStatus(e)).json({ error: e.message });
  }
});

// ─── Session History ─────────────────────────────────────────────────────────

// Past sessions of a tool, read from each profile's own history log.
//   ?tool=claude|codex   (default claude)
//   ?profile=<name>      one profile; default: every profile of that tool
//   ?limit=N             (default 200, max 500)
// Without ccm profiles the tool's default home (~/.claude, ~/.codex, or the
// server's CLAUDE_CONFIG_DIR / CODEX_HOME) is read as a single unnamed profile.
app.get('/api/history', (req, res) => {
  try {
    const toolId = req.query.tool || tools.DEFAULT_TOOL;
    if (!tools.has(toolId)) {
      return res.status(400).json({ error: `Unknown tool: ${toolId}` });
    }
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 200));
    const profiles = ccm.listProfiles().filter(p => p.tool === toolId);

    let targets;
    if (req.query.profile) {
      const p = profiles.find(x => x.name === req.query.profile);
      if (!p) return res.status(404).json({ error: `Profile ${req.query.profile} is not a ${toolId} profile` });
      targets = [{ profile: p.name, homeDir: p.configDir }];
    } else if (profiles.length > 0) {
      targets = profiles.map(p => ({ profile: p.name, homeDir: p.configDir }));
    } else {
      targets = [{ profile: null, homeDir: ccm.homeDirFor(toolId, null) }];
    }

    const sessions = [];
    for (const t of targets) {
      for (const sess of history.listSessions(toolId, t.homeDir, { limit })) {
        sessions.push({ ...sess, profile: t.profile });
      }
    }
    sessions.sort((a, b) => b.lastAt - a.lastAt);
    res.json({ tool: toolId, sessions: sessions.slice(0, limit) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Reopen a past session as a new agent card:
//   { tool, profile, sessionId, projectPath, prompt?, title? }
// Runs `claude --resume <id>` / `codex resume <id>` in projectPath; the
// optional prompt is sent once the CLI is ready.
app.post('/api/history/resume', async (req, res) => {
  try {
    const { tool, profile, sessionId, projectPath, prompt, title } = req.body || {};
    if (!tools.has(tool)) {
      return res.status(400).json({ error: `Unknown tool: ${tool}` });
    }
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    if (!projectPath) {
      return res.status(400).json({ error: 'projectPath is required (this session has no recorded working directory)' });
    }
    // Both CLIs lock a session while it is open — a second resume would exit at once
    const holder = Object.entries(registry).find(([, r]) => r.sessionId === sessionId && r.state !== 'completed');
    if (holder) {
      return res.status(409).json({ error: `Session is already open in agent ${holder[0]}` });
    }
    const name = await spawnAgent({
      tool,
      profile: profile || null,
      projectPath,
      prompt: prompt || '',
      resumeSessionId: sessionId,
      label: title || `resume-${String(sessionId).slice(0, 8)}`,
    });
    console.log(`[HISTORY] Resumed ${tool} session ${sessionId} as ${name}`);
    res.json({ name, status: 'resumed' });
  } catch (e) {
    res.status(errStatus(e)).json({ error: e.message });
  }
});

// File upload - save locally and send path to agent
const UPLOAD_DIR = path.join(os.tmpdir(), 'agent-viewer-uploads');

app.post('/api/agents/:name/upload', (req, res) => {
  try {
    const { name } = req.params;

    // Collect raw body chunks
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const buf = Buffer.concat(chunks);
        const contentType = req.headers['content-type'] || '';

        // Parse multipart boundary
        const boundaryMatch = contentType.match(/boundary=(.+)/);
        if (!boundaryMatch) {
          return res.status(400).json({ error: 'Invalid multipart form' });
        }
        const boundary = boundaryMatch[1];
        const bodyStr = buf.toString('latin1');

        // Extract filename from Content-Disposition
        const filenameMatch = bodyStr.match(/filename="([^"]+)"/);
        const filename = filenameMatch ? filenameMatch[1] : 'upload-' + Date.now();

        // Extract file content between headers and boundary
        const headerEnd = bodyStr.indexOf('\r\n\r\n');
        const fileStart = headerEnd + 4;
        const fileEnd = bodyStr.lastIndexOf('\r\n--' + boundary);
        const fileBytes = buf.slice(
          Buffer.byteLength(bodyStr.substring(0, fileStart), 'latin1'),
          Buffer.byteLength(bodyStr.substring(0, fileEnd), 'latin1')
        );

        // Save file
        if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        const savePath = path.join(UPLOAD_DIR, `${Date.now()}-${filename}`);
        fs.writeFileSync(savePath, fileBytes);

        // Send file path to agent
        const isImage = /\.(png|jpg|jpeg|gif|webp|svg|bmp)$/i.test(filename);
        const msg = isImage
          ? `Look at this image and tell me what you see: ${savePath}`
          : `Read this file: ${savePath}`;

        sendToAgent(name, msg);

        if (registry[name]) {
          registry[name].state = 'running';
          delete registry[name].idleSince;
          saveRegistry();
        }

        res.json({ status: 'uploaded', path: savePath });
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/agents/:name', (req, res) => {
  try {
    killAgent(req.params.name);
    res.json({ status: 'killed' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Remove a completed agent from the registry (cleanup)
app.delete('/api/agents/:name/cleanup', (req, res) => {
  try {
    const { name } = req.params;
    if (!registry[name]) {
      return res.status(404).json({ error: 'Agent not found' });
    }
    if (registry[name].state !== 'completed') {
      return res.status(400).json({ error: 'Agent is not completed' });
    }
    delete registry[name];
    saveRegistry();
    res.json({ status: 'cleaned' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Remove all completed agents from the registry
app.delete('/api/cleanup/completed', (req, res) => {
  try {
    let count = 0;
    for (const name of Object.keys(registry)) {
      if (registry[name].state === 'completed') {
        delete registry[name];
        count++;
      }
    }
    saveRegistry();
    res.json({ status: 'cleaned', count });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Send raw tmux keys (for interactive prompts: Up, Down, Space, Enter, Escape)
app.post('/api/agents/:name/keys', (req, res) => {
  try {
    const { name } = req.params;
    const { keys } = req.body;
    if (!keys) {
      return res.status(400).json({ error: 'keys is required' });
    }

    // Whitelist allowed key names to prevent injection
    const allowed = ['Up', 'Down', 'Space', 'Enter', 'Escape', 'Tab', 'BSpace'];
    if (!allowed.includes(keys)) {
      return res.status(400).json({ error: `Invalid key. Allowed: ${allowed.join(', ')}` });
    }

    execSync(`tmux send-keys -t ${name} ${keys}`, { encoding: 'utf-8', timeout: 5000 });

    if (registry[name]) {
      registry[name].lastMessageSentAt = Date.now();
      saveRegistry();
    }

    res.json({ status: 'sent', key: keys });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Open Ghostty terminal attached to agent's tmux session
app.post('/api/agents/:name/terminal', async (req, res) => {
  try {
    const { name } = req.params;
    if (!registry[name]) {
      return res.status(404).json({ error: 'Agent not found' });
    }
    // Verify tmux session exists
    try {
      execSync(`tmux has-session -t ${name}`, { timeout: 5000 });
    } catch {
      return res.status(400).json({ error: 'Tmux session not found' });
    }
    await new Promise((resolve, reject) => {
      exec(`open -na Ghostty --args -e tmux attach -t ${name}`, { timeout: 10000 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    res.json({ status: 'opened' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Send plan feedback: auto-navigate to "Type here" option, select it, type message, submit
app.post('/api/agents/:name/plan-feedback', async (req, res) => {
  try {
    const { name } = req.params;
    const { message } = req.body;
    if (!message) {
      return res.status(400).json({ error: 'message is required' });
    }

    // Read pane to find numbered options and locate "Type here" option
    const rawOutput = capturePaneOutput(name, 50);
    const output = stripAnsi(rawOutput);
    const lines = output.split('\n').map(l => l.trim()).filter(l => l !== '');
    const recentLines = lines.slice(-20);

    const optionLines = recentLines.filter(l => /^\d+[.)]\s/.test(l));
    const typeHereIdx = optionLines.findIndex(l => /type here/i.test(l));

    if (typeHereIdx < 0) {
      return res.status(400).json({ error: 'Could not find "Type here" option in plan prompt' });
    }

    // Navigate to top first (send enough Ups to be safe)
    for (let i = 0; i < optionLines.length + 2; i++) {
      execSync(`tmux send-keys -t ${name} Up`, { encoding: 'utf-8', timeout: 3000 });
      await new Promise(r => setTimeout(r, 50));
    }

    // Navigate down to the "Type here" option
    for (let i = 0; i < typeHereIdx; i++) {
      execSync(`tmux send-keys -t ${name} Down`, { encoding: 'utf-8', timeout: 3000 });
      await new Promise(r => setTimeout(r, 50));
    }

    // Select the option
    execSync(`tmux send-keys -t ${name} Enter`, { encoding: 'utf-8', timeout: 3000 });

    // Wait for the text input to appear
    await new Promise(r => setTimeout(r, 500));

    // Type the feedback via tmux paste buffer (claude treats literal `cat <file>`
    // as text, not shell — paste-buffer delivers the file content verbatim).
    const fbBuf = `agent-viewer-fb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const tmpFile = `/tmp/${fbBuf}.txt`;
    fs.writeFileSync(tmpFile, message, 'utf-8');
    execSync(`tmux load-buffer -b ${fbBuf} "${tmpFile}"`, { encoding: 'utf-8', timeout: 5000 });
    execSync(`tmux paste-buffer -b ${fbBuf} -t ${name}`, { encoding: 'utf-8', timeout: 5000 });
    try { execSync(`tmux delete-buffer -b ${fbBuf}`, { timeout: 3000 }); } catch {}
    try { fs.unlinkSync(tmpFile); } catch {}

    // Submit
    execSync(`tmux send-keys -t ${name} Enter`, { encoding: 'utf-8', timeout: 3000 });

    if (registry[name]) {
      registry[name].lastMessageSentAt = Date.now();
      saveRegistry();
    }

    console.log(`[PLAN-FEEDBACK] Sent to ${name} (option ${typeHereIdx}): ${message.substring(0, 80)}`);
    res.json({ status: 'sent', optionIndex: typeHereIdx });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const MIN_COLS = 40, MAX_COLS = 500;
const MIN_ROWS = 10, MAX_ROWS = 200;

app.post('/api/agents/:name/resize', (req, res) => {
  try {
    const { cols = 80, rows = 50 } = req.body || {};
    const clampedCol = Math.max(MIN_COLS, Math.min(MAX_COLS, Math.floor(cols)));
    const clampedRow = Math.max(MIN_ROWS, Math.min(MAX_ROWS, Math.floor(rows)));
    execSync(`tmux resize-window -t ${req.params.name} -x ${clampedCol} -y ${clampedRow} 2>/dev/null`, {
      encoding: 'utf-8', timeout: 5000,
    });
    console.log(`[RESIZE] ${req.params.name} -> ${clampedCol}x${clampedRow}`);
    res.json({ status: 'resized', cols: clampedCol, rows: clampedRow });
  } catch (e) {
    console.log(`[RESIZE] Failed for ${req.params.name}: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/agents/:name/output', (req, res) => {
  try {
    const raw = capturePaneOutput(req.params.name, 200);
    const clean = stripAnsi(raw);
    res.json({ output: clean, raw });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Directory Browser ───────────────────────────────────────────────────────

app.get('/api/browse', (req, res) => {
  try {
    const dir = req.query.dir || os.homedir();
    const resolved = path.resolve(dir);

    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return res.status(400).json({ error: 'Not a valid directory' });
    }

    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    const dirs = entries
      .filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .map(e => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    res.json({
      current: resolved,
      parent: path.dirname(resolved),
      dirs,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── SSE Endpoint ────────────────────────────────────────────────────────────

const sseClients = new Set();

app.get('/api/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  res.write('data: {"type":"connected"}\n\n');
  sseClients.add(res);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

function broadcastAgents() {
  if (sseClients.size === 0) return;
  try {
    const agents = getAllAgents();
    const data = JSON.stringify({ type: 'agents', agents });
    for (const client of sseClients) {
      client.write(`data: ${data}\n\n`);
    }
  } catch (e) {
    console.error('SSE broadcast error:', e.message);
  }
}

// ─── Server Start ────────────────────────────────────────────────────────────

loadRegistry();

app.listen(PORT, HOST === 'localhost' ? '127.0.0.1' : HOST, () => {
  console.log(`\n  AGENT VIEWER`);
  console.log(`  ════════════════════════════════`);
  console.log(`  Local:   http://localhost:${PORT}`);

  if (HOST === '0.0.0.0') {
    const interfaces = os.networkInterfaces();
    for (const iface of Object.values(interfaces)) {
      for (const addr of iface) {
        if (addr.family === 'IPv4' && !addr.internal) {
          console.log(`  Network: http://${addr.address}:${PORT}`);
        }
      }
    }
  }

  console.log(`  ════════════════════════════════\n`);
});

setInterval(broadcastAgents, POLL_INTERVAL);
