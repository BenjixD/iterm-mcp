---
name: iterm-fanout
description: Start several agent workers (Claude Code or opencode, matching yours) as separate conversations in iTerm panes the user can watch, type to, and resume later, grouped into one project. Use when the user wants several other sessions, agents, workers or players to do something themselves, in parallel or interacting (a plan's action items, features built in parallel, competing approaches, a game or debate between agents), or asks to fan out, parallelize, split up or kick off work. Prefer this over built-in subagents whenever the user may want to follow, steer or continue the workers. Not for agents that only search, read or summarise and report back to you: use subagents for those. For one worker, use iterm-spawn.
argument-hint: "[path to design doc] [max workers]"
allowed-tools: mcp__iterm-mcp__create_project mcp__iterm-mcp__set_project_context mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__watch_project mcp__iterm-mcp__add_session_to_project mcp__iterm-mcp__task_send mcp__iterm-mcp__task_wait mcp__iterm-mcp__task_reply mcp__iterm-mcp__task_get
---

# Fan out a plan into parallel iTerm workers

In opencode with Code Mode, these tools live under `tools["iterm-mcp"]`: call
them inside `execute` as `await tools["iterm-mcp"].<tool>({ ... })`, with the
arguments this skill gives. You don't need to `search` for them first. Do
several calls in one `execute` when they don't depend on each other's
results.

You are the **orchestrator**. You turn a plan into a small team of agent
workers, each running in its own iTerm pane, grouped into one project. Workers
run the same agent CLI you do (Claude Code or opencode); `launch_agents` picks
it, so leave `command` out. The user
will watch and steer the workers directly, so your job is a clean start: the
right split, a good brief for each worker, and a clear map of who is where.

This skill uses the `iterm-mcp` MCP server tools: `create_project`,
`create_session` / `create_sessions`, `launch_agents`, `wait_for_sessions`,
`get_project`, `add_session_to_project`, `close_sessions`. Prefer the batch
tools: one call for all workers, not one call per worker. To talk to several workers at once
later, use `send_to_sessions` plus `wait_for_sessions` (see
`iterm-project-status`).

## When to stop and ask

Keep the work moving. Stop and ask the user only:

1. To approve the plan, before opening panes.
2. Before closing panes or deleting the project.
3. When a worker needs a decision you can't make from the design doc or the
   user's instructions.
4. When something goes wrong that you can't fix: a tool error that persists,
   or a worker clearly off track.

Everything else, do without asking: launching once the plan is approved,
waiting, waiting again after a timeout, reading panes, answering a worker's
question from the design doc, and sending the next step the plan already
calls for. Don't end a turn with "Should I continue?", "Want me to keep
waiting?" or "Let me know when…". If you're waiting on the user (for
example to answer an approval prompt in a worker's pane), say in one line
what you're waiting for and keep watching.

## 1. Gather the plan

- Find the source: a design doc path from `$ARGUMENTS`, a doc you just wrote in
  this conversation, or ask the user. Read it fully.
- For every action item, note: the repo (absolute path) it touches, what "done"
  means, what it depends on, and which files or interfaces it shares with other
  items.
- If a repo path is unknown, ask. Don't guess paths.

## 2. Decide the workers

Workers are fewer than action items. Group items so each worker can run without
waiting on another:

- **Merge** items that depend on each other in sequence, or that edit the same
  files or module, into one worker. The worker does them in order.
- **Keep separate** items in different repos, or in clearly separate parts of a
  repo, that only share a contract you can write down (an API shape, a schema,
  a function signature).
- **Defer** items that cannot start until another worker finishes. List them as
  follow-ups rather than launching an idle worker.
- **Cap concurrency.** Default to at most **6** workers unless the user gave a
  number (second argument in `$ARGUMENTS`). The user has to be able to follow
  them all. The hard limit is 12 per window.
- **Not worth a worker.** If the whole plan is one small edit, say so and offer
  to do it yourself instead.

The server lays out the panes: `create_session` with `workers: W` keeps your
pane as the larger part and groups the workers beside it (up to about 4),
below it (about 5-6), or in a new window when they wouldn't be readable in
yours. It reads your pane's size, so you don't pick a grid. Count a spare pane
the user wants (logs, a dev server, their own shell) in `W`. Pass `layout`
(`side`, `bottom`, `window`) only if the user asked for a placement.

## 3. Confirm with the user

Before opening anything, show a short table and wait for a yes:

| Pane | Label | Repo | Action items | Depends on / shares |
| --- | --- | --- | --- | --- |

List only workers in the table (not your own pane). Also list deferred items and the permission mode the workers will
start in (default: the user's normal mode; never `bypassPermissions` or
`--dangerously-skip-permissions` unless the user explicitly asks for it).
Adjust if they push back.

## 4. Create the project and the panes

0. Your own pane: in Claude Code the server already knows it, so skip this.
   In opencode, run `echo $ITERM_SESSION_ID` once (the part after the colon)
   and pass it as `orchestratorSessionId` and `sessionId` below; if you
   can't run shell commands, leave them out and the server works it out.
   Don't call `list_sessions` to find yourself.
1. `create_project` with a clear `name`, a one-line `description`,
   `orchestratorSessionId` (step 0), `designDoc` set to the doc's absolute path, and `context`: the general
   context every worker should share. Include the goal, key decisions,
   conventions, shared contracts (APIs, schemas, signatures), and the
   order of work across workers. The server writes it to the project's team
   file (`TEAM.md`), together with a roster of every member and their role,
   which it keeps up to date as workers join or leave. Use
   `set_project_context` to change the context later, and tell the workers
   to re-read the file when you do.
2. `create_session` with `workers: W` (and `sessionId` from step 0, if any). It
   returns only the worker panes, in order; assign them to workers in that
   order. Your own pane is never in the list: never launch or type into it.
3. Write every brief first (section 5), then start all workers with **one**
   `launch_agents` call, one entry per worker:
   - `sessionId`: its pane
   - `workingDirectory`: the repo root
   - `label`: short kebab-case name, e.g. `api-auth`
   - `role`: one line on what it owns, e.g. "Owns the auth API in
     billing-service". It appears in the team file's roster.
   - `projectId`: the project id
   - `prompt`: the brief (template below)
   - `extraArgs`: only if the user picked a permission mode, e.g.
     `--permission-mode plan`. Workers that will run setup commands (installs,
     builds, cleanups in their own worktree) stop at a permission prompt for
     each one, and only the user can answer those; for such work, suggest a
     permission mode to the user up front rather than discovering it later.
   - `model`: leave it out. Workers run Claude Sonnet 5.5 by default; set it
     only if the user asked for a different model (e.g. `claude-opus-5-5`).

   If every worker gets the same brief, write it once to a file and pass
   `promptFile` instead of `prompt` in each entry, so the copies can't differ.
   A shared brief must still tell each worker who it is: write `{{label}}`
   where its name goes ("You are {{label}}"). Each worker gets its own copy
   with that filled in. `{{projectName}}`, `{{projectId}}`,
   `{{workingDirectory}}` and `{{sessionId}}` work the same way.
   They start concurrently. Labels must be unique within the project. If some
   entries fail, fix those and send just them again. An entry with
   `launched: true` is different: the agent is running and registered but
   can't work (`state` `model-unavailable` or `unsent`, reason in `error`).
   Don't launch it again; `relaunch_agent` with its `sessionId` (and, for
   `model-unavailable`, a `model` the error or `opencode models` in that
   directory lists).
4. Spare panes: `add_session_to_project` with `kind: "shell"` and a label.

## 5. Write each brief

Each brief, plus the team file it points to, is the worker's whole starting
context: it cannot see this conversation. The team file already tells every
worker who is talking to it, how to send you requests, the working
conventions (branches, commits, tests, short replies) and the STATUS line, so
don't repeat any of that. Put what every worker needs in the project
`context` (once), and only what is specific to this worker in its brief.
`{{label}}`, `{{role}}` and `{{teamFile}}` are filled in per worker, so
when the briefs differ only by name, write one `promptFile` for all. Shape:

```markdown
You are {{label}} on <project name>: {{role}}. Read {{teamFile}} first.

## Task
<the action item(s) this worker owns, in order, each with what "done" means>

## Context
<only what this worker needs beyond the team file: its part of the design,
interfaces it implements or calls, constraints. Design doc: <absolute path>>

## Where
Work only in <repo path> <and these directories>.
```

Before launching, check every shell command a brief tells workers to run
exists on this machine (`command -v <name>`). macOS lacks several GNU tools
(`shuf`, `timeout`, `sha256sum`) and its `sed`/`date` take different flags.
Name the macOS-safe command in the brief (e.g. `jot -r 1 1 10`, `shasum -a
256`) rather than leaving workers to improvise.

## 6. Check they started

Call `wait_for_sessions` once with every worker's session id,
`timeoutSeconds: 60` and `outputLines: 15`. It watches all panes at once, and
returns early if any worker stops at an approval prompt (`needsApproval`):
a permission request, or "Do you trust the files in this folder?".

If one does, don't answer it and don't ask whether to continue. Tell the user
in one line per pane which pane (row, column, label) and what it asks. Don't
block waiting for the answer: the watching set up in step 7 reports it. Claude Code remembers a trusted
folder, so the trust prompt only appears the first time workers start in a
given directory. opencode has no trust prompt; its permission requests show
"Permission required" with "Allow once / Always allow / Reject".

## 7. Hand over, then watch

Give the user:

- The project id, and that the workers are in this window around your pane
  (or in which new window).
- A table of pane position (row, column), label, repo, task, and session id.
- Deferred items and which worker they wait on.

Then, unless the user said they'll drive alone, set up watching as
"Watching a project" in `iterm-project-status` says. In opencode that means
event automations (`worker.attention`, `worker.done`) plus a 10-minute
safety-net timer, and then ending your turn, so you stay free for the user
and are woken only when a worker needs you. Never sit in a watch loop: no
tool call should wait more than about 60 seconds. Don't stop after the
hand-over to ask whether to keep going.

Before reading worker panes, see "Reading agent panes" in
`iterm-project-status` (scrolled panes, and grey suggestions that look like
typed input). Close finished workers only after the user says yes.

## When A2A is on (task_* tools are listed)

The launch and the briefs stay as above; the work after that moves from the
screen to tasks. If no `task_*` tools are listed, ignore this section.

- Assign each piece of work (the first one too, if the brief only points at
  the team file) with `task_send` (`to`: a label or an array of labels,
  `message`), not `send_to_sessions`. Each worker gets a `T-n` nudge and
  reports with `task_update`.
- Watch with `task_wait` (Claude Code; a round of at most 60 s, then call it
  again with the returned `cursor`), or `task.updated` event automations plus
  `worker.attention` (opencode; see "When A2A is on" in `iterm-project-status`).
  A worker stuck at a prompt can't update its task, so the screen-based
  health check still applies.
- Answer a worker in `input-required` with `task_reply`; `task_get` shows the
  full task.
- Offer a team-log pane (count it in `W`): in a spare pane run
  `touch <log> && tail -f <log>` with `write_to_terminal`, where `<log>` is
  `~/.iterm-mcp/projects/<id>/a2a-log.md` (under `$ITERM_MCP_HOME` if set),
  then `add_session_to_project` with `kind: "shell"` and `label: "a2a-log"`.
