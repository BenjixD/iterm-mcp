# Tools

Every tool the server offers. Parameters and exact behavior are in the schemas in [`src/mcp/toolSchemas.ts`](../src/mcp/toolSchemas.ts); this page says what each group is for. Without `sessionId`, pane tools act on the pane the server runs in (`$ITERM_SESSION_ID`), else the frontmost window's active pane. Terms: a *pane* is one iTerm split, called a *session* by iTerm and in tool names; its `sessionId` is the bare iTerm id (no `w0t1p0:` prefix).

Agent workers, teams and tasks are not here: they moved to agent-teams (see the [README](../README.md#migrating-from-1x)).

## Terminal

| Tool | Use |
| --- | --- |
| `write_to_terminal` | Type a command into a pane and wait until it goes quiet (about 2 minutes at most; the command may still run). |
| `read_terminal_output` | Read the last N lines of a pane, blank runs collapsed. |
| `send_control_character`, `send_keys` | Send Ctrl-C and the like, or named keys (`Enter`, `Escape`, arrows...) without Return. |
| `send_to_sessions` | Type into several panes at once and press Return, without waiting. |
| `wait_for_sessions` | Returns when the panes stop changing (settle), or at the timeout. It says nothing about whether a command finished. `outputLines` > 0 returns the last lines of each pane; `returnWhen: "any"` returns on the first pane to settle and marks the others `interrupted`. Not in the schema: `settleSeconds` (default 3). |

Text and Return are typed 300 ms apart (`ITERM_MCP_SUBMIT_DELAY_MS`), because some CLIs treat a burst as a paste and a newline in a paste doesn't submit.

The server refuses to type into, or close, its own pane (`isSelf` in `list_sessions`). Under opencode one server is shared by all sessions, so `$ITERM_SESSION_ID` is the pane that started it, not the caller's: pass `sessionId` explicitly.

## Layout

| Tool | Use |
| --- | --- |
| `create_window` | Open a window with one pane; replies `{ windowId, sessionId, group? }`. `group` puts the pane in a [group](#pane-groups). |
| `close_window` | Close a window by `windowId` (from `list_sessions`) with all its panes, or a `group`'s panes. A window whose panes are all the group's closes whole; where other panes share the window (yours, say) only the group's panes close. Checked by the panes that are left, not by the window list: after a close iTerm can keep listing the window id, empty, for a while. |
| `create_session` | With `workers: N`, open N panes sized to fit in your tab: beside or below your pane, or, when the tab already holds such panes, added to them (`addTo` picks one). Splitting is the default; a new window opens only if the tab would get too cluttered (more than 6 panes, one under 60x10, or yours under 80x20) or with `layout: "window"`, and the reply says why. Without `workers`, split a pane into a `rows` x `columns` grid, or open a window or tab. `group` puts the new panes (not the pane that was split) in a [group](#pane-groups). `profile` is an iTerm profile name. |
| `create_sessions` | Several of those in one call. Listed only with `ITERM_MCP_ALL_TOOLS=1`. |
| `list_sessions` | All panes with window, tab and tty; yours is marked `isSelf` when known. `group`: only that group's panes, each shown with its group (reading groups costs one more Apple event per pane, so it is read only then). |
| `close_sessions` | Close panes and what runs in them. |

Clutter limits (read once by the server, and by each CLI run): `ITERM_MCP_MAX_WORKERS_PER_TAB` (6), `ITERM_MCP_MIN_WORKER_COLUMNS` (60), `ITERM_MCP_MIN_WORKER_ROWS` (10).

iTerm halves a pane on every split: grids of 1, 2 or 4 columns come out even, 3 come out 1/4, 1/4, 1/2 (*Window → Arrange Split Panes Evenly* fixes it).

### Pane groups

A group is a name that its panes carry, so they can be found and closed together. It is kept in an iTerm user variable on the pane (`user.itermMcpGroup`), not in a file: it survives a restart of this server and goes when the pane does. Opening into a group that already has panes joins their tab. Opening panes into one group is serialized across processes by a lock under `$ITERM_MCP_HOME/locks` (default `~/.iterm-mcp`).

## Command line

`build/index.js` with `pane` or `window` as its first argument is a CLI over the same code; with no arguments it is the MCP server. It works outside an iTerm pane too (it ignores `$ITERM_SESSION_ID`). agent-teams calls it as `node <iterm-mcp>/build/index.js pane ...`.

```sh
iterm-mcp pane open [--title <t>] [--group <g>] [--layout side|bottom|window] [--near <sessionId>] [--cwd <dir>] [--profile <p>] [--spawn] [--json] [-- <command...>]
iterm-mcp pane close <sessionId> [--json]
iterm-mcp pane focus <sessionId> [--json]
iterm-mcp pane list [--group <g>] [--json]
iterm-mcp window close (--group <g> | --window <id>) [--json]
```

`pane open` prints the new pane's `sessionId`. In a group that has panes it joins their tab; else it splits `--near`; else it opens a window. A pane titled `orchestrator` is refused unless `--spawn` (exit 1): in agent-teams the orchestrator is the user's own session, and no pane is made for it. Only `team start --spawn` passes the flag. Member panes are unaffected. Exit status: 0 done, 1 failed, 2 wrong usage.

`pane focus` activates iTerm and brings the pane's window and tab to the front and selects the pane (AppleScript `select`, `focusPaneScript`). It prints nothing, or `{"sessionId":...}` with `--json`. A pane that is not open is an error, unlike `pane close`: it prints `iterm-mcp: iTerm session not found: <id>` on stderr and exits 1. It is a CLI command only, with no MCP tool: it moves the user's focus, which is for a person's click (agent-teams' sidebar), not for a model to call. Tried by hand on windows in the current space; minimized and hotkey windows are not tested.

## What the tool list leaves out

The tool list and the server instructions are sent on every turn, so the descriptions hold only what a model needs to choose and call a tool (`yarn measure` shows the cost). Every tool accepts the parameters above although its schema may not list them. `create_sessions` is hidden (`RARE_TOOLS`) but the server accepts it either way.
