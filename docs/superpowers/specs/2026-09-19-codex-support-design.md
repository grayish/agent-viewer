---
title: Codex Support — Tool Abstraction, ccm ≥ 0.4, Session History
date: 2026-09-19
status: design
---

# Codex Support — Tool Abstraction, ccm ≥ 0.4, Session History

## Background

`agent-viewer` was written for Claude Code only: the spawn command, process
detection, TUI state detection and resume flow all hardcode `claude`. The CCM
profile feature (spec `2026-04-28-ccm-support-design.md`) targeted ccm 0.1,
which listed only Claude profiles as `●  <name>` rows and kept them at
`~/.claude-<name>`.

Two things changed on the operator's machine:

1. **ccm is now 0.5.x** and manages *both* Claude Code and Codex CLI profiles.
   `ccm list --json` returns structured rows with a `Tool` field; profiles live
   under `~/.ccmulti/<tool>/profiles/<name>`; a Codex profile is activated with
   `CODEX_HOME` + `CCM_CODEX_ACTIVE_PROFILE` instead of `CLAUDE_CONFIG_DIR` +
   `CCM_ACTIVE_PROFILE`. The old text parser and `~/.claude-<name>` assumption in
   `ccm.js` therefore return an empty list and the profile UI silently disappears.
2. **Codex CLI (0.15x) is installed** and the operator runs Codex sessions in
   tmux next to Claude ones. Those sessions are invisible to the board, and
   their session history (`$CODEX_HOME/history.jsonl`, `sessions/**/rollout-*.jsonl`)
   cannot be resumed from the UI.

## Goal

Make the board tool-agnostic between Claude Code and Codex CLI:

- spawn, discover, state-detect, message, stop and resume **Codex agents** the
  same way as Claude agents, under any ccm Codex profile;
- update ccm integration to the **ccm ≥ 0.4 JSON contract** (per-tool profiles,
  new directory layout, per-tool env vars);
- expose each tool's **session history** (per profile) so a past session can be
  resumed as a new agent, and so viewer-spawned agents remember their own
  session id for an exact resume.

## Non-goals

- Editing/deleting session history, archiving sessions, or viewing transcripts
  (Codex rollouts / Claude project JSONL) in the browser.
- Codex-specific controls (sandbox mode picker, `/model` switching mid-session).
- Supporting agent CLIs other than `claude` and `codex` (the adapter table makes
  this cheap later, but nothing else is wired).

## Architecture

```
[Frontend]
   GET  /api/tools                    → which CLIs exist, default flags
   GET  /api/ccm/profiles             → { available, active:{claude,codex}, profiles:[{name,tool,…}] }
   GET  /api/history?tool=&profile=   → past sessions for a tool/profile
   POST /api/agents { tool, profile, model, projectPath, prompt }
   POST /api/history/resume { tool, profile, sessionId, projectPath, prompt? }
   POST /api/agents/:name/resume      → exact session when known, else tool's "continue last"
        │
[server.js]  ── tools.js   (per-tool adapter: binary, argv builder, TUI patterns, env)
             ── ccm.js     (ccm ≥0.4 JSON: listProfiles, env for a profile, PID→profile)
             ── history.js (per-tool session store readers + session-id resolution)
        │
[tmux]  tmux new-session -e CODEX_HOME=… -e CCM_CODEX_ACTIVE_PROFILE=… 'codex --dangerously-bypass-approvals-and-sandbox'
        tmux new-session -e CLAUDE_CONFIG_DIR=… -e CCM_ACTIVE_PROFILE=… 'claude --chrome --dangerously-skip-permissions'
```

### `tools.js` — tool adapters

One object per tool, looked up by `tools.get(id)` (`id` ∈ `claude | codex`).
Unknown/legacy registry entries without a `tool` field resolve to `claude`.

| Field | claude | codex |
|---|---|---|
| `binary` | `claude` | `codex` |
| `glyph` / `label` | `✱` / `Claude` | `⬢` / `Codex` (same legend as `ccm list`) |
| `processPattern` | `/(?:^|\/)claude(?:\s|$)/` or `/claude\/versions\//` | `/(?:^|\/)codex(?:\s|$)/` |
| `homeEnv` | `CLAUDE_CONFIG_DIR` (default `~/.claude`) | `CODEX_HOME` (default `~/.codex`) |
| `profileEnv` | `CCM_ACTIVE_PROFILE` | `CCM_CODEX_ACTIVE_PROFILE` |
| `defaultFlags` | `--chrome --dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` |
| `buildCommand({model, resumeSessionId, continueLast})` | `claude [--model m] [--resume id \| --continue] <flags>` | `codex [resume id \| resume --last] [-m m] <flags>` |
| `startupPrompts` | trust / settings-error / bypass-permissions (select `2`), info prompts (Enter) | directory-trust prompt (`Do you trust the contents` → Enter, option 1 is preselected) |
| `readyPatterns` | `❯` / `>` prompt, `esc to interrupt` | `›` composer (`Ask Codex to do anything` placeholder), `esc to interrupt` |
| `runningPatterns` | `esc to interrupt` | `esc to interrupt` (`• Working (3s • esc to interrupt)`, `Reconnecting… esc to interrupt`) |
| `interactivePatterns` | existing list | `Would you like to (run\|make\|grant\|send)`, `tell Codex what to do differently`, `Approve … tool call?`, `Press enter to (continue\|confirm)`, `Do you trust the contents` |
| `uiNoise` | existing list | `› [placeholder]` composer line, footer `model [effort] · path [· N% context left]`, box-drawing banner lines |
| `modelSuggestions` | `opus`, `sonnet`, `haiku`, `max` | `model = "…"` read from the profile's `config.toml`, then `gpt-5-codex`, `gpt-5` |

Default flags can be overridden per tool with `AGENT_VIEWER_CLAUDE_FLAGS` /
`AGENT_VIEWER_CODEX_FLAGS` (whole flag string replaced). Model names are
validated against `/^[A-Za-z0-9._:-]+$/` before being interpolated into the
tmux command (upstream's shell-escaping fix stays intact).

Both tools print `esc to interrupt` while a turn is running and sit at a visible
prompt line when idle, so `detectAgentState()` keeps its structure and only
swaps in the adapter's pattern lists. `detectPromptType()` additionally strips a
leading `› ` cursor before counting numbered options, so Codex selection prompts
(`› 1. Yes, continue` / `  2. No, quit`) are classified as `select`, and Codex
approval prompts as `permission`.

### `ccm.js` — ccm ≥ 0.4 contract

```js
isCcmAvailable(): boolean                       // `which ccm`, cached
listProfiles(): Profile[]                       // `ccm list --json`, 30s TTL; [] when ccm missing
  Profile = { name, tool, configDir, authenticated, email, lastUsedAt }
getActiveProfile(tool): string|null             // per-tool env: CCM_ACTIVE_PROFILE / CCM_CODEX_ACTIVE_PROFILE,
                                                // else derived from CLAUDE_CONFIG_DIR / CODEX_HOME basename
findProfile(name, tool?): Profile|null
envForProfile(name, tool): { [homeEnv]: dir, [profileEnv]: name } | {}
detectProfileFromPid(pid, tool): string|null    // `ps eww`, reads the env var that matches the tool only
```

`ccm list --json` rows are `{ Tool, Name, Dir, Email, Authenticated, LastUsedAt, … }`.
`Dir` is used verbatim — no more `~/.claude-<name>` guessing. If the JSON flag is
unsupported (ccm < 0.4) the module logs once and behaves as "ccm unavailable";
the board still works with the tools' default home directories.

### `history.js` — session stores

Both tools keep a per-profile prompt log at `<home>/history.jsonl`, but with
different shapes and different places for the working directory:

| | Claude Code | Codex CLI |
|---|---|---|
| `history.jsonl` row | `{display, timestamp(ms), project, sessionId}` | `{session_id, ts(s), text}` |
| cwd | in the history row | `payload.cwd` of the `session_meta` line (first line) of `sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl` |
| title | first `display` of the session | latest `thread_name` for the id in `session_index.jsonl`, else first `text` |
| resumable | `projects/<cwd with [^A-Za-z0-9]→'-'>/<sessionId>.jsonl` exists | rollout file exists |
| resume argv | `claude --resume <id>` | `codex resume <id>` |

`listSessions(tool, homeDir)` groups history rows by session id and returns
`{ tool, sessionId, projectPath, title, lastPrompt, firstAt, lastAt, prompts, resumable }`
sorted by `lastAt` desc. Codex needs an id → rollout-path index; it is built by
walking `sessions/` once and refreshed when the directory tree's newest mtime
changes. History rows without a session id (Claude entries written before
`sessionId` existed) are ignored.

`resolveSessionId(tool, homeDir, projectPath, prompt, sinceTs)` scans the same
log from the end for the viewer's own initial prompt (same project for Claude,
same text for both, timestamp ≥ spawn time) and returns the id. `getAllAgents()`
calls it for agents whose initial prompt was sent but whose `sessionId` is still
unknown, at most every 15 s per agent, so the registry learns the session id
shortly after spawn. Card resume then targets that exact session instead of
"most recent in this cwd" — which was wrong whenever two agents shared a project.

### `server.js` changes

- Registry entries gain `tool` (`claude|codex`, default `claude` when absent) and
  `sessionId` (`string|null`). Existing entries need no migration.
- `spawnAgent({ projectPath, prompt, tool, profile, model, resumeSessionId })`
  replaces the positional signature. Command and env come from the adapter and
  `ccm.envForProfile`. Session names keep the `agent-<label>` convention.
- Discovery: `findAgentProcess(panePid, tree)` returns `{ tool, pid }` for the
  first descendant matching any adapter's `processPattern`; the profile is read
  from *that* process's env for *that* tool (a shell can carry both
  `CLAUDE_CONFIG_DIR` and `CODEX_HOME`).
- `waitForReady(sessionName, tool)` generalises `waitForClaudeReady`.
- `POST /api/agents/:name/resume` uses `reg.sessionId` when known, otherwise the
  tool's continue-last form.
- New routes: `GET /api/tools`, `GET /api/history`, `POST /api/history/resume`.
- `GET /api/ccm/profiles` now returns `active` as `{ claude, codex }` and each
  profile carries `tool`.

### Frontend changes

1. **Spawn modal**: a TOOL row (`✱ CLAUDE` / `⬢ CODEX` chips, hidden when only
   one CLI is installed). The PROFILE select lists only the selected tool's
   profiles and defaults to that tool's active profile. MODEL becomes a text
   input with a per-tool `<datalist>` of suggestions.
2. **Cards**: tool glyph before the label; the profile badge/border colour is
   unchanged. Codex cards get the same actions; the RESUME button on a completed
   card says `RESUME` and uses the exact session when the server knows it.
3. **Filter bar**: chips are prefixed with the tool glyph so `line` (claude) and
   `line-codex` (codex) read at a glance.
4. **HISTORY modal**: header button `[HISTORY] (H)`. Tool tabs, profile select,
   free-text filter over title/project, rows with title, project basename
   (full path on hover), prompt count, relative time and a RESUME button that
   calls `POST /api/history/resume`. Sessions whose transcript file is missing
   are shown dimmed and cannot be resumed.

### Registry schema (after)

```json
{
  "agent-fix-login": {
    "tool": "codex",
    "label": "fix-login",
    "projectPath": "/Users/me/app",
    "prompt": "fix the login bug",
    "profile": "line-codex",
    "model": null,
    "sessionId": "01a0…",
    "createdAt": 0,
    "state": "running"
  }
}
```

## Edge cases

| Case | Behaviour |
|---|---|
| ccm missing or < 0.4 (`--json` unsupported) | `/api/ccm/profiles` → `available:false`; profile UI hidden; history reads `~/.claude` / `~/.codex` (or the env override) as a single unnamed profile per tool. |
| Only one CLI installed | `/api/tools` reports it; TOOL row hidden; everything behaves as before. |
| Codex not authenticated in a profile | Codex shows its login screen; `waitForReady` times out (90 s) and the prompt is sent anyway, as today for Claude. |
| Shell carries both `CLAUDE_CONFIG_DIR` and `CODEX_HOME` | Detection reads only the var that matches the detected tool. |
| Two agents in the same project | Card resume uses the stored `sessionId`; only when it is unknown does it fall back to `--continue` / `resume --last`. |
| Codex `history.jsonl` row without a rollout file (archived/deleted) | Listed with `resumable:false`, no cwd → project shown as `--`, RESUME disabled. |
| Model name with shell metacharacters | Rejected with 400 before any command is built. |
| Registry entry from before this change | `tool` defaults to `claude`; `sessionId` null until resolved by the history scan (only for agents with a recorded prompt). |

## Manual verification plan

No test suite exists. Use an isolated tmux socket and port from a *copied*
workdir (`TMUX_TMPDIR=/tmp/av-test PORT=4201`), never the default socket.

1. `curl /api/tools`, `/api/ccm/profiles` → both tools listed, profiles carry `tool`.
2. Spawn a Codex agent against an offline `CODEX_HOME` (provider pointed at
   `127.0.0.1:1`); trust prompt is dismissed, prompt is delivered, card shows
   `running` while `esc to interrupt` is visible and `idle` afterwards.
3. Start `codex` by hand in a tmux session → it is discovered with tool `codex`
   and the profile read from `CODEX_HOME`.
4. `curl '/api/history?tool=codex&profile=<p>'` and `tool=claude` → sessions with
   project paths and titles; resume one → new agent running `codex resume <id>`.
5. Kill a viewer-spawned agent → RESUME on its card runs the exact-session form.
6. Legacy registry file (no `tool`) still loads and renders as Claude.
