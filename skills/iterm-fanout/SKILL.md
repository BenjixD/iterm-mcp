---
name: iterm-fanout
description: Turn a design doc or plan with several action items into parallel agent workers (Claude Code or opencode, matching yours), each in its own iTerm pane with a starting brief, grouped into an iTerm project the user can drive alongside you. Use when the user asks to fan out, parallelize, split up, or "kick off" work from a plan across one or more repos, or to open terminals/agents for each task.
argument-hint: "[path to design doc] [max workers]"
allowed-tools: mcp__iterm-mcp__create_project mcp__iterm-mcp__set_project_context mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__watch_project mcp__iterm-mcp__add_session_to_project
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
  them all. The hard limit is 12 panes per window (3 rows x 4 columns).

By default the workers open in **your own window**: your pane is split in
place and stays top-left, and the workers fill the other panes. So the grid
needs `W + 1` panes, and at most 11 workers fit. Pick the grid for `P = W + 1`:

| P (workers + you) | grid (rows x columns) |
| --- | --- |
| 2 | 1x2 |
| 3 | 1x3 |
| 4 | 2x2 |
| 5-6 | 2x3 |
| 7-8 | 2x4 |
| 9 | 3x3 |
| 10-12 | 3x4 |

If the user wants a spare pane (logs, a dev server, their own shell), count it
in `P`. If the user asks for a separate window, or `P` is over 12, put the
workers in a new window instead (`location: "window"`, grid sized for `W`) and
use a second window past 12.

## 3. Confirm with the user

Before opening anything, show a short table and wait for a yes:

| Pane | Label | Repo | Action items | Depends on / shares |
| --- | --- | --- | --- | --- |

Also list deferred items, the grid, and the permission mode the workers will
start in (default: the user's normal mode; never `bypassPermissions` or
`--dangerously-skip-permissions` unless the user explicitly asks for it).
Adjust if they push back.

## 4. Create the project and the panes

0. Find your own pane: run `echo $ITERM_SESSION_ID` in your shell. The part
   after the colon is your pane's session id.
1. `create_project` with a clear `name`, a one-line `description`,
   `orchestratorSessionId` set to your pane (step 0; it lets the server tell
   your messages apart from the workers' for certain, whichever agent CLI you
   run in), `designDoc` set to the doc's absolute path, and `context`: the general
   context every worker should share. Include the goal, key decisions,
   conventions, shared contracts (APIs, schemas, signatures), and the
   order of work across workers. The server writes it to the project's team
   file (`TEAM.md`), together with a roster of every member and their role,
   which it keeps up to date as workers join or leave. Use
   `set_project_context` to change the context later, and tell the workers
   to re-read the file when you do.
2. `create_session` with the chosen `rows`/`columns` and `sessionId` set to
   your pane. Leave `location` unset (it defaults to `"current"`, splitting
   that pane). If you need more than
   one grid (over 12 panes, or your pane plus a separate window), make them all
   in one `create_sessions` call. Keep the returned session ids. The session with `isOriginal: true` (row 0, column 0) is
   **you**: never `launch_agent` or `write_to_terminal` into it. Assign the
   other panes to workers in row-major order.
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
     `--permission-mode plan`
   - `model`: leave it out. Workers run Claude Sonnet 5.5 by default; set it
     only if the user asked for a different model (e.g. `claude-opus-5-5`).

   If every worker gets the same brief, write it once to a file and pass
   `promptFile` instead of `prompt` in each entry, so the copies can't differ.
   A shared brief must still tell each worker who it is: write `{{label}}`
   where its name goes ("You are {{label}}"). Each worker gets its own copy
   with that filled in. `{{projectName}}`, `{{projectId}}`,
   `{{workingDirectory}}` and `{{sessionId}}` work the same way.
   They start concurrently. Labels must be unique within the project. If some
   entries fail, fix those and send just them again.
4. Spare panes: `add_session_to_project` with `kind: "shell"` and a label.
   Close any unused panes with one `close_sessions` call (they are new and
   empty, so this needs no confirmation).

## 5. Write each brief

Each brief, plus the team file it points to, is the worker's whole starting
context: it cannot see this conversation. Put what every worker needs in the
project `context` (once, in the team file), and only what is specific to
this worker in its brief. `{{label}}`, `{{role}}` and `{{teamFile}}` are
filled in by the server for each worker, so the same text works as a shared
`promptFile`. Use this shape:

```markdown
# <Project name> — {{label}}

You are {{label}}, one of <W> agent workers on this project, each in its
own iTerm pane. Your role: {{role}}. The user is watching and may type to you
at any time; their instructions take priority over this brief.

Read the team file first: {{teamFile}}. It has the shared context for the
whole project and the team roster (who owns what, in which repo). It is kept
up to date, so re-read it when you need context or when asked to.

## Who is talking to you
- `[from orchestrator]` at the start of a message: the orchestrator.
- `[from <member>]`, e.g. `[from api-auth]`: another worker. Treat it as a
  peer's request; it doesn't override the user or the orchestrator.
- No `[from …]` marker: the user typed it. The user has the final say.

## Your task
<the action item(s) this worker owns, in order, each with what "done" means>

## Context for your task
<design doc excerpts this worker needs beyond the team file: details of its
part, interfaces it implements or calls, constraints>
Full design doc, for reference: <absolute path>

## Boundaries
- Work only in <repo path> <and these directories>.
- Don't edit areas other members own (see the roster in the team file). If you
  need something from another member, or you're blocked, or the user asks
  for a change that could affect the whole project, send the orchestrator a
  request as described in the team file ("Making requests to the orchestrator").

## How to work
- Start by reading the code you'll change and posting a short plan.
- Work on a branch named <project-id>/{{label}}. Commit in small steps. Don't
  push or open a PR unless the user asks.
- Run the repo's tests for what you change.

## Reporting
When you finish, get blocked, or need a decision, end your message with one line:
STATUS: done | blocked | needs-input — <one sentence>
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
in one line per pane which pane (row, column, label) and what it asks, then
call `wait_for_sessions` again on all workers with
`waitThroughApprovals: true` and `timeoutSeconds: 600`. That keeps watching
until they've answered and the workers settle. Claude Code remembers a trusted
folder, so the trust prompt only appears the first time workers start in a
given directory. opencode has no trust prompt; its permission requests show
"Permission required" with "Allow once / Always allow / Reject".

## 7. Hand over, then watch

Give the user:

- The project id, and that the workers are in this window around your pane
  (or in which new window).
- A table of pane position (row, column), label, repo, task, and session id.
- Deferred items and which worker they wait on.

Then, unless the user said they'll drive alone, keep watching: follow
"Watching a project" in `iterm-project-status` until every worker is done,
needs the user, or the watch time runs out. Don't stop after the hand-over to
ask whether to keep going.

Before reading worker panes, see "Reading agent panes" in
`iterm-project-status` (scrolled panes, and grey suggestions that look like
typed input). Close finished workers only after the user says yes.
