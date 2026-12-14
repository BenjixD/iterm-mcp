# iterm-mcp

[![CI](https://github.com/BenjixD/iterm-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/BenjixD/iterm-mcp/actions/workflows/ci.yml) [![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE.md) ![macOS + iTerm2](https://img.shields.io/badge/platform-macOS%20%2B%20iTerm2-lightgrey.svg)

**Run a team of AI coding agents in iTerm panes you can watch, steer and resume.**

iterm-mcp is an [MCP](https://modelcontextprotocol.io) server for Claude Code, opencode and other MCP clients. One agent, the orchestrator (the one you talk to), opens panes, starts worker agents (Claude Code or opencode) in them with a brief (their starting instructions), and hands them work as tasks in the [Agent2Agent (A2A)](https://a2a-protocol.org/v1.0.0/specification) protocol. You see every worker's screen and can type into any of them. The same server also lets a single agent run commands, read output and lay out windows, tabs and panes.

Why not built-in subagents? They are invisible, can't be steered, and end with their reply. Workers in panes can run for a long time, ask you questions, be corrected mid-task, and talk to each other.

![iterm-mcp demo (2x speed)](docs/demo.gif)

## Requirements

macOS with iTerm2, Node 20 or newer, Yarn (`corepack enable`), and Claude Code or opencode already installed.

## Install

```sh
git clone https://github.com/BenjixD/iterm-mcp.git
cd iterm-mcp
corepack enable
yarn install && yarn build
yarn install-skills   # optional but recommended: skills that teach agents the workflow (Claude Code and opencode both read them)
```

Still in the repo folder, register the server under the name `iterm-mcp`:

```sh
claude mcp add iterm-mcp --scope user -- node "$(pwd)/build/index.js"   # Claude Code
opencode mcp add iterm-mcp --global -- node "$(pwd)/build/index.js"     # opencode
```

Check with `claude mcp list` (or `opencode mcp list`), then start a new session in an iTerm pane: running sessions don't see the new server. The first time it drives iTerm, macOS asks whether your terminal may control iTerm: allow it. Claude Desktop, permissions and opencode details are in [docs/clients.md](docs/clients.md).

To uninstall: `claude mcp remove iterm-mcp --scope user`, `rm ~/.claude/skills/iterm-*`, `rm -rf ~/.iterm-mcp` (use `delete_project` on live projects first), and remove the entry from `~/.config/opencode/opencode.json` for opencode.

## First example

In an iTerm pane running Claude Code or opencode, ask in plain language:

> Start a worker beside me to add retries to the billing client.

The agent splits your pane, starts a worker with a brief and tells you what it did. Other things to ask:

* "Read `~/designs/billing-v2.md` and give each action item to its own worker." The orchestrator shows its plan first.
* "How are the billing-v2 workers doing?"
* "Open a 2x2 grid: dev server, tests, logs."

A worker that hits a permission or trust prompt waits for you to answer it in its pane.

## Core concepts

The full glossary is in [docs/architecture.md](docs/architecture.md).

* **Pane** (the tools call it a *session*): one iTerm split, identified by its `sessionId`.
* **Project**: a named team with a shared team file, `TEAM.md`, holding the goal, roster and working rules.
* **Orchestrator and workers**: the orchestrator is the agent that created the project; workers are the agents it launches in other panes. Each has a **label** and starts from a **brief**.
* **Task**: how work moves between members. Every assignment, question and result is a task with state and history, not text typed into a pane. A small background process (the daemon) stores tasks and keeps them as unread mail until the worker reads them. It points an idle worker at them with a short ids-only line (`[iterm-mcp] 2 tasks need you (T-7, T-9): task_list`), never typing into a working pane; remote A2A agents can join.
* **Skills**: `iterm-fanout`, `iterm-spawn`, `iterm-project-status` and `iterm-project-teardown` walk an agent through using all this.

## Configuration

| Variable | Effect |
| --- | --- |
| `ITERM_MCP_HOME` | State folder (default `~/.iterm-mcp`). |
| `ITERM_MCP_AGENT_COMMAND` | Worker CLI (default: the orchestrator's own, `claude` or `opencode`). |
| `ITERM_MCP_WORKER_MODEL` | Worker model (default Claude Sonnet 5.5). |
| `ITERM_MCP_ALL_TOOLS=1` | Also list the rarely used tools. |
| `ITERM_MCP_TRACE=<file>` | Log every tool call as a JSON line. |
| `ITERM_MCP_UNREAD_PUSHES`, `ITERM_MCP_UNREAD_SECS` | Unread tasks are reported to the orchestrator (`worker.attention` `unread`) after this many pointers (default 2) or seconds (default 600). |
| `ITERM_MCP_MAX_WORKERS_PER_TAB`, `ITERM_MCP_MIN_WORKER_COLUMNS`, `ITERM_MCP_MIN_WORKER_ROWS` | When a tab is too cluttered to split further and workers go to a new window: more than this many workers (default 6) or a worker pane under this size (default 60x10). |
| `ITERM_MCP_HIDDEN_REMINDERS=0` | Type every reminder into the pane, instead of giving Claude workers a Stop hook and opencode workers a hidden message. |
| `ITERM_MCP_A2A_IDLE_MS` | How long the daemon stays up with nothing to do, in ms (default 1800000, 30 min). `0` keeps it running. A value that is not a number of at least 0 is ignored. Set it where the MCP server is started; a running daemon keeps the value it started with. Whatever the setting, the daemon restarts itself when its build on disk changes (see [A2A tasks](docs/a2a.md)). |

## Command line

The same `build/index.js` is also a small CLI over the pane code, for scripts and other programs that open and close panes without a model in the loop. With no arguments it is the MCP server, as before.

```sh
iterm-mcp pane open --title coder-1 --group my-project -- opencode --session ses_123   # prints the new pane's sessionId
iterm-mcp pane list --group my-project --json
iterm-mcp pane close <sessionId>
iterm-mcp window close --group my-project
```

A *group* is a name (a project's) that its panes carry, so they can be found and closed together. Run `iterm-mcp --help`, or see [Command line](docs/tools.md#command-line).

## Learn more

* [Tools](docs/tools.md): every tool, the command line, and how agents are launched.
* [Client setup](docs/clients.md) · [A2A tasks](docs/a2a.md) · [Events](docs/events.md) · [Architecture](docs/architecture.md) · [Development](docs/development.md) · [Evals](evals/README.md)

## Security

iterm-mcp doesn't judge the safety of commands: workers run with your permissions and your agent CLI's normal permission prompts, and are never started in a mode that skips them unless you ask. Watch the panes and start small. The A2A daemon listens on loopback only, every member has its own token that changes on each launch, and remote agents need a token you issue ([details](docs/a2a.md#the-a2a-binding)).

## Contributing

Issues and pull requests are welcome. CI runs `yarn build`, `yarn typecheck` and `yarn test`. See [Development](docs/development.md).

## License

MIT. See [LICENSE.md](LICENSE.md).
