# iterm-mcp

[![CI](https://github.com/BenjixD/iterm-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/BenjixD/iterm-mcp/actions/workflows/ci.yml) [![MIT license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE.md) ![macOS + iTerm2](https://img.shields.io/badge/platform-macOS%20%2B%20iTerm2-lightgrey.svg)

**A thin shim over iTerm: open panes and windows, run commands, read output.**

iterm-mcp is an [MCP](https://modelcontextprotocol.io) server for Claude Code, opencode and other MCP clients, and a small command line over the same code. It does nothing but drive iTerm2: the agent (or a script) opens a pane, types into it, reads what it shows, and closes it. You watch the same panes and can type into any of them.

> **Orchestration moved to agent-teams.** Up to 1.x, iterm-mcp also launched worker agents, ran A2A tasks between them and managed projects and teams. That layer now lives in [agent-teams](https://github.com/BenjixD/agent-teams), a [Paseo](https://github.com/getpaseo/paseo) plugin, which calls this shim to give every worker a pane. For agent workers, teams and tasks use agent-teams: in an opencode session, ask for a team and the session itself becomes the orchestrator (`agent-teams team adopt`; the README there has the setup). The orchestrator never gets a pane here: the pane tools refuse a pane titled `orchestrator` unless the caller passes `spawn` (only `team start --spawn` does). [Migrating from 1.x](#migrating-from-1x) says what replaced each removed tool.

## Requirements

macOS with iTerm2, Node 20 or newer, and Yarn (`corepack enable`).

## Install

```sh
git clone https://github.com/BenjixD/iterm-mcp.git
cd iterm-mcp
corepack enable
yarn install && yarn build
yarn install-skills   # optional: the iterm-spawn skill (shell panes)
```

Register the server under the name `iterm-mcp`:

```sh
claude mcp add iterm-mcp --scope user -- node "$(pwd)/build/index.js"   # Claude Code
opencode mcp add iterm-mcp --global -- node "$(pwd)/build/index.js"     # opencode
```

Start a new session in an iTerm pane: running sessions don't see the new server. The first time it drives iTerm, macOS asks whether your terminal may control iTerm: allow it. More in [docs/clients.md](docs/clients.md).

## First example

In an iTerm pane running Claude Code or opencode:

> Spin up another terminal that runs the dev server and tails its logs so I can watch it.

The agent splits your pane, runs the command there, and tells you where it is. Other things to ask: "open a 2x2 grid: dev server, tests, logs", "what does the test pane say?".

## Tools

`create_session`, `create_sessions`, `create_window`, `close_window`, `list_sessions`, `write_to_terminal`, `send_to_sessions`, `send_keys`, `send_control_character`, `read_terminal_output`, `wait_for_sessions` and `close_sessions`. `tools/list` is about 4.4 kB, paid on every turn of every client. See [docs/tools.md](docs/tools.md).

## Command line

The same `build/index.js` is a CLI over the pane code, for scripts and other programs (agent-teams runs it) that open and close panes without a model in the loop. With no arguments it is the MCP server.

```sh
iterm-mcp pane open --title coder-1 --group my-project -- opencode --session ses_123   # prints the new pane's sessionId; a pane titled `orchestrator` is refused without --spawn
iterm-mcp pane list --group my-project --json
iterm-mcp pane close <sessionId>
iterm-mcp pane focus <sessionId>                         # brings its window and tab to the front; exit 1 if no such pane
iterm-mcp window close --group my-project
```

A *group* is a name that its panes carry, so they can be found and closed together. Run `iterm-mcp --help`, or see [Command line](docs/tools.md#command-line).

## Configuration

| Variable | Effect |
| --- | --- |
| `ITERM_MCP_ALL_TOOLS=1` | Also list `create_sessions`. |
| `ITERM_MCP_TRACE=<file>` | Log every tool call as a JSON line. |
| `ITERM_MCP_NO_INSTRUCTIONS=1` | Leave out the server instructions. |
| `ITERM_MCP_DRY_RUN=1` | Tool calls run nothing and say so (used by the routing check). |
| `ITERM_MCP_MAX_WORKERS_PER_TAB`, `ITERM_MCP_MIN_WORKER_COLUMNS`, `ITERM_MCP_MIN_WORKER_ROWS` | When a tab is too cluttered to split further (defaults 6, 60, 10). |
| `ITERM_MCP_SUBMIT_DELAY_MS` | Pause between typing text and pressing Return (default 300). |
| `ITERM_MCP_HOME` | Where the pane-group locks live (default `~/.iterm-mcp`). |

## Migrating from 1.x

2.0.0 removed everything that launched or coordinated agents. The state folder `~/.iterm-mcp` (projects, tasks, tokens) is no longer read; delete its `projects`, `tasks` and `a2a` folders when you have no live 1.x project (`locks/`, the pane-group locks, is still used).

| Removed in 2.0 | Use instead |
| --- | --- |
| `launch_agents`, `launch_agent` | agent-teams: `team start`, then the orchestrator's `launch_member`. For a bare pane with a shell command: `create_session` + `write_to_terminal`, or `iterm-mcp pane open -- <command>` |
| `relaunch_agent`, `set_agent_model` | agent-teams: a member's model comes from its charter entry at `launch_member`; a retired member comes back with `resume_member` |
| `create_project`, `set_project_context`, `list_projects`, `get_project`, `delete_project`, `add_session_to_project`, `remove_session_from_project` | agent-teams: `team start`, the charter (`approve_team`), `end_team`. Grouping panes stays here: the `group` argument and `iterm-mcp pane ... --group` |
| `task_send`, `task_get`, `task_list`, `task_update`, `task_reply`, `task_cancel`, `task_wait` | agent-teams task tools of the same names |
| `watch_project`, the `task.updated` and `worker.attention` events | agent-teams: `task_wait`, and notices to the orchestrator |
| `add_remote_agent`, `a2a_issue_token`, `a2a_revoke_token`, `a2a_list_tokens`, the `iterm-mcp-a2a` daemon | agent-teams (remote members) |
| `close_session` (no schema) | `close_sessions` |
| `close_sessions` removing a member's worktree | agent-teams: retiring a member removes its clean, pushed worktree |
| `wait_for_sessions` states (`working`, `idle`, `approval`, `exited`...), `waitThroughApprovals`, `newOnly` | Settle-time only: it returns when panes stop changing. Agent state comes from Paseo |
| `create_session` `workers` panes registered as worker panes | Still opens N grouped panes; it no longer knows about agents |
| Skills `iterm-fanout`, `iterm-project-status`, `iterm-project-teardown` | agent-teams skills. `iterm-spawn` stays, for shell panes only |
| `ITERM_MCP_AGENT_COMMAND`, `ITERM_MCP_WORKER_MODEL`, `ITERM_MCP_UNREAD_*`, `ITERM_MCP_HIDDEN_REMINDERS`, `ITERM_MCP_A2A_IDLE_MS` | none: those settings were for launched agents |

The full list is in [CHANGELOG.md](CHANGELOG.md).

## Learn more

[Tools](docs/tools.md) · [Client setup](docs/clients.md) · [Architecture](docs/architecture.md) · [Development](docs/development.md) · [agent-teams](https://github.com/BenjixD/agent-teams) (agents, teams, tasks) · [Paseo migration plan](docs/plans/paseo-migration.md) (history)

## Security

iterm-mcp doesn't judge the safety of commands: what an agent types into a pane runs with your permissions. Watch the panes.

## Contributing

Issues and pull requests are welcome. CI runs `yarn build`, `yarn typecheck` and `yarn test`. See [Development](docs/development.md).

## License

MIT. See [LICENSE.md](LICENSE.md).
