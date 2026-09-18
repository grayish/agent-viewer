# Codex Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make agent-viewer tool-agnostic between Claude Code and Codex CLI, update the ccm integration to the ccm ≥ 0.4 JSON contract, and expose per-profile session history with exact-session resume.

**Architecture:** `tools.js` holds one adapter per CLI (argv builder, TUI patterns, env names). `ccm.js` reads `ccm list --json`. `history.js` reads each tool's `history.jsonl` / session store. `server.js` threads a `tool` field through spawn, discovery, state detection and resume, and adds history routes. The frontend adds a tool selector, tool glyphs and a HISTORY modal.

**Tech Stack:** Node.js (Express 5), vanilla JavaScript, tmux, ccm CLI, claude CLI, codex CLI.

**Project context (no test suite):** Manual verification only, always on an isolated tmux socket (`TMUX_TMPDIR`) and port from a copied workdir.

**Reference spec:** `docs/superpowers/specs/2026-09-19-codex-support-design.md`

---

### Task 0: Bring the fork up to date
- [x] Merge `upstream/main` (resume, Ghostty, tmux resize, escaping/model fixes), keeping CCM profile env injection.
- [x] Add project `.npmrc` → `registry.npmjs.org`; regenerate lockfile; Express 5.

### Task 1: `ccm.js` for ccm ≥ 0.4
- [x] `listProfiles()` via `ccm list --json` → `{ name, tool, configDir, authenticated, email, lastUsedAt }`.
- [x] `getActiveProfile(tool)`, `findProfile(name, tool)`, `envForProfile(name, tool)`.
- [x] `detectProfileFromPid(pid, tool)` reading only the matching env var.
- [x] Verify: `node -e "console.log(require('./ccm').listProfiles())"`.

### Task 2: `tools.js` adapters
- [x] Claude and Codex adapters per the spec table; `buildCommand`, `isInstalled`, `modelSuggestions(homeDir)`.
- [x] Verify: `node -e` prints both argv strings and `isInstalled` results.

### Task 3: `history.js`
- [x] `listSessions(tool, homeDir)` for both formats; Codex rollout index with mtime refresh.
- [x] `resolveSessionId(tool, homeDir, projectPath, prompt, sinceTs)`.
- [x] Verify against the real profile dirs with `node -e`.

### Task 4: `server.js`
- [x] Registry `tool` / `sessionId`; `spawnAgent(opts)`; adapter-driven command + env.
- [x] Discovery via `findAgentProcess`; profile from the agent process env.
- [x] `waitForReady(name, tool)`, `detectAgentState` / `detectPromptType` using adapter patterns.
- [x] Resume with exact session id; respawn keeps tool/profile/model.
- [x] Routes: `GET /api/tools`, `GET /api/history`, `POST /api/history/resume`; new `/api/ccm/profiles` shape.
- [x] Session-id resolution in the poll loop (throttled).

### Task 5: Frontend
- [x] Tool chips + per-tool profile select + model datalist in the spawn modal.
- [x] Tool glyph on cards and filter chips.
- [x] HISTORY modal (tabs, profile select, filter, RESUME).

### Task 6: Docs + verification
- [x] CLAUDE.md (architecture, routes, key patterns), README (Codex prerequisite, features, env overrides).
- [x] Run the manual verification plan from the spec on an isolated socket; record results in the PR/commit.

### Verification log (2026-09-19, isolated: copied workdir, `TMUX_TMPDIR=/tmp/av-test-tmux`, `PORT=4201`, offline `CODEX_HOME`)
- `/api/tools` lists claude + codex installed; `/api/ccm/profiles` returns `active: {claude: sunae, codex: null}` and three profiles with `tool`.
- Spawned a Codex agent: prompt delivered, `running` while `esc to interrupt`, `idle` after Escape + grace, session id resolved from `history.jsonl` on the first poll.
- Kill → `completed`; card RESUME ran `codex resume <id>` and the transcript was visible in the pane.
- `/api/history?tool=codex&profile=line-codex` → 40 sessions with cwd/titles; `tool=claude` → 120 (all 10 from the last week resumable, older ones pruned by Claude).
- `POST /api/history/resume` spawned a new card; a second resume of an open session is refused with 409.
- Bad model (`x;rm`) and bad session id (`x y`) rejected with 400; unknown tool 400.
- Legacy registry entry without `tool` loads as claude.
- Headless Chrome (puppeteer-core): no page errors; tool chips, per-tool profile select, model datalist, tool glyphs on cards/filter chips, HISTORY modal with tabs/profile/filter/RESUME, mobile layout.
