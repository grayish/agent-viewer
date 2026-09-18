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
- [ ] `listProfiles()` via `ccm list --json` → `{ name, tool, configDir, authenticated, email, lastUsedAt }`.
- [ ] `getActiveProfile(tool)`, `findProfile(name, tool)`, `envForProfile(name, tool)`.
- [ ] `detectProfileFromPid(pid, tool)` reading only the matching env var.
- [ ] Verify: `node -e "console.log(require('./ccm').listProfiles())"`.

### Task 2: `tools.js` adapters
- [ ] Claude and Codex adapters per the spec table; `buildCommand`, `isInstalled`, `modelSuggestions(homeDir)`.
- [ ] Verify: `node -e` prints both argv strings and `isInstalled` results.

### Task 3: `history.js`
- [ ] `listSessions(tool, homeDir)` for both formats; Codex rollout index with mtime refresh.
- [ ] `resolveSessionId(tool, homeDir, projectPath, prompt, sinceTs)`.
- [ ] Verify against the real profile dirs with `node -e`.

### Task 4: `server.js`
- [ ] Registry `tool` / `sessionId`; `spawnAgent(opts)`; adapter-driven command + env.
- [ ] Discovery via `findAgentProcess`; profile from the agent process env.
- [ ] `waitForReady(name, tool)`, `detectAgentState` / `detectPromptType` using adapter patterns.
- [ ] Resume with exact session id; respawn keeps tool/profile/model.
- [ ] Routes: `GET /api/tools`, `GET /api/history`, `POST /api/history/resume`; new `/api/ccm/profiles` shape.
- [ ] Session-id resolution in the poll loop (throttled).

### Task 5: Frontend
- [ ] Tool chips + per-tool profile select + model datalist in the spawn modal.
- [ ] Tool glyph on cards and filter chips.
- [ ] HISTORY modal (tabs, profile select, filter, RESUME).

### Task 6: Docs + verification
- [ ] CLAUDE.md (architecture, routes, key patterns), README (Codex prerequisite, features, env overrides).
- [ ] Run the manual verification plan from the spec on an isolated socket; record results in the PR/commit.
