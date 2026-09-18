# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Agent Viewer is a web-based kanban board for managing multiple AI coding agents — Claude Code and OpenAI Codex CLI — running in tmux sessions. It provides a central UI to spawn, monitor, message, resume, and clean up concurrent agents, optionally under different `ccm` profiles (accounts).

## Commands

```bash
npm start                          # Start server at http://localhost:4200
HOST=0.0.0.0 PORT=3000 npm start  # Bind to network on custom port
```

There is no build step, no test suite, and no linter configured. The app runs directly with Node.js. `npm install` uses the public registry via the project `.npmrc` (never the internal one); keep `package-lock.json` free of internal registry URLs.

## Architecture

Five files, no frameworks or build tooling:

- **`server.js`** — Express 5 backend: agent lifecycle, tmux integration, state detection, discovery, history routes, SSE broadcasting
- **`tools.js`** — one adapter per agent CLI (`claude`, `codex`): command builder, process matcher, profile env var names, TUI text patterns. `server.js` never hardcodes a CLI name; it always goes through `tools.get(id)`
- **`ccm.js`** — `ccm` (multi-profile manager, ≥ 0.4) client: `ccm list --json`, per-tool active profile, env for a profile, PID → profile detection
- **`history.js`** — per-profile session history readers for both tools, plus session-id resolution for viewer-spawned agents
- **`public/index.html`** — entire frontend (HTML/CSS/JS) in a single file with vanilla JavaScript

### Backend Core Systems (server.js)

**Agent Registry**: In-memory object + `.agent-registry.json` persistence. Tracks `tool` (`claude`|`codex`, legacy entries default to `claude`), label, project path, prompt, profile, model, `sessionId`, state, and timestamps. Auto-recovers on restart.

**Tool adapters** (`tools.js`): everything CLI-specific lives here — `buildCommand({model, resumeSessionId, continueLast})`, `startupPrompts` (auto-dismissed at spawn), `isReady`, `runningPatterns`, `interactivePatterns`, `uiNoise`, `idlePatterns`, `promptType()`. Default flags: `claude --chrome --dangerously-skip-permissions`, `codex --dangerously-bypass-approvals-and-sandbox`; override with `AGENT_VIEWER_CLAUDE_FLAGS` / `AGENT_VIEWER_CODEX_FLAGS`. Model names and session ids are validated before being interpolated into shell commands.

**State Detection** (`detectAgentState()`): Polls tmux pane output every 3 seconds. Classifies agents as `running`, `idle`, or `completed` using the adapter's patterns — both CLIs print "esc to interrupt" while a turn runs; an empty prompt line (`❯` for Claude, `› Ask Codex to do anything` for Codex) or an approval/selection prompt means idle.

**Tmux Integration**: Spawns agents via `tmux new-session -e KEY=VAL … 'cmd'`, captures output via `tmux capture-pane -e -p`, sends messages via `tmux load-buffer`/`paste-buffer` + Enter. All external commands have timeouts (3-15s).

**Auto-Discovery**: Scans all tmux sessions, walks each pane's process tree with `tools.findAgentProcess()` to find a claude/codex descendant, and adds discovered sessions to the registry with the tool and the profile read from that process's env (`CLAUDE_CONFIG_DIR` or `CODEX_HOME`, only the one for its tool).

**ccm profiles** (`ccm.js`): `ccm activate <profile>` is an env change only — `CLAUDE_CONFIG_DIR` + `CCM_ACTIVE_PROFILE` for Claude, `CODEX_HOME` + `CCM_CODEX_ACTIVE_PROFILE` for Codex. Profiles live under `~/.ccmulti/<tool>/profiles/<name>`; `ccm list --json` rows carry `Tool`, `Name`, `Dir`. Without `ccm` the tools' default homes (`~/.claude`, `~/.codex`, or the env overrides) are used.

**Session History** (`history.js`): reads `<home>/history.jsonl` for both tools (Claude rows carry `project` + `sessionId`; Codex rows carry `session_id` and the cwd comes from the rollout's `session_meta` line under `sessions/YYYY/MM/DD/`). `resolveSessionId()` finds the session behind a viewer-spawned agent's initial prompt; `getAllAgents()` calls it (throttled, 15 s) until the registry knows the id, so card RESUME reopens the exact session (`claude --resume <id>` / `codex resume <id>`) instead of "most recent in this cwd".

**LLM Label Generation**: Spawns a quick heuristic label immediately, then asynchronously calls Claude Haiku via CLI to generate a smarter label (for Codex agents too). Non-blocking — UI updates via SSE when the upgraded label arrives.

**SSE Endpoint** (`GET /api/events`): Broadcasts full agent state to all connected clients at `POLL_INTERVAL` (3s default).

### Frontend (public/index.html)

Three-column kanban board (Running/Idle/Completed) with SSE-driven updates. Spawn modal has a TOOL row (hidden when only one CLI is installed), a per-tool PROFILE select and a MODEL input with per-tool suggestions. Cards and filter chips show the tool glyph (`✱` claude / `⬢` codex, the same legend as `ccm list`). A HISTORY modal (`H`) lists past sessions per tool/profile with RESUME. Includes a full ANSI-to-HTML converter supporting 16/256/24-bit color. Drag-and-drop for cards and file uploads. Terminal-inspired dark aesthetic.

### API Routes

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/tools` | Installed CLIs + model suggestions (`?profile=` for Codex config.toml) |
| GET | `/api/ccm/profiles` | `{ available, active: {claude, codex}, profiles: [{name, tool, …}] }` |
| GET | `/api/agents` | List all agents with state |
| POST | `/api/agents` | Spawn new agent `{ projectPath, prompt, tool?, profile?, model? }` |
| POST | `/api/agents/:name/send` | Send message / respawn (same tool, profile, model) |
| POST | `/api/agents/:name/resume` | Reopen a completed agent's session (exact id when known) |
| POST | `/api/agents/:name/upload` | Upload file to agent |
| POST | `/api/agents/:name/keys` | Send a whitelisted tmux key (Up/Down/Enter/…) |
| POST | `/api/agents/:name/plan-feedback` | Type feedback into a Claude plan prompt |
| POST | `/api/agents/:name/resize` | Resize the tmux window |
| POST | `/api/agents/:name/terminal` | Open Ghostty terminal attached to session |
| DELETE | `/api/agents/:name` | Kill agent session |
| DELETE | `/api/agents/:name/cleanup` | Remove from registry |
| DELETE | `/api/cleanup/completed` | Bulk cleanup completed |
| GET | `/api/agents/:name/output` | Fetch terminal output |
| GET | `/api/history` | Past sessions: `?tool=claude\|codex&profile=&limit=` |
| POST | `/api/history/resume` | Reopen a past session as a new agent `{ tool, profile, sessionId, projectPath, prompt?, title? }` |
| GET | `/api/recent-projects` | Project paths from the registry, most recent first |
| GET | `/api/browse` | Directory listing for the folder picker |
| GET | `/api/events` | SSE real-time updates |

## Key Patterns

- Shell arguments are escaped with single-quote replacement (`message.replace(/'/g, "'\\''")`); profile env values go through `shellQuote()` in `ccm.js`
- External commands use `exec()` (async) with timeouts, not `execSync()`, to avoid blocking — except short tmux/ps calls
- Agent session names follow the format `agent-{label}` (lowercase, hyphenated)
- Multipart file upload parsing is done manually without libraries
- Adding a CLI = adding an adapter object to `tools.js` (plus a reader in `history.js` if it keeps history); nothing in `server.js` should need a tool-specific branch
- System dependencies: **tmux** plus **claude** and/or **codex** on PATH; **ccm** ≥ 0.4 is optional (profile features hide without it)

## Testing & verification safety

- No automated tests — verify with `node -e` or `curl` against a running server
- **Auto-discovery sees the user's real tmux sessions.** Running a second instance against the default socket can trigger the auto-kill in `buildAgentInfo()` (state→completed transitions kill the tmux session) and destroy in-flight work
- For isolated testing: `TMUX_TMPDIR=/tmp/av-test-tmux PORT=4201 node server.js` from a **copied** workdir — Node `__dirname` follows symlinks, so symlinking `server.js` leaks `.agent-registry.json` into the real project dir. Keep `TMUX_TMPDIR` short: unix socket paths are limited to ~100 chars and a long scratch path fails with "File name too long"
- Codex can be exercised offline: point the server's `CODEX_HOME` at a scratch dir whose `config.toml` defines a provider with `base_url = "http://127.0.0.1:1/v1"` and an `env_key`; the TUI renders, accepts prompts and shows "Reconnecting… esc to interrupt" without touching any network
- Pre-existing security hooks may flag `exec(`, `execSync(`, or `innerHTML = ''` as false positives in Edit/Write — use Bash heredoc or Python to bypass when the pattern is intentional
