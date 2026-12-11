# Client setup

Build the server first (see the [README](../README.md#install)). Register it under the name `iterm-mcp`: the skills call its tools by that name.

## Claude Code

```sh
claude mcp add iterm-mcp --scope user -- node /absolute/path/to/iterm-mcp/build/index.js
```

`--scope user` makes it available in every project; `--scope project` writes a `.mcp.json` you can commit. Check with `claude mcp list` or `/mcp`. Remove with `claude mcp remove iterm-mcp --scope user`.

## opencode

```sh
opencode mcp add iterm-mcp --global -- node /absolute/path/to/iterm-mcp/build/index.js
opencode mcp list
```

opencode reads skills from `~/.claude/skills` too, so `yarn install-skills` covers both. It puts MCP tools behind Code Mode, so a model must search for a tool before calling it; the skills give the exact call to skip that. To list tools directly, set `"codemode": false` on the server in `~/.config/opencode/opencode.json`.

opencode shares one server between sessions, so `ITERM_SESSION_ID` can't say which pane is calling. The server works it out per call from the session id opencode sends, in this order:

1. The registry: agents it launched (started with `opencode --session <id>`) and orchestrators that confirmed their pane by passing `orchestratorSessionId` to `create_project` (the skills do this).
2. The one pane titled `OC | <session title>`.
3. The focused pane, as a short-lived guess that is never saved.

A layout is planned only against a pane known to be the caller's: one of the three above, or an `orchestratorSessionId` / `sessionId` that passes the same check as in `create_project`. If none is known the tool fails and says how to pass it (`list_sessions` marks yours `isSelf`), rather than measuring the environment's pane or the frontmost window; `$ITERM_SESSION_ID` in an opencode shell is the service's pane. The result says which pane it was planned against and its size. A new window, when one is needed, is sized like the orchestrator's window.

Under Claude Code each session runs its own copy of the server in its pane, so the environment decides. Teams can mix both CLIs.

## Claude Desktop

Add this to `~/Library/Application Support/Claude/claude_desktop_config.json` and restart:

```json
{ "mcpServers": { "iterm-mcp": { "command": "node", "args": ["/absolute/path/to/iterm-mcp/build/index.js"] } } }
```

Outside iTerm there is no calling pane, so `create_session` splits the focused one.

## Skills

`yarn install-skills` links the skills in `skills/` into `~/.claude/skills`, so `git pull` keeps them current.

| Skill | What it does |
| --- | --- |
| `iterm-fanout` | Turns a design doc or plan into parallel workers: shows you the plan, creates a project, opens the panes, launches the workers and assigns each a task. |
| `iterm-spawn` | Starts one agent (or a shell) beside you for a single task. |
| `iterm-project-status` | Reports which workers are working, done, blocked or waiting on you; gives them new tasks; offers to close finished ones. |
| `iterm-project-teardown` | Checks for busy workers and unsaved work, asks you, then closes the panes and deletes the project. |

## Permissions

The skills pre-approve only read-only and task tools; `create_session(s)`, `launch_agents`, `write_to_terminal`, `send_to_sessions` and `close_sessions` still ask. To keep a long run from stopping at its own prompts, allow the tools an orchestrator loops on, for example in `~/.claude/settings.json`:

```json
{ "permissions": { "allow": [
  "mcp__iterm-mcp__wait_for_sessions", "mcp__iterm-mcp__read_terminal_output", "mcp__iterm-mcp__get_project",
  "mcp__iterm-mcp__task_send", "mcp__iterm-mcp__task_wait", "mcp__iterm-mcp__task_reply"
] } }
```

Leave `close_sessions`, `send_to_sessions` and `send_keys` on ask. Workers start in your normal permission mode and may stop at Claude Code's "trust this folder" prompt, which you answer in their pane.
