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

opencode reads skills from `~/.claude/skills` too, so `yarn install-skills` covers both. It puts MCP tools behind Code Mode, so a model must search for a tool before calling it; the skill gives the exact call to skip that. To list tools directly, set `"codemode": false` on the server in `~/.config/opencode/opencode.json`.

opencode shares one server between sessions, so `ITERM_SESSION_ID` is the pane that started the service, not the caller's. Pass `sessionId` explicitly (`list_sessions` marks the pane the server thinks is its own with `isSelf`).

Under Claude Code each session runs its own copy of the server in its pane, so the environment decides.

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
| `iterm-spawn` | Opens a shell pane beside you for a dev server or logs. Agent workers are not started here: they go to A-team (`ateam team adopt` from an opencode session, `ateam team start --spawn` for Claude Code and Codex). |

## Permissions

`create_session(s)`, `write_to_terminal`, `send_to_sessions`, `send_keys` and `close_sessions` ask by default. `read_terminal_output`, `list_sessions` and `wait_for_sessions` are read-only; allow them to keep a long run from stopping, for example in `~/.claude/settings.json`:

```json
{ "permissions": { "allow": [
  "mcp__iterm-mcp__list_sessions", "mcp__iterm-mcp__read_terminal_output", "mcp__iterm-mcp__wait_for_sessions"
] } }
```

Leave `close_sessions`, `close_window`, `send_to_sessions` and `send_keys` on ask.
