---
name: iterm-spawn
description: Open a plain shell pane in iTerm for a dev server, log tail or other long-running command the user can watch. Shell panes only. An agent worker (Claude Code or opencode doing a task) is not started here; it goes to A-team (`ateam team start`).
argument-hint: "[command] [directory]"
allowed-tools: mcp__iterm-mcp__create_session mcp__iterm-mcp__list_sessions mcp__iterm-mcp__write_to_terminal mcp__iterm-mcp__send_control_character mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__close_sessions
---

# Open a shell pane

In opencode with Code Mode, call tools inside `execute` as
`await tools["iterm-mcp"].<tool>({ ... })`; batch independent calls in one `execute`.

For a pane that runs a command: a dev server, a log tail, a watcher. Not for an
agent worker: if the user wants another session, helper or agent to do a task,
use A-team (`ateam team start`) instead. Don't start an agent CLI in a pane here.

1. **Work out the command and directory** from `$ARGUMENTS` and the
   conversation (ask if the directory is unclear).
2. **Open the pane:** `create_session` with `workers: 1`. It splits your own
   pane's tab; pass `location: "tab"` or `"window"` for a separate one. In
   opencode pass `sessionId` (your pane, `isSelf` in `list_sessions`), not
   `$ITERM_SESSION_ID`: under opencode that is the service's pane.
3. **Run it:** `write_to_terminal` with `sessionId` set to the new pane:
   `cd <dir> && <command>`. Never type into your own pane.
4. **Check it came up:** `wait_for_sessions` (`timeoutSeconds: 30`,
   `outputLines: 10`) then read the output. It returns when the pane goes
   quiet, which says nothing about whether the command succeeded: read the
   text for the "listening on" line or the error.
5. **Report** the pane id, where it is, and what runs in it. To stop it later:
   `send_control_character` with `C` (the pane runs on until you do), or `close_sessions` once the user agrees.
