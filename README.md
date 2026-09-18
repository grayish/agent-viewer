# Agent Viewer

A kanban board for managing multiple AI coding agents — Claude Code and OpenAI Codex CLI — running in tmux sessions. Spawn, monitor, resume, and interact with agents from a single web UI, each under the account/profile you choose.

<img width="1466" height="725" alt="Screenshot 2026-02-09 at 14 54 21" src="https://github.com/user-attachments/assets/cd31b988-f649-4e92-9844-7a1ece9aa634" />

Manage your agents from your mobile phone with Tailscale

![IMG_7782](https://github.com/user-attachments/assets/c7298d61-dd37-4d0f-8b0a-d9d1f0231782)


## Prerequisites

- [Node.js](https://nodejs.org/) (v18+)
- [tmux](https://github.com/tmux/tmux)
- [Claude CLI](https://docs.anthropic.com/en/docs/claude-code) (`claude` command available in your PATH) and/or [Codex CLI](https://github.com/openai/codex) (`codex`)
- Optional: [ccm](https://github.com/grayish/ccmulti) ≥ 0.4 to run agents under different Claude/Codex profiles (accounts)

### Install prerequisites (macOS)

```bash
brew install node tmux
npm install -g @anthropic-ai/claude-code   # Claude Code
npm install -g @openai/codex               # Codex CLI (optional)
```

## Setup

```bash
git clone <repo-url> && cd agent-viewer
npm install
```

The project `.npmrc` pins the public npm registry, so installs work the same on any network.

## Usage

```bash
npm start
```

Open http://localhost:4200 in your browser.

### Configuration

| Variable | Default     | Description              |
|----------|-------------|--------------------------|
| `PORT`   | `4200`      | Server port              |
| `HOST`   | `0.0.0.0`   | Bind address (`localhost` to keep it local) |
| `AGENT_VIEWER_CLAUDE_FLAGS` | `--chrome --dangerously-skip-permissions` | Flags appended to `claude` when spawning |
| `AGENT_VIEWER_CLAUDE_RESUME_FLAGS` | `--dangerously-skip-permissions` | Flags appended to `claude --resume` / `--continue` |
| `AGENT_VIEWER_CODEX_FLAGS` | `--dangerously-bypass-approvals-and-sandbox` | Flags appended to `codex` (spawn and resume) |
| `CLAUDE_CONFIG_DIR` / `CODEX_HOME` | tool default | Config dir used when no ccm profile is selected (history is read from here too) |

Example:

```bash
HOST=0.0.0.0 PORT=3000 npm start
```

## Remote Access via Tailscale

You can access Agent Viewer from your phone (or any device) by using [Tailscale](https://tailscale.com/).

### 1. Install Tailscale on your Mac

```bash
brew install tailscale
```

Or download from [tailscale.com/download](https://tailscale.com/download).

### 2. Install Tailscale on your phone

Download the Tailscale app from the [App Store](https://apps.apple.com/app/tailscale/id1470499037) or [Google Play](https://play.google.com/store/apps/details?id=com.tailscale.ipn). Sign in with the same account.

### 3. Start the server

```bash
npm start
```

The server binds to `0.0.0.0` by default, so it's already accessible on all network interfaces including Tailscale.

### 4. Open on your phone

Find your Mac's Tailscale IP (shown in the Tailscale app or via `tailscale ip`), then visit:

```
http://<tailscale-ip>:4200
```

If you have [MagicDNS](https://tailscale.com/kb/1081/magicdns) enabled, you can use your machine name instead:

```
http://<machine-name>:4200
```

## Features

- **Spawn agents** — Click `[+ SPAWN]` or press `N`, pick a tool (`✱ Claude` / `⬢ Codex`), a profile and a model, enter a project path and prompt. Each agent launches in its own tmux session running `claude` or `codex`.
- **Profiles** — With [ccm](https://github.com/grayish/ccmulti) installed, every agent runs under the Claude or Codex profile you pick; cards show a colored profile badge and the filter bar narrows the board to one profile.
- **Session history** — Click `[HISTORY]` or press `H` to browse past Claude and Codex sessions per profile (title, project, prompt count, age) and reopen any of them as a new agent with `claude --resume` / `codex resume`.
- **Kanban columns** — Agents are sorted into Running, Idle, and Completed columns based on their state.
- **Auto-discovery** — Existing tmux sessions running Claude or Codex are automatically detected and added to the board, with their tool and profile.
- **Live output** — Click `VIEW OUTPUT` to see the full terminal output with ANSI color rendering.
- **Send messages** — Type in the prompt field on any card and press `Ctrl+Enter` to send follow-up messages to an agent.
- **File uploads** — Drag and drop files onto a card or click `FILE` to send files to an agent.
- **Resume / Re-spawn** — Completed agents can be resumed (the exact session the viewer started, once its id is known from the tool's history log) or re-spawned with a new prompt from the same project directory.
- **Attach** — Click `ATTACH` to copy the `tmux attach` command for direct terminal access.
