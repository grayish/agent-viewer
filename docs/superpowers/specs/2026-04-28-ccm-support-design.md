---
title: CCM (Claude Code Multi-profile Manager) Support
date: 2026-04-28
status: design
---

# CCM Support — Per-Agent Profile Selection

## Background

`agent-viewer` spawns Claude Code agents in tmux sessions. The current spawn command (`server.js:334`) is hardcoded:

```js
const claudeCmd = 'claude --chrome --dangerously-skip-permissions';
```

tmux inherits the parent shell's environment, so every spawned agent runs under whichever CCM profile was active when `npm start` was invoked. Operators with multiple Claude profiles (different accounts, work/personal separation) cannot mix profiles within a single agent-viewer instance.

CCM (`/Users/user/go/bin/ccm`, v0.1.0) is the user's existing profile manager. Profile switching is purely an environment change — `ccm activate <name>` exports two variables:

```sh
export CLAUDE_CONFIG_DIR="/Users/.../.claude-<name>"
export CCM_ACTIVE_PROFILE="<name>"
```

Each profile directory contains symlinks to a shared `~/.claude-shared/`, so plugins/agents/memory are reused; only auth and per-profile state diverge.

## Goal

Let users pick a CCM profile per-agent at spawn time, surface the profile in the UI, and detect profiles for auto-discovered tmux sessions.

## Non-goals

- Profile creation, removal, or re-authentication via the UI (use `ccm` CLI directly)
- Switching profile of a running agent (kill + respawn instead)
- Profile-specific statistics or per-profile dashboards beyond a filter

## Architecture

```
[Frontend (index.html)]
     │  GET  /api/ccm/profiles
     │  POST /api/agents { projectPath, prompt, profile }
     ▼
[Backend (server.js + new ccm.js)]
     │  ccm.listProfiles()              → exec `ccm list` + 30s cache
     │  ccm.getActiveProfile()          → read CCM_ACTIVE_PROFILE env
     │  ccm.detectProfileFromPid(pid)   → ps eww <pid>, match CLAUDE_CONFIG_DIR
     ▼
[tmux + claude]
     tmux new-session -e CLAUDE_CONFIG_DIR=... -e CCM_ACTIVE_PROFILE=... ...
```

### Backend module: `ccm.js`

A new file that wraps all CCM CLI interaction. server.js imports it and treats it as an opaque module — server.js never shells out to `ccm` directly.

Public interface:

```js
isCcmAvailable(): boolean
  // True iff `which ccm` succeeds. Cached at startup.

listProfiles(): { name: string, configDir: string, authenticated: boolean }[]
  // Parsed from `ccm list` output. 30-second TTL cache.
  // Returns [] if ccm is not available.

getActiveProfile(): string | null
  // Reads process.env.CCM_ACTIVE_PROFILE.
  // Falls back to mapping process.env.CLAUDE_CONFIG_DIR back to a profile name.

detectProfileFromPid(pid: number): string | null
  // Runs `ps eww -p <pid> -o command=` (macOS), greps CLAUDE_CONFIG_DIR
  // from the env block, matches against listProfiles(). Per-pid cache.
```

Implementation notes:

- `ccm list` output uses `●  <name>` rows. Parser: regex `/^\s*●\s+(\S+)/` per line. Authentication: row contains `✓ 인증됨` or `authenticated`.
- `configDir` is derived from CCM's convention `~/.claude-<name>` since `ccm list` does not emit paths. Verified by inspecting `~/.claude-sunae/` and `~/.claude-line/` symlink layout against `/Users/user/.claude-shared/`.
- All execs have a 5s timeout to avoid blocking the SSE poll loop.

### server.js changes

1. **`spawnAgent(projectPath, prompt, profile)`** (current line 310): accept new `profile` parameter. Look up `configDir` via `ccm.listProfiles()`. Build env flags string and inject into the `tmux new-session` command. Store `profile` (or `ccm.getActiveProfile()` as fallback) in registry entry.

   ```js
   const profileEntry = profile && ccm.listProfiles().find(p => p.name === profile);
   const envFlags = profileEntry
     ? `-e CLAUDE_CONFIG_DIR=${profileEntry.configDir} -e CCM_ACTIVE_PROFILE=${profile}`
     : '';
   const tmuxCmd = `tmux new-session -d ${envFlags} -s ${finalName} -c "${projectPath}" '${claudeCmd}'`;
   ```

2. **Respawn flow** (`POST /api/agents/:name/send`, completed branch, current line 763): identical env injection, reading `reg.profile`.

3. **Auto-discovery** (`getAllAgents()`, current line 655): when adding a newly discovered session to the registry, set `profile: ccm.detectProfileFromPid(panePid)`.

4. **`buildAgentInfo()`** (current line 605): include `profile` in the returned agent object.

5. **New route** `GET /api/ccm/profiles`:

   ```json
   {
     "available": true,
     "active": "sunae",
     "profiles": [
       { "name": "sunae", "authenticated": true },
       { "name": "line",  "authenticated": true }
     ]
   }
   ```

   `available` is `false` if either `ccm` is not on PATH or `listProfiles()` returns an empty array (UI treats both identically). `active` may be `null` when no profile is currently set in the server's environment.

6. **Spawn request fallback** (`POST /api/agents`): if the request body omits `profile`, the server uses `ccm.getActiveProfile()`. If that is also null, no env flags are injected (current behavior — agent inherits server env).

### Frontend changes (`public/index.html`)

1. **Spawn modal**: profile dropdown between project path and prompt fields. Populated by calling `/api/ccm/profiles` on modal open. Default selection equals response `active`; if `active` is null, defaults to the first profile in the list. Hidden entirely when `available: false`. Unauthenticated profiles shown as disabled options.

2. **Card visualization**:
   - 4px left border, color from a deterministic palette
   - Profile name badge in card header (top-right)
   - Discovered agents with no detected profile: gray dotted border, `?` badge

3. **Profile filter bar**: above the kanban columns. `[ALL] [sunae] [line]` toggle chips. Client-side filtering at render time. Last selection persisted in `localStorage`.

4. **Color palette** (deterministic via djb2 hash → 8-color palette):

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

### Registry schema change

```json
{
  "agent-foo": {
    "label": "...",
    "projectPath": "...",
    "prompt": "...",
    "profile": "sunae",
    "createdAt": 0,
    "state": "running"
  }
}
```

`profile` is `string | null`. Backward compatibility: existing entries lack the field. Treat null as "unknown" — UI shows `?` badge. No migration script needed; new entries get the field naturally.

## Edge cases

| Case | Behavior |
|---|---|
| ccm not installed | `/api/ccm/profiles` returns `{ available: false }`. UI hides profile dropdown, badge, and filter. Behaves exactly like before this feature. |
| `ccm list` returns 0 profiles | Same as ccm-not-installed (treat as unavailable for UI purposes). |
| Profile selected at spawn but later removed via `ccm remove` | Tmux env was set at spawn — agent keeps running with stored config. UI shows the stale profile name in the badge. |
| Discovered session whose Claude process started without CCM env | `detectProfileFromPid` returns null → `?` badge, gray border. |
| `ps eww` blocked or returns no env | Fail closed: return null. macOS permits this for owned processes (the only case here). |
| User selects an unauthenticated profile | Option is disabled in the dropdown to prevent selection. If forced via API, spawn succeeds and Claude prompts for auth on first run. |
| Two profiles map to the same `~/.claude-X` directory | Should not happen with ccm. If it does, first match wins in `detectProfileFromPid`. |

## Manual verification plan

No test suite exists in the repo. Verification is manual.

1. Spawn an agent under each of `sunae` and `line`; confirm via `tmux send-keys -t agent-foo 'echo $CCM_ACTIVE_PROFILE' Enter` followed by `tmux capture-pane`.
2. Start `claude` in a separate tmux session under each profile; confirm auto-discovery picks the right profile and renders the correct color.
3. Temporarily move `ccm` off PATH; confirm UI gracefully hides profile features and spawn still works.
4. Spawn an agent → wait until completed → respawn from the completed card; confirm profile is preserved.
5. Send a message to a running agent under the non-active profile; confirm the message routes correctly (no env crossover).

## Out of scope (deliberate YAGNI)

- Profile-aware label generation (the Haiku label call uses parent process env; acceptable to keep as-is).
- Profile-aware file uploads (files land in OS temp dir, not profile-specific).
- Per-profile session counts on the filter chips.
- Re-authentication flows.
