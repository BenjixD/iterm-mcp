---
name: iterm-fanout
description: Start several agent workers (Claude Code or opencode, matching yours) in iTerm panes the user can watch, steer and resume, grouped into one project. Use when the user wants several other sessions, agents or workers to do work themselves, in parallel or interacting (a plan's action items, parallel features, a game or debate between agents), or says fan out, parallelize or split up. Prefer over built-in subagents when the user may follow or steer the workers; not for agents that only search/read and report back. One worker: iterm-spawn.
argument-hint: "[path to design doc] [max workers]"
allowed-tools: mcp__iterm-mcp__create_project mcp__iterm-mcp__set_project_context mcp__iterm-mcp__list_projects mcp__iterm-mcp__get_project mcp__iterm-mcp__list_sessions mcp__iterm-mcp__read_terminal_output mcp__iterm-mcp__wait_for_sessions mcp__iterm-mcp__add_session_to_project mcp__iterm-mcp__task_send mcp__iterm-mcp__task_wait mcp__iterm-mcp__task_reply mcp__iterm-mcp__task_get
---

# Fan out a plan into parallel iTerm workers

In opencode with Code Mode, call tools inside `execute` as
`await tools["iterm-mcp"].<tool>({ ... })` (no `search` needed); batch
independent calls in one `execute`.

You are the **orchestrator**: turn a plan into a small team of workers, each in
its own iTerm pane, grouped into one project. Workers run the same agent CLI
you do; `launch_agents` picks it, so leave `command` out. The user watches and
steers the workers directly, so aim for a clean start: the right split, a good
brief each, a clear map of who is where. Use the batch tools (one call for all
workers). After launch, all work is A2A tasks (`task_send`, `task_wait`,
`task_reply`; see `iterm-project-status`).

## When to stop and ask

Ask the user only: (1) to approve the plan before opening panes; (2) before
closing panes or deleting the project; (3) when a worker needs a decision you
can't make from the design doc or the user's instructions; (4) when something
fails that you can't fix (a persistent tool error, a worker clearly off track).

Do everything else without asking: launching once approved, waiting (again
after a timeout), answering a worker from the design doc, sending the next step
the plan calls for. Never end a turn with "Should I continue?" or "Let me know
when…". If you're waiting on the user (e.g. an approval prompt in a worker's
pane), say in one line what for and keep watching.

## 1. Gather the plan

Find the source (design doc path in `$ARGUMENTS`, a doc you just wrote, or ask)
and read it fully. For each action item note: the repo (absolute path; ask if
unknown, never guess), what "done" means, dependencies, and files or interfaces
shared with other items.

## 2. Decide the workers

Fewer workers than items, each able to run without waiting on another:

- **Merge** items that depend on each other in sequence or edit the same
  files/module; the worker does them in order.
- **Keep separate** items in different repos or clearly separate parts of one
  that only share a contract you can write down (API shape, schema, signature).
- **Defer** items that can't start until another worker finishes; list them as
  follow-ups, don't launch an idle worker.
- **Cap** at 6 workers unless the user gave a number (second `$ARGUMENTS`
  argument); hard limit 12 per window.
- If the whole plan is one small edit, say so and offer to do it yourself.

The server lays out the panes (`launch_agents` entries without `sessionId`, or
`create_session` with `workers: W`): your pane stays larger and the workers go
beside it (up to ~4), below it (~5-6), or in a new window. If the user wants a
spare pane (logs, dev server, shell), call `create_session` with `workers: W`
counting it first and pass each worker's pane as `sessionId`. Pass `layout`
(`side`, `bottom`, `window`) only if the user asked for one.

## 3. Confirm with the user

Show a table of workers only (not your pane) and wait for a yes:

| Pane | Label | Repo | Action items | Depends on / shares |
| --- | --- | --- | --- | --- |

Also list deferred items and the permission mode workers start in (default: the
user's normal mode; never `bypassPermissions` / `--dangerously-skip-permissions`
unless the user explicitly asks). Adjust if they push back.

## 4. Create the project and the panes

0. Your own pane: Claude Code's server already knows it. In opencode run
   `echo $ITERM_SESSION_ID` once (the part after the colon) and pass it as
   `orchestratorSessionId` below; without a shell, leave it out. Don't call `list_sessions` to find yourself.
1. `create_project`: `name`, one-line `description`, `orchestratorSessionId`,
   `designDoc` (absolute path), and `context`: what every worker shares (goal,
   key decisions, conventions, shared contracts, order of work). The server
   writes it to `TEAM.md` with a roster it keeps current. Change it later with
   `set_project_context` and tell workers to re-read the file.
2. Write every brief first (section 5), then **one** `launch_agents` call, one
   entry per worker (plus `orchestratorSessionId` in opencode). Leave `sessionId`
   out: the server opens one worker pane per entry, in order, never using your
   own pane. Entry:
   - `workingDirectory` (repo root), `projectId`
   - `label`: unique short kebab-case, e.g. `api-auth`
   - `role`: one line on what it owns; shown in the roster
   - `prompt`: the brief (template below)
   - `task`: its assignment and what done looks like (it may just say "Do the
     Task section of your brief"); sent once the agent is up (section 6)
   - `extraArgs`: only if the user picked a permission mode, e.g.
     `--permission-mode plan`. Workers running setup commands (installs,
     builds) stop at a permission prompt for each, and only the user can answer;
     suggest a permission mode up front for such work.
   - `model`: leave out (default Claude Sonnet 5.5) unless the user asked.

   If all workers get the same brief, write it to a file and pass `promptFile`
   instead of `prompt`. It must still say who each is: `{{label}}` (also
   `{{projectName}}`, `{{projectId}}`, `{{workingDirectory}}`, `{{sessionId}}`)
   is filled in per worker.

   Entries start concurrently; if some fail, fix and resend just those. An entry
   with `launched: true` is running and registered but can't work (`state`
   `model-unavailable` or `unsent`, reason in `error`): don't launch again;
   `relaunch_agent` with its `sessionId` (for `model-unavailable`, a `model`
   from the error or `opencode models` in that directory).
3. Spare panes: `add_session_to_project` with `kind: "shell"` and a label.

## 5. Write each brief

The brief plus the team file is the worker's whole starting context; it can't
see this conversation. The team file already covers who is talking to it, how to
take and report tasks, how to send you a task, and the working conventions, so
don't repeat those. Put what all workers need in the project `context` once, and
only worker-specific material in its brief. `{{label}}`, `{{role}}` and
`{{teamFile}}` are filled in, so briefs differing only by name can share one
`promptFile`. Shape:

```markdown
You are {{label}} on <project name>: {{role}}. Read {{teamFile}} first.

## Task
<the action item(s) this worker owns, in order, each with what "done" means>

## Context
<only what it needs beyond the team file: its part of the design, interfaces it
implements or calls, constraints. Design doc: <absolute path>>

## Where
Work only in <repo path> <and these directories>.
```

Before launching, check that every shell command the brief tells workers to run
exists (`command -v <name>`). macOS lacks `shuf`, `timeout`, `sha256sum` and its
`sed`/`date` flags differ; name the macOS-safe command in the brief (`jot -r 1 1
10`, `shasum -a 256`).

## 6. Check they started, and assign the work

With `task` entries, `launch_agents` checks that the agents came up (up to 60 s)
and `task_send`s each healthy one its task; every entry comes back with
`task.taskId` or `task.sent: false` and why. Never use `send_to_sessions` for
work. An entry with `health.needsApproval` is at an approval prompt (a
permission request or "Do you trust the files in this folder?"; Claude Code also
asks about the project folder it is given). Don't answer it and don't ask
whether to continue: tell the user in one line per pane which pane (row, column,
label) and what it asks, without blocking; the watching in step 7 reports it.
Once they've answered, `task_send` that worker its task (`to` a label or array
of labels). opencode has no trust prompt; its permission requests show
"Permission required" with "Allow once / Always allow / Reject".

Without `task` entries, call `wait_for_sessions` once with all worker session
ids, `timeoutSeconds: 60`, `outputLines: 15`, then `task_send` as above.

## 7. Hand over, then watch

Give the user: the project id and where the workers are (this window around
your pane, or which new window); a table of pane position (row, column), label,
repo, task (`T-n`) and session id; deferred items and which worker they wait on.

Then, unless the user said they'll drive alone, watch as "Watching a project" in
`iterm-project-status` says. In opencode, set up its `task.updated` and
`worker.attention` automations and end your turn: workers' tasks to you are
never typed into your pane, they arrive as events. In Claude Code, `task_wait`
in rounds, never more than ~60 s in a call. Don't stop after the hand-over to
ask whether to keep going.

Answer a worker in `input-required` with `task_reply`; follow up on finished
work with a new `task_send`. Read panes only for health ("Reading agent panes"
in `iterm-project-status`). Close finished workers only after the user says yes.

Optional team-log pane (count it in `W`): in a spare pane, `write_to_terminal`
`touch <log> && tail -f <log>` with `<log>` =
`~/.iterm-mcp/projects/<id>/a2a-log.md` (under `$ITERM_MCP_HOME` if set), then
`add_session_to_project` with `kind: "shell"`, `label: "a2a-log"`.
