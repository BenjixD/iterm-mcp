# Changelog

## Unreleased

- With iTerm closed, every command and tool now fails with `iTerm is not running: open iTerm and try again` and is not retried. Before, the error was the first 400 characters of the AppleScript (a `syntax error (-2741)` or `Can't get application "iTerm2" (-1728)`, which hide the cause) and the call was retried three times. AppleScript finds "iTerm2" only while the app runs, so a closed iTerm is never launched by these commands.
- `pane focus <sessionId> [--json]` (and `PaneGroups.focusPane`, `SessionManager.focusSession`) brings the window and tab that hold a pane to the front and selects the pane, with AppleScript `select`. A pane that is not open is an error (`iTerm session not found`, exit 1). CLI only, no MCP tool.
- `pane open` (and `PaneGroups.open`) refuses a pane titled `orchestrator` unless `--spawn` (`spawn: true`) is given. The orchestrator of an agent-teams team is the user's own session and never gets a pane; only `team start --spawn` passes the flag. Other titles are unaffected.
- `pane close` is more robust: a close that errors as the pane goes (or leaves it listed while its program shuts down) is checked against the pane list and retried up to three times, and succeeds once the pane is gone. A pane that is already gone still succeeds.

## 2.0.0

iterm-mcp is a thin iTerm shim again. Everything that launched or coordinated agents moved to [agent-teams](https://github.com/BenjixD/agent-teams), a [Paseo](https://github.com/getpaseo/paseo) plugin that calls this shim for panes. Last 1.x release: `v1.2.6`.

### What stays

`create_session`, `create_sessions`, `create_window`, `close_window`, `list_sessions`, `write_to_terminal`, `send_to_sessions`, `send_keys`, `send_control_character`, `read_terminal_output`, `wait_for_sessions` (settle-time only) and `close_sessions`; pane groups; the command line (`iterm-mcp pane open|close|list`, `window close --group|--window`), unchanged; the `iterm-spawn` skill (shell panes only); `ITERM_MCP_DRY_RUN`, `ITERM_MCP_TRACE`, `ITERM_MCP_ALL_TOOLS`, `ITERM_MCP_NO_INSTRUCTIONS`; `yarn measure`.

### Removed tools

| Removed | Replaced by |
| --- | --- |
| `launch_agents`, `launch_agent` | agent-teams `team start` and the orchestrator's `launch_member`; for a bare shell pane `create_session` + `write_to_terminal`, or `iterm-mcp pane open -- <command>` |
| `relaunch_agent`, `set_agent_model` | agent-teams: the charter's model at `launch_member`, `resume_member` for a retired member |
| `create_project`, `set_project_context`, `list_projects`, `get_project`, `delete_project`, `add_session_to_project`, `remove_session_from_project` | agent-teams `team start`, the charter (`approve_team`), `end_team`; pane grouping stays here as `group` |
| `task_send`, `task_get`, `task_list`, `task_update`, `task_reply`, `task_cancel`, `task_wait` | agent-teams task tools of the same names |
| `watch_project`, the `task.updated` and `worker.attention` events | agent-teams `task_wait` and notices to the orchestrator |
| `add_remote_agent`, `a2a_issue_token`, `a2a_revoke_token`, `a2a_list_tokens`, the `iterm-mcp-a2a` binary and daemon | agent-teams (remote members) |
| `close_session` (a handler with no schema) | `close_sessions` |

The tool list drops from 27 tools (14,519 B) to 11 (about 4,400 B). `send_control_character` is now listed by default because `iterm-spawn` uses it; `create_sessions` stays hidden unless `ITERM_MCP_ALL_TOOLS=1`.

### Changed tools

- `wait_for_sessions` returns when panes settle (stop changing) or at the timeout. Agent states, approval detection (`needsApproval`, `waitThroughApprovals`, `returnOnApproval`, `maxApprovalWaitSeconds`) and `newOnly` are gone. Its `outputLines`, `returnWhen`, `settleSeconds` and `timeoutSeconds` stay.
- `close_sessions` only closes panes; it no longer removes a member's git worktree.
- `list_sessions` has no `projectId` filter and no `label`/`projectId` fields; `group` and `isSelf` stay. `isSelf` comes from `$ITERM_SESSION_ID` only (no per-caller guessing under opencode's shared server: pass `sessionId`).
- `write_to_terminal`, `send_to_sessions` and `read_terminal_output` no longer know about agent UIs: no refusal to type into an exited agent, no "possibly unsent" flag, no opencode screen cropping or chrome stripping. They still refuse to type into the server's own pane.
- `create_session` `workers: N` still opens N grouped panes in your tab; they are no longer registered as workers of a project.
- Server instructions are one line and point agent work to agent-teams.

### Removed elsewhere

- Skills `iterm-fanout`, `iterm-project-status`, `iterm-project-teardown` (agent-teams has replacements); `iterm-spawn` is rewritten for shell panes only.
- `templates/`, the `iterm-mcp-a2a` bin, the Stop hook, the task daemon, the `~/.iterm-mcp` project, task and token state (now only pane-group locks), `zod`, and the end-to-end and guess-game evals. The routing eval keeps `dev-server` and the negative controls.
- Environment variables `ITERM_MCP_AGENT_COMMAND`, `ITERM_MCP_WORKER_MODEL`, `ITERM_MCP_UNREAD_PUSHES`, `ITERM_MCP_UNREAD_SECS`, `ITERM_MCP_HIDDEN_REMINDERS`, `ITERM_MCP_A2A_IDLE_MS`.
- Docs for A2A, events and team templates (see git history at `v1.2.6`).

### Migrating

Delete `~/.iterm-mcp/projects`, `tasks` and `a2a` when no 1.x project is live. Install agent-teams for agent workers. See the [README](README.md#migrating-from-1x).
