<div align="center">
  <img src="docs/assets/logo.svg" alt="iterm-mcp logo" width="120" />

  <h1>iterm-mcp</h1>
</div>

<p>
  <a href="https://github.com/BenjixD/iterm-mcp/actions/workflows/ci.yml"><img src="https://github.com/BenjixD/iterm-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE.md"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933.svg" alt="Node 20 or newer">
  <img src="https://img.shields.io/badge/platform-macOS%20%2B%20iTerm2-lightgrey.svg" alt="macOS and iTerm2">
</p>

[Tools](docs/tools.md) · [Client setup](docs/clients.md) · [A2A tasks](docs/a2a.md) · [Events](docs/events.md) · [Launching agents](docs/launching-agents.md) · [Development](docs/development.md) · [Evals](evals/README.md)

**iterm-mcp runs teams of AI coding agents in iTerm panes you can watch, steer and resume, coordinated through A2A tasks.**

It is a [Model Context Protocol](https://modelcontextprotocol.io) server for Claude Code, opencode, Claude Desktop and other MCP clients. An orchestrator agent opens panes, starts worker agents in them with a brief, hands them work as [A2A v1.0](https://a2a-protocol.org/v1.0.0/specification) tasks and follows their progress, while you see every worker's screen and can type into any of them. The same server also gives a single agent direct control of your terminal: run commands, read output and lay out windows, tabs and split panes.

> [!NOTE]
> **Scope:** iterm-mcp is an *orchestrator for visible agents*. It doesn't sandbox or evaluate commands: workers run with your user's permissions and your agent CLI's normal permission prompts. See [Security](#security).

## Overview

### Core: terminal control

Tools that let an agent work in any iTerm pane by session id.

*   **Run and read:** run a command and get back how many lines it produced, then read only the last few lines (cheap on tokens). Drive REPLs, send control characters and named keys.
*   **Layout:** open windows and tabs, split a pane into grids, list and close panes.
*   **Health checks:** watch several panes at once and see when each settles, and whether an agent is working, idle, waiting on a permission prompt or has exited.

### Teams: projects, workers and tasks

*   **Projects:** a named group of panes with a shared team file (`TEAM.md`) holding the goal, the roster and the working rules.
*   **Workers:** `launch_agents` opens panes and starts Claude Code or opencode workers with a brief, and can send each its first task, in one call.
*   **A2A tasks:** every assignment, question, answer and result is a task with state, history and artifacts, never text typed into a pane. A local daemon serves standard A2A JSON-RPC, so remote A2A agents can join the team.
*   **Events:** `task.updated` and `worker.attention` push to opencode automations, so an orchestrator is woken only when it has to act.
*   **Skills:** `iterm-fanout`, `iterm-spawn`, `iterm-project-status` and `iterm-project-teardown` turn a plan into workers and walk an agent through running them.

## Architecture

Every agent client runs its own `iterm-mcp` server over stdio, which drives iTerm through AppleScript. Task tools call one shared A2A daemon on loopback, the only writer of tasks and events, which nudges assignees' panes and watches pane health. State lives in `~/.iterm-mcp`.

![iterm-mcp architecture](docs/architecture.svg)

## Installation

Requires **macOS with iTerm2** and **Node 20 or newer**.

```sh
git clone https://github.com/BenjixD/iterm-mcp.git
cd iterm-mcp
yarn install
yarn build
yarn install-skills   # symlinks the skills into ~/.claude/skills (Claude Code and opencode)
```

Then register `build/index.js` with your client under the name `iterm-mcp`:

```sh
# Claude Code
claude mcp add iterm-mcp --scope user -- node /absolute/path/to/iterm-mcp/build/index.js

# opencode
opencode mcp add iterm-mcp --global -- node /absolute/path/to/iterm-mcp/build/index.js
```

For Claude Desktop, permissions for long runs, and how opencode's shared server finds the calling pane, see [Client setup](docs/clients.md).

### Verify installation

```sh
claude mcp list        # or: opencode mcp list
```

`iterm-mcp` should show as connected. The first time it drives iTerm, macOS asks whether your terminal (or Claude Desktop) may control iTerm: allow it. You can change this later in System Settings → Privacy & Security → Automation.

### Uninstallation

Close any projects first (ask your agent to tear them down, or use `delete_project`), then:

```sh
claude mcp remove iterm-mcp --scope user   # Claude Code
rm ~/.claude/skills/iterm-*                # the skill symlinks
rm -rf ~/.iterm-mcp                        # projects, tasks, events, tokens
```

For opencode, delete the `iterm-mcp` entry from `~/.config/opencode/opencode.json`.

## Getting Started

With the server and skills installed, ask your agent in plain language:

*   "Read `~/designs/billing-v2.md` and fan the action items out to workers." (`iterm-fanout`)
*   "Start a worker beside me to add retries to the billing client." (`iterm-spawn`)
*   "How are the billing-v2 workers doing?" (`iterm-project-status`)
*   "Open a 2x2 grid: dev server top-left, tests in watch mode top-right, logs along the bottom."

For a fan-out, the orchestrator shows you its plan first, then opens the worker panes beside yours and starts the workers. A worker that hits a permission or trust prompt waits for you to answer it in its pane. Watch the team in the panes, or follow `~/.iterm-mcp/projects/<id>/a2a-log.md`.

The full tool list is in [docs/tools.md](docs/tools.md).

## Configuration

| Variable | Effect |
| --- | --- |
| `ITERM_MCP_HOME` | State folder (default `~/.iterm-mcp`). |
| `ITERM_MCP_AGENT_COMMAND` | Worker CLI (default: the orchestrator's own, `claude` or `opencode`). |
| `ITERM_MCP_WORKER_MODEL` | Worker model (default Claude Sonnet 5.5). |
| `ITERM_MCP_ALL_TOOLS=1` | Also list the rarely used tools (`watch_project`, remote-agent and token tools). |
| `ITERM_MCP_A2A_PORT` | Port for the A2A daemon (default: a free loopback port). |
| `ITERM_MCP_SUBMIT_DELAY_MS` | Delay between typed text and Return (default 300). |
| `ITERM_MCP_NO_INSTRUCTIONS=1` | Leave out the server's routing instructions. |
| `ITERM_MCP_TRACE=<file>` | Log every tool call as a JSON line. |

How the worker CLI and model are chosen and checked: [Launching agents](docs/launching-agents.md).

## Motivation

Built-in subagents are invisible: they run inside one conversation, you can't watch or steer them, and their work ends with their reply. Plenty of agent work doesn't fit that shape:

*   **Parallel features and refactors** that run for a long time and write code in their own worktrees.
*   **Work you want to steer:** follow along, correct a worker mid-task, or pick a session up later.
*   **Agents that interact over several rounds:** reviews, debates, games, handoffs between workers.
*   **Work that needs a human:** permission prompts, design questions, credentials.

iTerm already gives each agent a real terminal you can see. iterm-mcp adds the missing parts: layout, launching, a shared team context and a structured task channel, so a team of agents is as easy to drive as one.

## Design Principles

*   **Visible by default:** every worker is a full agent session in a pane you can read and type into. Screens are for people; reading a pane is only a health check.
*   **Structured coordination:** work moves as A2A tasks with states and history, not as text typed into terminals, so nothing is lost to scrollback or a half-typed prompt.
*   **Cheap on tokens:** a small tool list, short replies, tail-only reads, and events that wake an orchestrator only when it must act. `yarn measure` tracks the cost.
*   **Same tools for every CLI:** Claude Code and opencode, as orchestrator or worker, in mixed teams.
*   **Standard protocols:** MCP for tools, A2A for tasks, MCP Events for push.

## Security

*   iterm-mcp makes no attempt to evaluate the safety of commands. Models can behave unexpectedly: watch the panes, start with small tasks, and interrupt when needed.
*   Workers start in your normal permission mode, never one that skips prompts unless you ask for it.
*   The A2A daemon listens on loopback only. Every member has its own bearer token, rotated on each launch. Remote agents need a token you issue. Credentials for remote agents are kept in the macOS Keychain. Details: [A2A tasks](docs/a2a.md) and [docs/a2a-local.md](docs/a2a-local.md#tokens).

## Contributing

Issues and pull requests are welcome. Build, test and type-check before opening a PR (CI runs all three on macOS):

```sh
yarn build && yarn test && yarn typecheck
```

Changes to tools, replies or skills should keep `yarn measure` from growing. End-to-end evals drive real panes. Evals, debugging with the MCP Inspector and the remaining environment variables are covered in [Development](docs/development.md).

## License

MIT. See [LICENSE.md](LICENSE.md).
