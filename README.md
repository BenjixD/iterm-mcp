# iterm-mcp
A Model Context Protocol server that gives the model access to your iTerm sessions: it can run commands, read output, and open new windows, tabs and split-pane grids.

> **This is a fork.** It adds window, tab and pane management (`create_session`, `list_sessions`, `close_sessions`) and per-pane targeting to the original [iterm-mcp](https://github.com/ferrislucas/iterm-mcp). The npm package and Smithery listing install the original, so build this fork from source to get these features (see [Installation](#installation)).

![Main Image](.github/images/demo.gif)

### Features

**Efficient Token Use:** iterm-mcp gives the model the ability to inspect only the output that the model is interested in. The model typically only wants to see the last few lines of output even for long running commands.

**Natural Integration:** You share iTerm with the model. You can ask questions about what's on the screen, or delegate a task to the model and watch as it performs each step.

**Full Terminal Control and REPL support:** The model can start and interact with REPL's as well as send control characters like ctrl-c, ctrl-z, etc.

**Multiple Sessions and Split Panes:** The model can open a new window or tab, split it into a grid of up to 3 rows x 4 columns, and run commands in, read from, or close any pane by its session id.

**Projects and Agent Fan-out:** Sessions can be grouped into projects, and the model can start new Claude Code agents in any pane with a starting brief. Bundled skills turn a design doc into a team of parallel workers you drive alongside the orchestrator (see [Skills](#skills)).

**Agents Talk A2A:** Every member of a project, the orchestrator and pane workers alike, works through [A2A](https://a2a-protocol.org/v1.0.0/specification) tasks, and remote A2A agents can join the team too (see [A2A tasks](#a2a-tasks)). Reading the screen is only a health check.

**Easy on the Dependencies:** iterm-mcp is built with minimal dependencies. It's designed to be easy to add to Claude Code, Claude Desktop and other MCP clients.


## Safety Considerations

* The user is responsible for using the tool safely.
* No built-in restrictions: iterm-mcp makes no attempt to evaluate the safety of commands that are executed.
* Models can behave in unexpected ways. The user is expected to monitor activity and abort when appropriate.
* For multi-step tasks, you may need to interrupt the model if it goes off track. Start with smaller, focused tasks until you're familiar with how the model behaves.


## Tools

### Terminal I/O
| Tool | Parameters | What it does |
| --- | --- | --- |
| `write_to_terminal` | `command`, `sessionId?` | Writes text to a session, usually to run a command. Returns the number of lines of output the command produced. Refuses a registered agent pane whose agent has exited (the pane shows a shell): `relaunch_agent` it first. |
| `read_terminal_output` | `linesOfOutput`, `sessionId?` | Reads the last N lines from a session. |
| `send_control_character` | `letter`, `sessionId?` | Sends a control character (e.g. `C` for Ctrl-C, `]` for the telnet escape, `ESC`). |
| `send_to_sessions` | `messages` (array of `{sessionId, text}`), `collapseNewlines?` | Types into several panes at once and presses Return in each, without waiting. For shell panes and free-form chat only: work between agents is a task (`task_send`). Newlines become spaces by default, so a Claude prompt isn't submitted early. A registered agent pane whose agent has exited (the pane shows a shell) is refused with an error that says to `relaunch_agent`. About a second later it flags agent panes where the message may still be sitting unsent (`possiblyUnsent`); shell panes are never flagged, since a shell echoes what was typed. |
| `send_keys` | `sessionId`, `keys` | Presses named keys in a pane without adding Return: `Enter`, `Escape`, `Tab`, `ShiftTab`, `Backspace`, `Space`, arrow keys, `Home`, `End`, `PageUp`, `PageDown`, or a single printable character. |
| `wait_for_sessions` | `sessionIds`, `timeoutSeconds?` (default 120), `settleSeconds?` (default 3), `outputLines?` (default 40), `returnWhen?` (`"all"` or `"any"`, default `"all"`), `newOnly?` (default true), `returnOnApproval?` (default true), `waitThroughApprovals?` (default false) | A pane health check: watches several panes at the same time and says when each has settled. A Claude Code or opencode pane settles about a second after the agent stops working (the server reads the CLI's busy marker, `esc to interrupt` / `esc interrupt`). Other panes settle once they have not changed for `settleSeconds`. With `"all"` it returns when every pane has settled; with `"any"`, as soon as one settles with something new. Agent panes get a `state` (pane health only; what a worker achieved comes from `task_wait`): `working`, `idle`, `approval`, `exited` (the agent has quit and the pane shows a shell; `relaunch_agent` restarts it), plus `starting` (no reply from the agent on screen yet), `unsent` (text, often the brief, sitting unsent in opencode's input box) and `model-unavailable` (opencode shows its model as "(unavailable)", e.g. the repo's config doesn't allow that provider). `exited`, `starting`, `unsent` and `model-unavailable` come with a `reason`; `unsent` and `starting` are guesses from the screen, so they have `confidence: "low"`: read the pane before acting on them. An opencode pane showing a different session (tab) than its agent was launched on is flagged `otherTab`. The input box, footer and opencode's tab bar and sidebar are left out of `output`, which by default holds only the lines added since the pane was last returned to the same caller. It recognises Claude Code and opencode permission and trust prompts: by default it returns as soon as one pane is waiting on one (`needsApproval`, with the prompt's text). With `waitThroughApprovals` it keeps watching until the prompt has been answered, but a prompt still unanswered after `maxApprovalWaitSeconds` (default 180) ends the wait anyway, with `approvalPendingMinutes`. |

If `sessionId` is left out, these act on the active session of the frontmost window, as in the original server.

`write_to_terminal` waits until the pane goes quiet, which suits shell commands. Don't use it, or `send_to_sessions`, to give an agent work: send it a task.

Text and Return are sent as two separate keystrokes, 300 ms apart (set `ITERM_MCP_SUBMIT_DELAY_MS` to change it). Claude Code treats text that arrives in one burst as a paste, and a newline inside a paste is inserted rather than submitted, so sending them together sometimes left messages unsent.

The server finds "the pane Claude is running in" from `ITERM_SESSION_ID`, which iTerm sets in every shell and which the server inherits from Claude Code. If Claude isn't running inside iTerm (Claude Desktop, for example), `"current"` splits the focused pane instead. `launch_agents` refuses to start an agent in the server's own pane.

### Session management
| Tool | Parameters | What it does |
| --- | --- | --- |
| `create_session` | `workers?` (1-12), `layout?` (`"auto"`, `"side"`, `"bottom"`, `"window"`), `addTo?`, `location?` (`"current"`, `"window"` or `"tab"`, default `"current"`), `rows?` (1-3, default 1), `columns?` (1-4, default 1), `profile?`, `sessionId?` | With `workers: N`, opens exactly N panes for agent workers, grouped together, and returns only those. It reads your pane's size: up to about 4 workers stack beside your pane, 5-6 go below it, and more (or any that wouldn't stay at least 80x12 characters) go to a new window, planned at that window's real size. Your pane keeps at least half the window and at least 80x20. `addTo` adds workers to an existing group by splitting one of its panes, so your pane isn't split again. Without `workers`, it splits a pane into a `rows` x `columns` grid. With `"current"` it splits the pane Claude is running in, in place: that pane stays top-left (marked `isOriginal: true`) and keeps focus, and the other panes are new. `sessionId` picks a different pane to split. `"window"` and `"tab"` open a fresh window or tab instead. Returns each pane's `row`, `column` and `sessionId`. |
| `list_sessions` | `projectId?` | Lists every pane in every window and tab, with its `windowId`, `tabIndex`, `sessionId`, `name`, `tty` and `isCurrent` (only when true). Panes in a project also show `projectId` and `label`, and the server's own pane is marked `isSelf`. `projectId` lists only that project's panes. |
| `create_sessions` | `layouts` (array of `create_session` arguments) | Makes several grids in one call, for example your own pane split plus a second window. Layouts run in order, since each can change which window is current. |
| `close_sessions` | `sessionIds` | Closes one or more panes. (`close_session` with a single `sessionId` still works but is no longer listed, to keep the tool list small.) |

Example `create_session` result for `rows: 1, columns: 2`, splitting the current pane:

```json
[
  { "row": 0, "column": 0, "sessionId": "8F1C4E2A-...", "isOriginal": true },
  { "row": 0, "column": 1, "sessionId": "0B7D93C5-..." }
]
```

### Projects and agents
| Tool | Parameters | What it does |
| --- | --- | --- |
| `create_project` | `name`, `description?`, `designDoc?`, `context?` | Creates a project: a named group of sessions. Returns its `id`. The pane it's called from is recorded as the orchestrator. |
| `set_project_context` | `projectId`, `context` | Replaces the general context in the project's team file. |
| `list_projects` | none | Lists projects and their session counts. |
| `get_project` | `projectId`, `outputLines?` (0-200) | Shows each session in the project (`alive: false` when its pane is closed, otherwise omitted) and optionally its last N lines of output. The team context and members' skills are in the team file. |
| `add_session_to_project` | `projectId`, `sessionId`, `label`, `kind?` (`"agent"` or `"shell"`), `role?`, `workingDirectory?`, `notes?` | Adds a session to a project (a session belongs to at most one) and names the pane `<project> · <label>`. |
| `remove_session_from_project` | `projectId`, `sessionId` | Removes a session from a project without closing it. Its brief file is kept. To restart an agent, use `relaunch_agent` instead. |
| `delete_project` | `projectId`, `closeSessions?` | Deletes the project and moves its folder (tokens, tasks, events) to `$ITERM_MCP_HOME/archive/<id>-<timestamp>/`. If `closeSessions` is `true`, also closes its open panes, concurrently. If any pane fails to close, the project is kept. |
| `launch_agents` | `agents`: an array with one entry per agent, each `{ sessionId?, workingDirectory, prompt? or promptFile?, task?, label?, role?, skills?, projectId?, extraArgs?, model?, command? }` (one entry for a single agent); `layout?`, `addTo?`, `orchestratorSessionId?` for entries without `sessionId` | Runs `cd <dir> && claude --name '<pane name>' [extraArgs]` in the pane. `prompt` is saved to a brief file first, so long multi-line prompts are safe. The brief is not passed on the command line (it would fire before any trust or permission prompt is answered and be lost): once the pane shows Claude's input box with no prompt up, the server types "Your starting brief is in <file>. Read it now and follow it." (`opencode` gets it with `--prompt`, since it has no trust prompt to wait for; other commands get it as an argument). Registers the pane in the project. Returns immediately. `promptFile` uses an existing file as the brief, so several agents can share one. A brief may contain `{{label}}`, `{{role}}`, `{{teamFile}}`, `{{sessionId}}`, `{{projectId}}`, `{{projectName}}` and `{{workingDirectory}}`; each agent gets its own copy with them filled in. Agents in a project start with `--add-dir` for the project folder, so they can read the team file without a permission prompt. Labels must be unique within a project. An entry without `sessionId` gets a new worker pane, opened as `create_session` with `workers` would (so no separate call). An entry with `task` (needs `projectId`) is sent that task with `task_send` once the agent is up: the server first checks the agents came up, as `wait_for_sessions` does (up to 60 s), and an agent stopped at a permission or trust prompt is not sent its task but comes back with `health.needsApproval`. Entries start concurrently and each succeeds or fails on its own; the same pane, or the same label in one project, twice in a batch is rejected. (The older single-agent `launch_agent` still works but is no longer listed, to keep the tool list small.) |
| `relaunch_agent` | `sessionId`, `model?`, `extraArgs?`, `command?`, `projectId?` (plus `workingDirectory?`, `promptFile?`, `label?`, `role?` for a pane outside any project or to change them) | Restarts the agent in a pane with the same label, role, brief, working directory and project entry: presses Ctrl-C until the agent process has exited, then launches it again from its brief, optionally on another model or with other flags (same checks and result as `launch_agents`). An opencode session that never got a reply is deleted, so failed starts don't pile up as tabs. The new agent doesn't keep the old conversation. |
| `set_agent_model` | `sessionId`, `model` (not for `"cancel"`), `when?` (`"now"`, `"after-task"` or `"cancel"`) | Switches a running worker to another model in place, keeping its conversation: opencode workers through opencode's API (`POST /api/session/{id}/model`), Claude Code by typing `/model <name>` (only when it's idle). For opencode the model is checked against `opencode models` in the worker's directory first, like at launch. With `"after-task"` the server switches once the worker's current task is completed, failed, canceled, rejected or waiting for input, e.g. "move it to Sonnet when the plan is done". Scheduled switches are kept in memory, so a server restart drops them; `"cancel"` drops a pane's pending switch, and `get_project` lists pending ones as `scheduledModelSwitches`. |
| `watch_project` | (listed only with `ITERM_MCP_ALL_TOOLS=1`) `projectId` or `projectIds`, `sessionIds?` (extra panes), `timeoutSeconds?` (default 60), `outputLines?` (default 30), `waitThroughApprovals?` | A pane health watch over every live agent in one or more projects: returns as soon as one has news: a pause with new output, a prompt, an agent that can't work (`model-unavailable`, `unsent`) or one that has exited. Task progress comes from `task_wait` and the `task.updated` events, not from here. |

#### Team file and sender markers

Each project has a shared team file at `~/.iterm-mcp/projects/<id>/TEAM.md`. It holds the orchestrator's general context, a roster of every member (remote A2A members too) with their role, repo and pane, who is talking to you, and the task rules: work arrives as a task, you report only through `task_update`, requests to the orchestrator or a peer are `task_send`. The server rewrites it whenever the project changes.

When a task tool nudges an agent in a project, or `send_to_sessions` or `write_to_terminal` types into one, the server puts the sender in front: `[from orchestrator]`, or a member's label such as `[from p2]`. A task nudge looks like `[from orchestrator] T-7: <summary>`. Each Claude session runs its own copy of the server, which knows its own pane, so the sender comes from the project registry, not from the model. Text you type yourself has no marker, so agents can tell the orchestrator, other agents and you apart. Shell panes get their text unchanged. A model could still try to fake a marker, but the real one always comes first.

Projects are saved in `~/.iterm-mcp/projects.json` and briefs in `~/.iterm-mcp/projects/<id>/briefs/`. Set `ITERM_MCP_HOME` to use another folder.

Workers run the same agent CLI as the orchestrator: if the server was started by Claude Code they run `claude`, and if it was started by opencode they run `opencode`. The server finds out by looking for the nearest `claude` or `opencode` process above it, then at the `CLAUDECODE` / `OPENCODE` environment variables, and falls back to `claude`. opencode workers get their brief with `opencode --prompt "<brief>"` (opencode has no trust prompt to wait for) and don't get `--name` or `--add-dir`, which opencode doesn't have. `ITERM_MCP_AGENT_COMMAND`, or `command` on a single launch, overrides the choice. `launch_agents` assumes the pane's shell is bash or zsh.

Workers run Claude Sonnet 5.5 (`claude-sonnet-5-5`) by default, whichever CLI they use. Set `ITERM_MCP_WORKER_MODEL` to change the default for every launch, or pass `model` to `launch_agents` for one worker. `default` leaves the model to the CLI, and a `--model` in `extraArgs` wins. The same value works for both CLIs: Claude Code gets `--model <name>` (any `provider/` prefix dropped), and opencode, whose TUI has no `--model` flag, gets its session created with that model before it starts (`anthropic` is assumed when no provider is given; use `provider/model` for others). If opencode can't set the model, the worker starts with opencode's default and the launch result says so. Before starting an opencode worker, the server checks the model against `opencode models` run in its working directory, which applies that repo's config and `policies`: if the same model is only available through another provider (say `openrouter/anthropic/claude-opus-5.5` for `claude-opus-5-5`), that one is used and the result has a warning; if it isn't available at all, the entry fails before anything is typed, listing models of the same family to pick from. After starting it, the server watches the pane until opencode takes the brief (a few seconds). If opencode shows the model as "(unavailable)" or leaves the brief sitting in its input box, the entry comes back `ok: false` with `launched: true`, a `state` (`model-unavailable` or `unsent`) and the reason; the agent is running and registered, so fix it in place with `relaunch_agent`.

> **Pane sizes:** iTerm halves a pane on every split. Grids with 1, 2 or 4 columns and 1 or 2 rows come out even; 3 columns or 3 rows come out 1/4, 1/4, 1/2. Use iTerm's *Window → Arrange Split Panes Evenly* to even them out.

### Example prompts
* "Read `~/designs/billing-v2.md` and fan the action items out to workers." (uses the `iterm-fanout` skill)
* "How are the billing-v2 workers doing?" (uses `iterm-project-status`)
* "Open a 2x2 iTerm grid. Start the dev server in the top-left, run the tests in watch mode top-right, and tail the logs along the bottom."
* "List my iTerm sessions and tell me which one is running `vim`."
* "Close the panes you opened."

## Worker events (MCP Events, for opencode automations)

The server implements the [MCP Events extension](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`, SEP-3415) with push delivery, so an opencode orchestrator can be woken when a worker needs it instead of blocking in a watch loop. It serves both protocol eras over stdio: Claude Code opens with `initialize` (2025 era, no events), and opencode with `server/discover` (2026-07-28), which events need.

| Event | When |
| --- | --- |
| `worker.attention` | A worker needs someone: a permission or trust prompt, a model it can't use, a crashed or stopped agent, or it went quiet on a task without updating it (`kind: "stalled"`). |
| `task.updated` | A task was created or changed: new task, state change, reply, artifact, or flagged stalled. `data` has `taskId`, `contextId`, `status.state`, `from`, `to`, `by`, `summary?`, `artifacts?` and `stalled?`. |

Arguments: `projectId?` (default every project) and `labels?` (a worker's label; for `task.updated`, the sender or assignee). A `worker.attention` event's `data` has `projectId`, `label`, `sessionId`, `kind`, `state`, `reason?` and `confidence: "confirmed"`.

- **Confirmed states only.** A monitor reads the agent panes every 4 seconds and reports a state only after seeing it on two polls in a row. `unsent` and `starting`, which are guesses, never produce events.
- **Durable.** Every event is appended to `$ITERM_MCP_HOME/projects/<id>/events.jsonl` and every delivery carries a cursor (heartbeats too). A client that resubscribes with its cursor after a restart gets what it missed. What the monitor last reported per pane is kept in `monitor.json` next to it, so a change made while no server was running is reported on the next poll. If the events after a cursor are gone (the log is trimmed past 5,000 entries, or they are older than `maxAgeMs`), the stream starts with `truncated: true`.
- **One monitor.** The monitor runs in the A2A daemon (below), so it doesn't depend on which MCP processes are alive. It only watches pane health and stalled tasks.

In opencode: `tools.opencode.list_mcp_events({ server: "iterm-mcp" })`, then `tools.automation.create({ trigger: { type: "event", server: "iterm-mcp", event: "worker.attention", args: { projectId } }, action: ... })`. The `iterm-project-status` skill has ready-made automations for `task.updated` and `worker.attention`, plus a 10-minute timer that warns when iterm-mcp itself is down.

## A2A tasks

Agents never hand each other work by typing into panes. Every member of a project (the orchestrator included) talks to the others through [A2A v1.0.0](https://a2a-protocol.org/v1.0.0/specification) tasks: assignments, questions, answers, status and results are structured records (task states, message history, artifacts), not screen text. Panes, the user typing into them and the team file stay; pane reading is only a health check for what an agent can't report itself (permission prompts, crashes, a model that is unavailable).

```
pane (model) ──MCP task_* tool──▶ iterm-mcp process ──A2A JSON-RPC / executor API──▶ daemon
```

* **The daemon is required.** `iterm-mcp-a2a` (`build/a2a/daemon.js`) is started by iterm-mcp on the first project and checked on every task tool call. It is the only writer of the task store, nudges the panes, runs the pane monitor, and follows tasks given to remote agents. Port: `ITERM_MCP_A2A_PORT`, else a free loopback port. It listens on loopback only.
* **Every member has a bearer token**, minted when it joins (`create_project`, `launch_agents`, `relaunch_agent`), rotated on every launch and relaunch (it has no expiry), and dropped when it leaves. The task tools read the caller's token (file `projects/<id>/a2a/members.json`, mode 0600) and call the daemon with it, so the sender is always the caller's own label, never a tool argument.
* **Clients speak standard A2A.** Sending, replying, cancelling and reading tasks are JSON-RPC calls (`SendMessage`, `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask`) at the assignee's endpoint, `http://127.0.0.1:<port>/p/<projectId>/agents/<label>/`. Each member has an Agent Card at `.well-known/agent-card.json` under it, so an agent built on any A2A SDK can find it.
* **Remote agents** (their tools are listed only with `ITERM_MCP_ALL_TOOLS=1`; headless agents or services outside iTerm, on any A2A SDK) join the team in both directions. `a2a_issue_token` lets a remote agent send tasks to members, with a token that decides who the sender is. `add_remote_agent` registers a remote agent by its Agent Card URL, so members give it work with the same `task_send`, and follow it with the same `task_wait` and events. Remote members appear in the roster with `remote` as their session.
* **The executor API covers what A2A doesn't define.** A2A defines client ↔ agent, not how an agent reports to the server hosting it. A pane worker's side of a task (my assigned tasks, `task_update`, waiting for new work) goes through a small JSON-RPC API on the daemon at `/_agent/p/<projectId>/<label>/`, authenticated with the member's token. Its spec is [docs/a2a-binding.md](docs/a2a-binding.md).

A new task or a reply types one short line (`[from orchestrator] T-7: <summary>`) into the assignee's pane to wake it; the orchestrator's pane is never typed into. It learns of changes through `task_wait` or the `task.updated` event. `projects/<id>/a2a-log.md` has one line per change: the `iterm-fanout` skill offers a pane that runs `tail -f` on it, so you can follow the team without expanding tool results.

| Tool | A2A operation | What it does |
| --- | --- | --- |
| `task_send` | `SendMessage` | Sends a task to one or more members (`to`: a label, a list, or a JSON-encoded list; `message`; `contextId?`), one task per recipient. `messages: [{ to, message }]` sends a different message to each. |
| `task_get` | `GetTask` | The whole task: state, history, artifacts. |
| `task_list` | `ListTasks` | Lists tasks, newest update first, with filters (`contextId`, `state`, `from`, `to`, `statusTimestampAfter`) and paging (`pageSize`, `pageToken`). The orchestrator sees every task; others see the tasks they sent or were assigned. |
| `task_update` | executor API | The assignee sets `working`, `input-required`, `auth-required`, `completed`, `failed` or `rejected`, with a message and artifacts. |
| `task_reply` | `SendMessage` with a task id | The sender or orchestrator answers a question or adds to a task. |
| `task_cancel` | `CancelTask` | Cancels a task. |
| `task_wait` | executor API | Waits (at most 60 s) for a watched task to change, and returns early when an assignee needs attention. |
| `add_remote_agent` | n/a | Listed only with `ITERM_MCP_ALL_TOOLS=1`. Orchestrator only. Registers a remote A2A agent by `cardUrl` (`label`, `role?`, `credential?`, which goes to the macOS Keychain). |
| `a2a_issue_token` | n/a | Listed only with `ITERM_MCP_ALL_TOOLS=1`. Orchestrator only. Gives a remote agent a bearer token to send tasks to this project (`label`, `role?`, `ttlDays?` default 30, max 365). The token is shown once, with its `expiresAt`. Issuing again for the label rotates it: the old token works for `graceMinutes?` (default 15, max 1440), then stops. |
| `a2a_revoke_token` | n/a | Listed only with `ITERM_MCP_ALL_TOOLS=1`. Orchestrator only. Revokes a remote agent's token at once, one in a grace window too. |
| `a2a_list_tokens` | n/a | Listed only with `ITERM_MCP_ALL_TOOLS=1`. Orchestrator only. Lists the project's tokens by label: kind (`member` or `remote`), `createdAt`, `expiresAt`, and whether a rotation grace window is open. Never shows tokens or hashes. |

Tasks keep a project `contextId` unless you pass another, and a task to a remote member carries the shared context as message parts. Design: [docs/a2a-local.md](docs/a2a-local.md) (approved), with the history in [docs/a2a-design.md](docs/a2a-design.md) and [docs/a2a-phase2.md](docs/a2a-phase2.md).

## Requirements

* macOS with iTerm2 running
* Node version 18 or greater
* The first time the server drives iTerm, macOS asks whether the app running your MCP client (your terminal, or Claude Desktop) may control iTerm. Allow it. To change it later, go to System Settings → Privacy & Security → Automation.


## Installation

Build the fork:

```bash
git clone https://github.com/BenjixD/iterm-mcp.git
cd iterm-mcp
yarn install
yarn run build
```

This produces `build/index.js`. The steps below need its absolute path. Run `yarn run build` again after any change to the source, then restart your MCP client.

### Claude Code

```bash
claude mcp add iterm-mcp --scope user -- node /absolute/path/to/iterm-mcp/build/index.js
```

* `--scope user` makes the server available in every project. `--scope project` writes it into a `.mcp.json` file you can commit and share.
* Check that it is connected with `claude mcp list`, or `/mcp` inside a session.
* To remove it: `claude mcp remove iterm-mcp --scope user`.

### Skills

The `skills/` folder has Claude Code skills that use these tools:

| Skill | What it does |
| --- | --- |
| `iterm-fanout` | Reads a design doc, groups its action items into at most 6 parallel workers (or the number you give), shows you the plan, then creates a project, splits your current pane into a grid (your session stays top-left), and launches a Claude worker in each pane with a standalone brief.  It then assigns each worker its task with `task_send` and follows the tasks with `task_wait` (Claude Code) or event automations (opencode). |
| `iterm-spawn` | Splits your pane and starts a Claude session (or a shell) beside you for a single task, or opens a tab or window if you ask. |
| `iterm-project-status` | Reads the project's tasks and the panes' health and reports which workers are working, done, blocked, or waiting on you. When you ask, it gives workers new tasks and answers their questions with `task_reply`. When a worker's task is completed, it checks the repo for uncommitted or unpushed work and asks whether to close that worker's pane; it closes only the ones you approve. |
| `iterm-project-teardown` | Checks for busy workers and uncommitted or unpushed work, asks you, then closes panes and deletes the project. Claude may start it when every worker is done, but it never closes anything without your yes. |

Install them as symlinks in `~/.claude/skills`, so `git pull` keeps them current:

```bash
yarn install-skills
```

The skills refer to the tools as `mcp__iterm-mcp__<tool>`, so register the server under the name `iterm-mcp` as shown above. They pre-approve only the read-only and task tools. `create_session(s)`, `launch_agents`, `write_to_terminal`, `send_to_sessions` and `close_sessions` still ask for permission, unless you allow them in your Claude Code settings.

To keep the orchestrator from stopping for its own permission prompts during a long run, allow the tools it uses in a loop. For example, in `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__iterm-mcp__wait_for_sessions",
      "mcp__iterm-mcp__read_terminal_output",
      "mcp__iterm-mcp__get_project",
      "mcp__iterm-mcp__task_send",
      "mcp__iterm-mcp__task_wait",
      "mcp__iterm-mcp__task_reply"
    ]
  }
}
```

Allowing the task tools lets the orchestrator assign work without asking. Leave `close_sessions`, `send_to_sessions` and `send_keys` on ask.

Workers start in your normal permission mode. They may stop at Claude Code's "trust this folder" prompt the first time they open a repo, which you answer in that pane.

### opencode

```sh
opencode mcp add iterm-mcp --global -- node /absolute/path/to/iterm-mcp/build/index.js
opencode mcp list
```

opencode reads skills from `~/.claude/skills` too, so the `install-skills` step below covers both. By default opencode puts MCP tools behind Code Mode, so a model has to search for a tool before it can call it. The skills give the exact call (`tools["iterm-mcp"].<tool>(...)`) to skip that. To list the tools to the model directly instead, set `"codemode": false` on the server in `~/.config/opencode/opencode.json` (`mcp.servers["iterm-mcp"]`). The skills name tools as `mcp__iterm-mcp__<tool>` only in their Claude Code `allowed-tools` header, which opencode ignores.

opencode starts MCP servers from its background service and shares them between sessions, so `ITERM_SESSION_ID` doesn't tell the server which pane is calling. It works that out per call from the session id opencode sends:

* Agents it launched, in a project or not, are started with `opencode --session <id>` and recorded in `~/.iterm-mcp/projects.json`.
* An orchestrator confirms its pane by passing `orchestratorSessionId` (from `echo $ITERM_SESSION_ID`) to `create_project`; the skills do this. The server checks the pane runs opencode and isn't another agent's.
* Otherwise it looks for the one opencode pane titled `OC | <session title>`, and failing that guesses the focused pane. A guess is only kept for a few seconds and is never saved as the caller's pane.

Under Claude Code each session runs its own copy of the server inside its pane, so its environment decides and `orchestratorSessionId` can't override it. The same skills and tools work for either CLI, and for mixed teams.

### Claude Desktop

Add the server to `~/Library/Application Support/Claude/claude_desktop_config.json`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "iterm-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/iterm-mcp/build/index.js"]
    }
  }
}
```

### Original package (without the fork's features)

The original server is on npm and can be run with `npx -y iterm-mcp`. It does not have the session management tools or `sessionId` support.

#### Installing via Smithery

To install the original package for Claude Desktop automatically via [Smithery](https://smithery.ai/server/iterm-mcp):

```bash
npx -y @smithery/cli install iterm-mcp --client claude
```
[![smithery badge](https://smithery.ai/badge/iterm-mcp)](https://smithery.ai/server/iterm-mcp)

## Development

Install dependencies:
```bash
yarn install
```

Build the server:
```bash
yarn run build
```

For development with auto-rebuild:
```bash
yarn run watch
```

Run the unit tests:
```bash
yarn test
```

Run the end-to-end evals (on a Mac, from an iTerm2 pane). A headless
orchestrator plays a multi-agent guessing game in real panes, and a grader
scores the run. See [evals/README.md](evals/README.md).
```bash
evals/run.sh --players 3
```

Run the routing evals: realistic prompts, run headless in Claude Code and
opencode with the server in dry-run mode (`ITERM_MCP_DRY_RUN=1`, so no panes
open), checking whether the agent picks iTerm workers or a subagent, and how
many workers it proposes for a plan. See
[evals/routing/RESULTS.md](evals/routing/RESULTS.md).
```bash
node evals/routing/run.mjs --cli opencode --repeat 3
node evals/routing/run.mjs --cli opencode --sizing
```

The server sends instructions in its initialize result (`src/instructions.ts`),
which Claude Code and opencode put in the system prompt: when to use iTerm
workers instead of built-in subagents. Set `ITERM_MCP_NO_INSTRUCTIONS=1` to
leave them out.

To keep the tool list small, `tools/list` leaves out `watch_project`, `add_remote_agent`, `a2a_issue_token`, `a2a_revoke_token` and `a2a_list_tokens` (and the older `launch_agent` and `close_session`, which are folded into `launch_agents` and `close_sessions`). Set `ITERM_MCP_ALL_TOOLS=1` to list the five (needed for remote A2A agents); the server accepts all of them either way, so a client that already knows a name can still call it.

Set `ITERM_MCP_TRACE=<file>` to log every tool call as one JSON line. Agents
started with `launch_agents` inherit `ITERM_MCP_TRACE`, `ITERM_MCP_HOME` and
`ITERM_MCP_WORKER_MODEL` from the server that launched them.

### Debugging

Since MCP servers communicate over stdio, debugging can be challenging. We recommend using the [MCP Inspector](https://github.com/modelcontextprotocol/inspector), which is available as a package script:

```bash
yarn run inspector
```

The Inspector will provide a URL to access debugging tools in your browser.
