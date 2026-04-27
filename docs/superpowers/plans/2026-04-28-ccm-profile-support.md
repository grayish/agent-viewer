# CCM Profile Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-agent CCM profile selection so users can spawn Claude Code agents under any of their configured profiles, with the profile reflected in the kanban UI.

**Architecture:** A new `ccm.js` module wraps all `ccm` CLI interaction (profile listing, env detection from PIDs). `server.js` injects `CLAUDE_CONFIG_DIR` and `CCM_ACTIVE_PROFILE` env vars via `tmux new-session -e` flags at spawn/respawn time, persists the chosen profile in the registry, and detects profiles for auto-discovered sessions. The frontend adds a profile dropdown to the spawn modal, color-coded badges and borders to agent cards, and a top-bar filter chip row.

**Tech Stack:** Node.js (Express), vanilla JavaScript, tmux, ccm CLI.

**Project context (no test suite):** This repo has no automated tests (`CLAUDE.md`: "There is no build step, no test suite, and no linter configured."). Each task uses **manual verification** in place of TDD steps.

**Reference spec:** `docs/superpowers/specs/2026-04-28-ccm-support-design.md`

---

### Task 1: ccm.js — availability + active profile detection

**Files:**
- Create: `ccm.js`

- [ ] **Step 1: Create `ccm.js` with `isCcmAvailable()` and `getActiveProfile()`**

```js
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
```

- [ ] **Step 2: Manual verification**

Run from the project root:
```bash
node -e "const c = require('./ccm'); console.log(JSON.stringify({ available: c.isCcmAvailable(), active: c.getActiveProfile() }));"
```

Expected output (when run from a shell that has `ccm activate sunae` applied):
```
{"available":true,"active":"sunae"}
```

- [ ] **Step 3: Commit**

```bash
git add ccm.js
git commit -m "Add ccm.js with availability and active profile helpers"
```

---

### Task 2: ccm.js — listProfiles() with caching

**Files:**
- Modify: `ccm.js`

- [ ] **Step 1: Add `listProfiles()` with 30-second cache**

Insert these lines into `ccm.js` immediately before the existing `module.exports`:

```js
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
```

Then update the `module.exports` line:

```js
module.exports = { isCcmAvailable, getActiveProfile, listProfiles };
```

- [ ] **Step 2: Manual verification**

```bash
node -e "const c = require('./ccm'); console.log(JSON.stringify(c.listProfiles(), null, 2));"
```

Expected output (matches the actual profiles configured locally):
```json
[
  { "name": "sunae", "configDir": "/Users/user/.claude-sunae", "authenticated": true },
  { "name": "line",  "configDir": "/Users/user/.claude-line",  "authenticated": true }
]
```

- [ ] **Step 3: Commit**

```bash
git add ccm.js
git commit -m "Add listProfiles() to ccm.js with 30s caching"
```

---

### Task 3: ccm.js — detectProfileFromPid()

**Files:**
- Modify: `ccm.js`

- [ ] **Step 1: Add `detectProfileFromPid()` with per-pid caching**

Insert into `ccm.js` immediately before the existing `module.exports`:

```js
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
```

Then update `module.exports`:

```js
module.exports = { isCcmAvailable, getActiveProfile, listProfiles, detectProfileFromPid };
```

- [ ] **Step 2: Manual verification**

In a new shell, activate `line` and start a tmux+claude:
```bash
eval "$(ccm activate line)"
tmux new-session -d -s ccm-test claude
sleep 3
PID=$(tmux list-panes -t ccm-test -F '#{pane_pid}')
echo "Pane pid: $PID"
```

From the project root (in a shell that has any ccm profile active):
```bash
node -e "const c = require('./ccm'); console.log(c.detectProfileFromPid($PID));"
```
Expected output: `line`

For a non-claude pid, expect `null`:
```bash
node -e "const c = require('./ccm'); console.log(c.detectProfileFromPid(1));"
```
Expected output: `null`

Cleanup:
```bash
tmux kill-session -t ccm-test
```

- [ ] **Step 3: Commit**

```bash
git add ccm.js
git commit -m "Add detectProfileFromPid() to ccm.js"
```

---

### Task 4: server.js — require ccm + add `GET /api/ccm/profiles`

**Files:**
- Modify: `server.js`

- [ ] **Step 1: Require `ccm.js` near the top of `server.js`**

In `server.js`, after the existing `const https = require('https');` (line 6), add:

```js
const ccm = require('./ccm');
```

- [ ] **Step 2: Add the new route handler**

In `server.js`, immediately after the `/api/recent-projects` route handler (which ends around line 727 with `});`), add:

```js
app.get('/api/ccm/profiles', (req, res) => {
  try {
    const profiles = ccm.listProfiles();
    if (!ccm.isCcmAvailable() || profiles.length === 0) {
      return res.json({ available: false, active: null, profiles: [] });
    }
    res.json({
      available: true,
      active: ccm.getActiveProfile(),
      profiles: profiles.map(p => ({ name: p.name, authenticated: p.authenticated })),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
```

- [ ] **Step 3: Manual verification**

Start the server in another terminal: `npm start`

Then:
```bash
curl -s http://localhost:4200/api/ccm/profiles
```

Expected output:
```json
{"available":true,"active":"sunae","profiles":[{"name":"sunae","authenticated":true},{"name":"line","authenticated":true}]}
```

Stop the server (Ctrl+C).

- [ ] **Step 4: Commit**

```bash
git add server.js
git commit -m "Add GET /api/ccm/profiles endpoint"
```

---

### Task 5: server.js — env injection helper + spawnAgent profile support

**Files:**
- Modify: `server.js`

- [ ] **Step 1: Add `buildCcmEnvFlags()` helper**

In `server.js`, immediately before the `async function spawnAgent(...)` definition (around line 310), add:

```js
function buildCcmEnvFlags(profileName) {
  if (!profileName) return '';
  const profiles = ccm.listProfiles();
  const found = profiles.find(p => p.name === profileName);
  if (!found) return '';
  return `-e CLAUDE_CONFIG_DIR=${found.configDir} -e CCM_ACTIVE_PROFILE=${profileName}`;
}
```

- [ ] **Step 2: Update `spawnAgent` signature and body**

Replace the function signature (around line 310):

OLD:
```js
async function spawnAgent(projectPath, prompt) {
```
NEW:
```js
async function spawnAgent(projectPath, prompt, profile) {
```

Replace the tmux command construction block (around lines 334-335):

OLD:
```js
  const claudeCmd = 'claude --chrome --dangerously-skip-permissions';
  const tmuxCmd = `tmux new-session -d -s ${finalName} -c "${projectPath}" '${claudeCmd}'`;
```
NEW:
```js
  const claudeCmd = 'claude --chrome --dangerously-skip-permissions';
  const effectiveProfile = profile || ccm.getActiveProfile();
  const envFlags = buildCcmEnvFlags(effectiveProfile);
  const tmuxCmd = `tmux new-session -d ${envFlags} -s ${finalName} -c "${projectPath}" '${claudeCmd}'`;
```

Replace the registry assignment (around lines 352-359):

OLD:
```js
  registry[finalName] = {
    label: quickLabel,
    projectPath,
    prompt,
    createdAt: Date.now(),
    state: 'running',
    initialPromptSent: false,
  };
```
NEW:
```js
  registry[finalName] = {
    label: quickLabel,
    projectPath,
    prompt,
    profile: effectiveProfile,
    createdAt: Date.now(),
    state: 'running',
    initialPromptSent: false,
  };
```

- [ ] **Step 3: Update `POST /api/agents` to forward `profile`**

In the route handler (around line 737):

OLD:
```js
  try {
    const { projectPath, prompt } = req.body;
    if (!projectPath || !prompt) {
      return res.status(400).json({ error: 'projectPath and prompt are required' });
    }
    const name = await spawnAgent(projectPath, prompt);
```
NEW:
```js
  try {
    const { projectPath, prompt, profile } = req.body;
    if (!projectPath || !prompt) {
      return res.status(400).json({ error: 'projectPath and prompt are required' });
    }
    const name = await spawnAgent(projectPath, prompt, profile);
```

- [ ] **Step 4: Manual verification**

Start the server (`npm start`). In another terminal:

```bash
curl -s -X POST http://localhost:4200/api/agents \
  -H 'Content-Type: application/json' \
  -d '{"projectPath": "'"$HOME"'", "prompt": "ignore", "profile": "line"}'
```

Verify the spawned tmux session got `line` env:
```bash
SESSION=$(tmux list-sessions -F '#{session_name}' | grep '^agent-' | head -1)
echo "Session: $SESSION"
PID=$(tmux list-panes -t $SESSION -F '#{pane_pid}')
ps eww -p $PID -o command= | grep -o 'CCM_ACTIVE_PROFILE=\S*'
```

Expected output:
```
CCM_ACTIVE_PROFILE=line
```

Verify the registry recorded the profile:
```bash
grep -A1 '"profile"' .agent-registry.json
```
Expected: `"profile": "line"`

Cleanup:
```bash
tmux kill-session -t $SESSION
rm .agent-registry.json
```

Stop the server.

- [ ] **Step 5: Commit**

```bash
git add server.js
git commit -m "Inject CCM env vars when spawning agents with selected profile"
```

---

### Task 6: server.js — preserve profile across respawn

**Files:**
- Modify: `server.js`

- [ ] **Step 1: Inject env flags in the respawn branch**

In the `POST /api/agents/:name/send` handler, find the completed-agent respawn branch (around lines 761-768).

OLD:
```js
    if (reg && reg.state === 'completed') {
      const projectPath = reg.projectPath || '.';
      const claudeCmd = 'claude --chrome --dangerously-skip-permissions';

      execSync(
        `tmux new-session -d -s ${name} -c "${projectPath}" '${claudeCmd}'`,
        { encoding: 'utf-8', timeout: 10000 }
      );
```
NEW:
```js
    if (reg && reg.state === 'completed') {
      const projectPath = reg.projectPath || '.';
      const claudeCmd = 'claude --chrome --dangerously-skip-permissions';
      const envFlags = buildCcmEnvFlags(reg.profile);

      execSync(
        `tmux new-session -d ${envFlags} -s ${name} -c "${projectPath}" '${claudeCmd}'`,
        { encoding: 'utf-8', timeout: 10000 }
      );
```

- [ ] **Step 2: Manual verification**

Start the server. Spawn an agent under `line`, force it to completed by killing the tmux session, then trigger respawn via `/send`:

```bash
curl -s -X POST http://localhost:4200/api/agents \
  -H 'Content-Type: application/json' \
  -d '{"projectPath": "'"$HOME"'", "prompt": "ignore", "profile": "line"}'
sleep 5
NAME=$(curl -s http://localhost:4200/api/agents | node -e "process.stdin.on('data',b=>{const a=JSON.parse(b);console.log(a.find(x=>x.profile==='line').name)})")
echo "Name: $NAME"
tmux kill-session -t $NAME
sleep 5
```

Verify state is `completed`:
```bash
curl -s http://localhost:4200/api/agents | node -e "process.stdin.on('data',b=>{const a=JSON.parse(b);console.log(a.find(x=>x.name==='$NAME').state)})"
```
Expected: `completed`

Trigger respawn:
```bash
curl -s -X POST http://localhost:4200/api/agents/$NAME/send \
  -H 'Content-Type: application/json' \
  -d '{"message": "ignore"}'
sleep 3
```

Verify the respawned tmux session uses the `line` profile:
```bash
PID=$(tmux list-panes -t $NAME -F '#{pane_pid}')
ps eww -p $PID -o command= | grep -o 'CCM_ACTIVE_PROFILE=\S*'
```
Expected: `CCM_ACTIVE_PROFILE=line`

Cleanup: `tmux kill-session -t $NAME; rm .agent-registry.json`. Stop server.

- [ ] **Step 3: Commit**

```bash
git add server.js
git commit -m "Preserve CCM profile when respawning completed agents"
```

---

### Task 7: server.js — auto-discovery + buildAgentInfo include profile

**Files:**
- Modify: `server.js`

- [ ] **Step 1: Detect profile during auto-discovery**

In `getAllAgents()`, find the discovery block (around lines 665-674).

OLD:
```js
    if (hasClaudeDescendant(panePid, processTree)) {
      registry[session.name] = {
        label: session.name,
        projectPath: getPaneCurrentPath(session.name),
        prompt: '',
        createdAt: session.created,
        state: 'running',
        discovered: true,
      };
```
NEW:
```js
    if (hasClaudeDescendant(panePid, processTree)) {
      registry[session.name] = {
        label: session.name,
        projectPath: getPaneCurrentPath(session.name),
        prompt: '',
        profile: ccm.detectProfileFromPid(panePid),
        createdAt: session.created,
        state: 'running',
        discovered: true,
      };
```

- [ ] **Step 2: Surface `profile` in `buildAgentInfo()`**

Find the return object in `buildAgentInfo()` (around lines 633-646).

OLD:
```js
  return {
    name: sessionName,
    label: reg.label || sessionName,
    projectPath: reg.projectPath || '',
    prompt: reg.prompt || '',
    state,
    promptType,
    createdAt: reg.createdAt || 0,
    idleSince: reg.idleSince || null,
    completedAt: reg.completedAt || null,
    lastActivity: state !== 'completed' ? getLastActivity(sessionName) : '',
    discovered: reg.discovered || false,
  };
```
NEW:
```js
  return {
    name: sessionName,
    label: reg.label || sessionName,
    projectPath: reg.projectPath || '',
    prompt: reg.prompt || '',
    profile: reg.profile || null,
    state,
    promptType,
    createdAt: reg.createdAt || 0,
    idleSince: reg.idleSince || null,
    completedAt: reg.completedAt || null,
    lastActivity: state !== 'completed' ? getLastActivity(sessionName) : '',
    discovered: reg.discovered || false,
  };
```

- [ ] **Step 3: Manual verification**

Start the server. In a separate shell, manually start a tmux+claude under `line`:

```bash
eval "$(ccm activate line)"
tmux new-session -d -s manual-line -c "$HOME" 'claude --dangerously-skip-permissions'
sleep 5
```

Then check the API response:
```bash
curl -s http://localhost:4200/api/agents | node -e "process.stdin.on('data',b=>{const a=JSON.parse(b);console.log(a.find(x=>x.name==='manual-line'))})"
```

Expected: an object containing `"profile": "line"`.

Cleanup: `tmux kill-session -t manual-line; rm .agent-registry.json`. Stop server.

- [ ] **Step 4: Commit**

```bash
git add server.js
git commit -m "Detect profile for auto-discovered sessions and include in agent info"
```

---

### Task 8: Frontend — profile dropdown in spawn modal

**Files:**
- Modify: `public/index.html`

- [ ] **Step 1: Add the dropdown markup**

In `public/index.html`, find the spawn modal (line 1339). Insert this `<div>` immediately after the closing `</div>` of the PROJECT PATH form-field (after line 1359, before the PROMPT form-field at line 1360):

```html
      <div class="form-field" id="profileSelectorWrap" style="display: none;">
        <label>PROFILE</label>
        <div class="input-row">
          <span class="input-prefix">&gt;_</span>
          <select id="spawnProfile" style="flex: 1; padding: 8px; background: var(--bg, #111); color: var(--fg, #eee); border: 1px solid var(--dim, #444); font-family: inherit;"></select>
        </div>
      </div>
```

- [ ] **Step 2: Add state and loader function**

In the `<script>` section, after the existing state declarations (line 1408 area, after `let draggedAgentName = null;`), add:

```js
let profileState = { available: false, active: null, profiles: [] };

async function loadProfiles() {
  try {
    const res = await fetch('/api/ccm/profiles');
    profileState = await res.json();
  } catch {
    profileState = { available: false, active: null, profiles: [] };
  }
  renderProfileSelector();
}

function renderProfileSelector() {
  const wrap = document.getElementById('profileSelectorWrap');
  if (!wrap) return;
  if (!profileState.available || profileState.profiles.length === 0) {
    wrap.style.display = 'none';
    return;
  }
  wrap.style.display = '';
  const select = document.getElementById('spawnProfile');
  select.innerHTML = '';
  for (const p of profileState.profiles) {
    const opt = document.createElement('option');
    opt.value = p.name;
    opt.textContent = p.authenticated ? p.name : `${p.name} (unauthenticated)`;
    if (!p.authenticated) opt.disabled = true;
    select.appendChild(opt);
  }
  if (profileState.active) {
    const match = [...select.options].find(o => o.value === profileState.active && !o.disabled);
    if (match) select.value = profileState.active;
  }
}
```

- [ ] **Step 3: Wire the loader into modal open**

Modify `openSpawnModal()` (line 2021). Replace the function body:

OLD:
```js
function openSpawnModal() {
  document.getElementById('spawnProject').value = '';
  document.getElementById('spawnPrompt').value = '';
  document.getElementById('spawnModal').classList.add('active');
  loadRecentProjects().then(() => {
    document.getElementById('spawnProject').focus();
  });
}
```
NEW:
```js
function openSpawnModal() {
  document.getElementById('spawnProject').value = '';
  document.getElementById('spawnPrompt').value = '';
  document.getElementById('spawnModal').classList.add('active');
  loadProfiles();
  loadRecentProjects().then(() => {
    document.getElementById('spawnProject').focus();
  });
}
```

- [ ] **Step 4: Forward the profile in the spawn request**

Modify the `spawnAgent()` frontend function (line 1666). Replace the `body` line (line 1679):

OLD:
```js
      body: JSON.stringify({ projectPath, prompt }),
```
NEW:
```js
      body: JSON.stringify({
        projectPath,
        prompt,
        profile: document.getElementById('spawnProfile')?.value || null,
      }),
```

- [ ] **Step 5: Manual verification**

Start the server. Open `http://localhost:4200` in a browser. Click `[+ SPAWN]`.

Verify:
- A "PROFILE" dropdown appears between PROJECT PATH and PROMPT
- Options show `sunae` and `line`
- Active profile (`sunae`) is pre-selected
- Switching to `line` and spawning creates an agent that, in `.agent-registry.json`, has `"profile": "line"`

Test graceful degradation:
```bash
mv ~/go/bin/ccm ~/go/bin/ccm.bak
```
Restart the server, open the modal — the PROFILE field should be hidden. Then:
```bash
mv ~/go/bin/ccm.bak ~/go/bin/ccm
```

Stop the server. `rm .agent-registry.json`.

- [ ] **Step 6: Commit**

```bash
git add public/index.html
git commit -m "Add profile dropdown to spawn modal"
```

---

### Task 9: Frontend — profile badge + left border on cards

**Files:**
- Modify: `public/index.html`

- [ ] **Step 1: Add the color helper function**

In the `<script>` section, after `loadProfiles()` and `renderProfileSelector()` from Task 8, add:

```js
const PROFILE_COLORS = ['#4a9eff', '#52c41a', '#fa8c16', '#eb2f96',
                        '#722ed1', '#13c2c2', '#fadb14', '#f5222d'];

function profileColor(name) {
  if (!name) return '#666';
  let h = 5381;
  for (const c of name) h = ((h << 5) + h) + c.charCodeAt(0);
  return PROFILE_COLORS[Math.abs(h) % PROFILE_COLORS.length];
}
```

- [ ] **Step 2: Add CSS for the badge and the no-profile state**

Inside the existing `<style>` block (closes at line 1270), insert these rules just before `</style>`:

```css
.card-titlebar .profile-badge {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 3px;
  font-size: 10px;
  font-weight: bold;
  color: #000;
  font-family: inherit;
}
.card-titlebar .profile-badge.unknown {
  background: #444;
  color: #aaa;
}
.card.no-profile {
  border-left: 4px dotted #444 !important;
}
```

- [ ] **Step 3: Render the badge and color the border**

Modify `renderCard()` (line 1516). Replace the entire return statement (lines 1640-1662):

OLD:
```js
  return `
    <div class="card" data-state="${agent.state}" data-name="${agent.name}"
         draggable="true"
         ondragstart="onDragStart(event, '${agent.name}')"
         ondragend="onDragEnd(event)"
         ${dropHandlers}>
      <div class="card-titlebar">
        <span>${escapeHtml(agent.label)}</span>
        <span style="display:flex;gap:6px;align-items:center">
          ${promptType ? `<span class="prompt-badge" onclick="openOutputViewer('${agent.name}')" title="Click to view & respond">${promptTypeLabel(promptType)}</span>` : ''}
          <span class="state-badge">${agent.state.toUpperCase()}</span>
        </span>
      </div>
      <div class="card-body">
        ${metaLines}
        ${activityBlock}
      </div>
      ${keyControlsBlock}
      ${promptBlock}
      ${fileInput}
      ${dropHint}
      ${actions}
    </div>`;
```
NEW:
```js
  const borderColor = profileColor(agent.profile);
  const noProfileClass = agent.profile ? '' : ' no-profile';
  const profileBadge = agent.profile
    ? `<span class="profile-badge" style="background:${borderColor}">${escapeHtml(agent.profile)}</span>`
    : `<span class="profile-badge unknown">?</span>`;

  return `
    <div class="card${noProfileClass}" data-state="${agent.state}" data-name="${agent.name}"
         style="border-left: 4px solid ${borderColor}"
         draggable="true"
         ondragstart="onDragStart(event, '${agent.name}')"
         ondragend="onDragEnd(event)"
         ${dropHandlers}>
      <div class="card-titlebar">
        <span>${escapeHtml(agent.label)}</span>
        <span style="display:flex;gap:6px;align-items:center">
          ${profileBadge}
          ${promptType ? `<span class="prompt-badge" onclick="openOutputViewer('${agent.name}')" title="Click to view & respond">${promptTypeLabel(promptType)}</span>` : ''}
          <span class="state-badge">${agent.state.toUpperCase()}</span>
        </span>
      </div>
      <div class="card-body">
        ${metaLines}
        ${activityBlock}
      </div>
      ${keyControlsBlock}
      ${promptBlock}
      ${fileInput}
      ${dropHint}
      ${actions}
    </div>`;
```

- [ ] **Step 4: Manual verification**

Start the server. Open the browser. Spawn one agent under each profile (`sunae` and `line`).

Verify:
- Each card has a 4px colored left border, distinct per profile
- A small colored badge with the profile name appears next to the agent label in the titlebar
- Color is deterministic (same profile name always gets the same color)

To exercise the unknown-profile path, spawn a tmux+claude session externally without sourcing CCM env:
```bash
env -i HOME=$HOME PATH=$PATH tmux new-session -d -s no-profile -c "$HOME" claude
```
After ~10s the kanban should display `no-profile` with a dotted gray border and `?` badge.

Cleanup: `tmux kill-session -t no-profile; rm .agent-registry.json`. Stop server.

- [ ] **Step 5: Commit**

```bash
git add public/index.html
git commit -m "Show profile badge and left border color on agent cards"
```

---

### Task 10: Frontend — profile filter bar above kanban columns

**Files:**
- Modify: `public/index.html`

- [ ] **Step 1: Add the filter bar markup**

In `public/index.html`, find the kanban columns container — the first `<div class="column"...>` is at line 1301. Insert immediately *before* line 1301:

```html
<div id="profileFilter" class="profile-filter" style="display: none;"></div>
```

- [ ] **Step 2: Add CSS for the filter bar and chips**

Inside the `<style>` block (closes at line 1270), insert just before `</style>`:

```css
.profile-filter {
  padding: 8px 16px;
  background: #1a1a1a;
  border-bottom: 1px solid #333;
}
.profile-filter .chip {
  display: inline-block;
  padding: 4px 10px;
  margin-right: 8px;
  border-radius: 12px;
  font-size: 11px;
  font-weight: bold;
  cursor: pointer;
  font-family: inherit;
  user-select: none;
}
```

- [ ] **Step 3: Add filter state and rendering helpers**

In the `<script>` section, after the `profileColor` function from Task 9, add:

```js
let activeProfileFilter = localStorage.getItem('agentViewer.profileFilter') || 'ALL';

function renderProfileFilter() {
  const bar = document.getElementById('profileFilter');
  if (!bar) return;
  if (!profileState.available) {
    bar.style.display = 'none';
    return;
  }

  // Collect all profile names: known profiles + any profile observed on agents
  const seen = new Set(profileState.profiles.map(p => p.name));
  for (const a of agents) {
    if (a.profile) seen.add(a.profile);
  }
  const profileList = [...seen];

  if (profileList.length === 0) {
    bar.style.display = 'none';
    return;
  }

  bar.style.display = '';
  bar.innerHTML = '';
  bar.appendChild(makeFilterChip('ALL', '#888'));
  for (const name of profileList) {
    bar.appendChild(makeFilterChip(name, profileColor(name)));
  }
}

function makeFilterChip(label, color) {
  const span = document.createElement('span');
  span.className = 'chip';
  span.textContent = label;
  const active = activeProfileFilter === label;
  span.style.background = active ? color : 'transparent';
  span.style.color = active ? '#000' : color;
  span.style.border = `1px solid ${color}`;
  span.onclick = () => {
    activeProfileFilter = label;
    localStorage.setItem('agentViewer.profileFilter', label);
    renderBoard();
  };
  return span;
}

function applyProfileFilter(list) {
  if (activeProfileFilter === 'ALL') return list;
  return list.filter(a => a.profile === activeProfileFilter);
}
```

- [ ] **Step 4: Wire filter into renderBoard**

Modify `renderBoard()` at line 1449. Replace lines 1449-1452:

OLD:
```js
function renderBoard() {
  const running = agents.filter(a => a.state === 'running');
  const idle = agents.filter(a => a.state === 'idle');
  const completed = agents.filter(a => a.state === 'completed');
```
NEW:
```js
function renderBoard() {
  renderProfileFilter();
  const visible = applyProfileFilter(agents);
  const running = visible.filter(a => a.state === 'running');
  const idle = visible.filter(a => a.state === 'idle');
  const completed = visible.filter(a => a.state === 'completed');
```

The state-based count badges and `renderColumn` calls below (lines 1454-1460) already operate on the local `running`/`idle`/`completed` variables, so no further edits inside `renderBoard` are needed.

- [ ] **Step 5: Load profiles on page boot**

The script's top-level bootstrap is at lines 2442-2443:
```js
fetchAgents();
connectSSE();
```

Insert `loadProfiles();` immediately before `fetchAgents();`:

OLD:
```js
fetchAgents();
connectSSE();
```
NEW:
```js
loadProfiles();
fetchAgents();
connectSSE();
```

This guarantees `profileState` is populated for the filter bar and card colors even before the user opens the spawn modal.

- [ ] **Step 6: Manual verification**

Start the server. Open the browser. Spawn agents under both `sunae` and `line`.

Verify:
- A filter bar appears above the kanban columns
- Chips show: `[ALL] [sunae] [line]` (profile order may vary)
- Active chip has a filled background
- Clicking `sunae` hides `line` agents from all columns; switching to `line` does the reverse
- Reload the page — last selected filter persists (localStorage)
- Move ccm off PATH and reload — the filter bar disappears entirely

Cleanup: stop server, `rm .agent-registry.json`, kill any lingering tmux sessions.

- [ ] **Step 7: Commit**

```bash
git add public/index.html
git commit -m "Add profile filter bar above kanban columns"
```

---

### Task 11: End-to-end manual verification

**Files:**
- None (verification + optional final commit)

- [ ] **Step 1: Run the spec's full verification plan**

From `docs/superpowers/specs/2026-04-28-ccm-support-design.md`:

1. **Per-profile spawn**: spawn an agent under each of `sunae` and `line`. For each, send via the SEND prompt: `echo "active=$CCM_ACTIVE_PROFILE config=$CLAUDE_CONFIG_DIR"`. Each agent should print its own profile name and config path.

2. **Auto-discovery accuracy**: in a separate shell, run `eval "$(ccm activate line)"; tmux new-session -d -s discovery-test claude`. Wait for the kanban to discover it. The new card should display the `line` color and badge.

3. **Graceful degradation**: temporarily move `ccm` off PATH (`mv ~/go/bin/ccm ~/go/bin/ccm.bak`); restart the server. Verify the spawn modal hides the PROFILE field, cards render without badges/borders, and the filter bar disappears. Spawn still works (uses inherited environment of the server). Restore `ccm` afterward.

4. **Respawn preserves profile**: spawn under `line` → wait for the agent to enter `completed` (kill its tmux session) → respawn from the card via the RE-SPAWN action. The resurrected card should keep the same `line` color/badge, and the new tmux session should carry `CCM_ACTIVE_PROFILE=line`.

5. **No env crossover**: while two agents are running under different profiles, send a follow-up message to each via the kanban. Verify each message arrives in the correct session (`tmux capture-pane -t <name>` to confirm).

- [ ] **Step 2: Optional final commit (only if doc fixes are needed)**

If verification surfaces spec inaccuracies, update the spec and commit. Otherwise no commit is needed.

```bash
# only if needed
git add docs/superpowers/specs/2026-04-28-ccm-support-design.md
git commit -m "Tweak design doc based on verification findings"
```
