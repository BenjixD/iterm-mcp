# iterm-mcp
A Model Context Protocol server that gives the model access to your iTerm sessions: it can run commands, read output, and open new windows, tabs and split-pane grids.

> **This is a fork.** It adds window, tab and pane management (`create_session`, `list_sessions`, `close_session`) and per-pane targeting to the original [iterm-mcp](https://github.com/ferrislucas/iterm-mcp). The npm package and Smithery listing install the original, so build this fork from source to get these features (see [Installation](#installation)).

![Main Image](.github/images/demo.gif)

### Features

**Efficient Token Use:** iterm-mcp gives the model the ability to inspect only the output that the model is interested in. The model typically only wants to see the last few lines of output even for long running commands.

**Natural Integration:** You share iTerm with the model. You can ask questions about what's on the screen, or delegate a task to the model and watch as it performs each step.

**Full Terminal Control and REPL support:** The model can start and interact with REPL's as well as send control characters like ctrl-c, ctrl-z, etc.

**Multiple Sessions and Split Panes:** The model can open a new window or tab, split it into a grid of up to 3 rows x 4 columns, and run commands in, read from, or close any pane by its session id.

**Projects and Agent Fan-out:** Sessions can be grouped into projects, and the model can start new Claude Code agents in any pane with a starting brief. Bundled skills turn a design doc into a team of parallel workers you drive alongside the orchestrator (see [Skills](#skills)).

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
| `write_to_terminal` | `command`, `sessionId?` | Writes text to a session, usually to run a command. Returns the number of lines of output the command produced. |
| `read_terminal_output` | `linesOfOutput`, `sessionId?` | Reads the last N lines from a session. |
| `send_control_character` | `letter`, `sessionId?` | Sends a control character (e.g. `C` for Ctrl-C, `]` for the telnet escape, `ESC`). |
| `send_to_sessions` | `messages` (array of `{sessionId, text}`), `collapseNewlines?` | Types into several panes at once and presses Return in each, without waiting. Newlines become spaces by default, so a Claude prompt isn't submitted early. About a second later it flags panes where the message may still be sitting unsent (`possiblyUnsent`). |
| `send_keys` | `sessionId`, `keys` | Presses named keys in a pane without adding Return: `Enter`, `Escape`, `Tab`, `ShiftTab`, `Backspace`, `Space`, arrow keys, `Home`, `End`, `PageUp`, `PageDown`, or a single printable character. |
| `wait_for_sessions` | `sessionIds`, `timeoutSeconds?` (default 120), `settleSeconds?` (default 3), `outputLines?` (default 40), `returnWhen?` (`"all"` or `"any"`, default `"all"`), `returnOn?` (`"settled"` or `"status"`, with `"any"`), `newOnly?` (default true), `returnOnApproval?` (default true), `waitThroughApprovals?` (default false) | Watches several panes at the same time. A Claude Code or opencode pane settles about a second after the agent stops working (the server reads the CLI's busy marker, `esc to interrupt` / `esc interrupt`). Other panes settle once they have not changed for `settleSeconds`. With `"all"` it returns when every pane has settled. With `"any"` it returns as soon as one pane settles with something new, and the others come back marked `interrupted` with a few lines each. Agent panes get a `state` and their last `STATUS:` line. States: `working`, `idle`, `done`, `blocked`, `needs-input`, `approval`, plus `starting` (no reply from the agent on screen yet; it settles only after 15 s, so a worker that is still loading isn't reported as idle), `unsent` (text, often the brief, sitting unsent in opencode's input box) and `model-unavailable` (opencode shows its model as "(unavailable)", e.g. the repo's config doesn't allow that provider). The last three come with a `reason`. `unsent` and `starting` are guesses from what the screen lacks, so they come with `confidence: "low"` (as does any state without a STATUS line on a pane whose rows iTerm joined after a resize); read the pane before acting on them. A pane narrowed after opencode drew it gets its joined rows split back at the old width, and a STATUS line that wraps is joined back into one, URLs included. An opencode pane that shows a different session (tab) than the one its agent was launched on, such as a stale tab left by a failed launch, is flagged with `otherTab` and a `reason`, and its `state` comes from opencode's view of the launched session where possible (`working` if that one is still running). The input box, footer and opencode's tab bar and sidebar are left out of `output` (and out of `read_terminal_output`), and by default it holds only the lines added since that pane was last returned to the same caller (`outputIsNew`; `unchanged: true` if there is nothing new). It recognises Claude Code and opencode permission and trust prompts: by default it returns as soon as one pane is waiting on one (`needsApproval`, with the prompt's text). With `waitThroughApprovals` it keeps watching until the prompt has been answered and the pane settles, but a prompt still unanswered after `maxApprovalWaitSeconds` (default 180) ends the wait anyway, with `approvalPendingMinutes`, so the user can be reminded instead of the caller waiting silently. |

If `sessionId` is left out, these act on the active session of the frontmost window, as in the original server.

`write_to_terminal` waits until the pane goes quiet, which suits shell commands. In a pane running Claude, that means waiting for the whole reply. To talk to several Claude panes in parallel, send to all of them with one `send_to_sessions` call, then collect the replies with one `wait_for_sessions` call. The total wait is about the slowest reply, not the sum.

Text and Return are sent as two separate keystrokes, 300 ms apart (set `ITERM_MCP_SUBMIT_DELAY_MS` to change it). Claude Code treats text that arrives in one burst as a paste, and a newline inside a paste is inserted rather than submitted, so sending them together sometimes left messages unsent.

The server finds "the pane Claude is running in" from `ITERM_SESSION_ID`, which iTerm sets in every shell and which the server inherits from Claude Code. If Claude isn't running inside iTerm (Claude Desktop, for example), `"current"` splits the focused pane instead. `launch_agent` refuses to start an agent in the server's own pane.

### Session management
| Tool | Parameters | What it does |
| --- | --- | --- |
| `create_session` | `workers?` (1-12), `layout?` (`"auto"`, `"side"`, `"bottom"`, `"window"`), `addTo?`, `location?` (`"current"`, `"window"` or `"tab"`, default `"current"`), `rows?` (1-3, default 1), `columns?` (1-4, default 1), `profile?`, `sessionId?` | With `workers: N`, opens exactly N panes for agent workers, grouped together, and returns only those. It reads your pane's size: up to about 4 workers stack beside your pane, 5-6 go below it, and more (or any that wouldn't stay at least 80x12 characters) go to a new window, planned at that window's real size. Your pane keeps at least half the window and at least 80x20. `addTo` adds workers to an existing group by splitting one of its panes, so your pane isn't split again. Without `workers`, it splits a pane into a `rows` x `columns` grid. With `"current"` it splits the pane Claude is running in, in place: that pane stays top-left (marked `isOriginal: true`) and keeps focus, and the other panes are new. `sessionId` picks a different pane to split. `"window"` and `"tab"` open a fresh window or tab instead. Returns each pane's `row`, `column` and `sessionId`. |
| `list_sessions` | `projectId?` | Lists every pane in every window and tab, with its `windowId`, `tabIndex`, `sessionId`, `name`, `tty` and `isCurrent`. Panes in a project also show `projectId` and `label`, and the server's own pane is marked `isSelf`. `projectId` lists only that project's panes. |
| `close_session` | `sessionId` | Closes one pane. |
| `create_sessions` | `layouts` (array of `create_session` arguments) | Makes several grids in one call, for example your own pane split plus a second window. Layouts run in order, since each can change which window is current. |
| `close_sessions` | `sessionIds` | Closes several panes at once. |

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
| `get_project` | `projectId`, `outputLines?` (0-200) | Shows each session in the project, whether its pane is still open, and optionally its last N lines of output. |
| `add_session_to_project` | `projectId`, `sessionId`, `label`, `kind?` (`"agent"` or `"shell"`), `role?`, `workingDirectory?`, `notes?` | Adds a session to a project (a session belongs to at most one) and names the pane `<project> · <label>`. |
| `remove_session_from_project` | `projectId`, `sessionId` | Removes a session from a project without closing it. Its brief file is kept. To restart an agent, use `relaunch_agent` instead. |
| `delete_project` | `projectId`, `closeSessions?` | Deletes the project. If `closeSessions` is `true`, also closes its open panes, concurrently. If any pane fails to close, the project is kept. |
| `launch_agent` | `sessionId`, `workingDirectory`, `prompt?` or `promptFile?`, `label?`, `role?`, `projectId?`, `extraArgs?`, `model?`, `command?` | Runs `cd <dir> && claude --name '<pane name>' [extraArgs]` in the pane. `prompt` is saved to a brief file first, so long multi-line prompts are safe. The brief is not passed on the command line (it would fire before any trust or permission prompt is answered and be lost): once the pane shows Claude's input box with no prompt up, the server types "Your starting brief is in <file>. Read it now and follow it." (`opencode` gets it with `--prompt`, since it has no trust prompt to wait for; other commands get it as an argument). Registers the pane in the project. Returns immediately. `promptFile` uses an existing file as the brief, so several agents can share one. A brief may contain `{{label}}`, `{{role}}`, `{{teamFile}}`, `{{sessionId}}`, `{{projectId}}`, `{{projectName}}` and `{{workingDirectory}}`; each agent gets its own copy with them filled in. Agents in a project start with `--add-dir` for the project folder, so they can read the team file without a permission prompt. Labels must be unique within a project. |
| `launch_agents` | `agents` (array of `launch_agent` arguments) | Starts several agents at once, concurrently. Each entry succeeds or fails on its own. The same pane, or the same label in one project, twice in a batch is rejected. |
| `relaunch_agent` | `sessionId`, `model?`, `extraArgs?`, `command?`, `projectId?` (plus `workingDirectory?`, `promptFile?`, `label?`, `role?` for a pane outside any project or to change them) | Restarts the agent in a pane with the same label, role, brief, working directory and project entry: presses Ctrl-C until the agent process has exited, then launches it again from its brief, optionally on another model or with other flags (same checks and result as `launch_agent`). An opencode session that never got a reply is deleted, so failed starts don't pile up as tabs. The new agent doesn't keep the old conversation. |
| `set_agent_model` | `sessionId`, `model` (not for `"cancel"`), `when?` (`"now"`, `"after-status"` or `"cancel"`) | Switches a running worker to another model in place, keeping its conversation: opencode workers through opencode's API (`POST /api/session/{id}/model`), Claude Code by typing `/model <name>` (only when it's idle). For opencode the model is checked against `opencode models` in the worker's directory first, like at launch. With `"after-status"` the server switches once the worker writes its next `STATUS:` line, e.g. "move it to Sonnet when the plan is done". Scheduled switches are kept in memory, so a server restart drops them; `"cancel"` drops a pane's pending switch, and `get_project` lists pending ones as `scheduledModelSwitches`. |
| `retask_agent` | `sessionId`, `prompt` or `promptFile`, `role?`, `projectId?` | Gives a running worker its next task (a new phase, e.g. plan then implement) without restarting it: writes the brief to `briefs/<label>--<pane>--phase-N.md`, updates the worker's role and phase in the team file, retires its current STATUS line (stored as `retiredStatus`, so `wait_for_sessions`, `watch_project` and worker events don't take it for the new task's result), and types "New task: read <brief>" into the worker. |
| `watch_project` | `projectId` or `projectIds`, `sessionIds?` (extra panes), `timeoutSeconds?` (default 60), `outputLines?` (default 30), `returnOn?` (`"status"` or `"settled"`, default `"status"`), `stoppedSeconds?` (default 60), `waitThroughApprovals?` | Watches every live agent in one or more projects, plus any extra panes, and returns as soon as one needs you: it wrote a `STATUS:` line, is waiting on a prompt, can't work (`model-unavailable`, `unsent`), or has stopped working for `stoppedSeconds` without a `STATUS:` line. Short pauses between an agent's steps don't end the wait (`returnOn: "settled"` brings back the old behaviour of returning on any pause). Results are labelled (`project/label` when watching several projects), panes with news first. |

#### Team file and sender markers

Each project has a shared team file at `~/.iterm-mcp/projects/<id>/TEAM.md`. It holds the orchestrator's general context, a roster of every member with their role, repo and pane, the rules for who is talking, and how workers send requests to the orchestrator (when asked, when blocked, or before a change that could affect the whole project). The server rewrites it whenever the project changes.

When `send_to_sessions` or `write_to_terminal` types into an agent in a project, the server puts the sender in front: `[from orchestrator]`, or a member's label such as `[from p2]`. Each Claude session runs its own copy of the server, which knows its own pane, so the sender comes from the project registry, not from the model. Text you type yourself has no marker, so agents can tell the orchestrator, other agents and you apart. Shell panes get their text unchanged. A model could still try to fake a marker, but the real one always comes first.

Projects are saved in `~/.iterm-mcp/projects.json` and briefs in `~/.iterm-mcp/projects/<id>/briefs/`. Set `ITERM_MCP_HOME` to use another folder.

Workers run the same agent CLI as the orchestrator: if the server was started by Claude Code they run `claude`, and if it was started by opencode they run `opencode`. The server finds out by looking for the nearest `claude` or `opencode` process above it, then at the `CLAUDECODE` / `OPENCODE` environment variables, and falls back to `claude`. opencode workers get their brief with `opencode --prompt "<brief>"` (opencode has no trust prompt to wait for) and don't get `--name` or `--add-dir`, which opencode doesn't have. `ITERM_MCP_AGENT_COMMAND`, or `command` on a single launch, overrides the choice. `launch_agent` assumes the pane's shell is bash or zsh.

Workers run Claude Sonnet 5.5 (`claude-sonnet-5-5`) by default, whichever CLI they use. Set `ITERM_MCP_WORKER_MODEL` to change the default for every launch, or pass `model` to `launch_agent(s)` for one worker. `default` leaves the model to the CLI, and a `--model` in `extraArgs` wins. The same value works for both CLIs: Claude Code gets `--model <name>` (any `provider/` prefix dropped), and opencode, whose TUI has no `--model` flag, gets its session created with that model before it starts (`anthropic` is assumed when no provider is given; use `provider/model` for others). If opencode can't set the model, the worker starts with opencode's default and the launch result says so. Before starting an opencode worker, the server checks the model against `opencode models` run in its working directory, which applies that repo's config and `policies`: if the same model is only available through another provider (say `openrouter/anthropic/claude-opus-5.5` for `claude-opus-5-5`), that one is used and the result has a warning; if it isn't available at all, the entry fails before anything is typed, listing models of the same family to pick from. After starting it, the server watches the pane until opencode takes the brief (a few seconds). If opencode shows the model as "(unavailable)" or leaves the brief sitting in its input box, the entry comes back `ok: false` with `launched: true`, a `state` (`model-unavailable` or `unsent`) and the reason; the agent is running and registered, so fix it in place with `relaunch_agent`.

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
| `worker.attention` | A worker needs someone: a permission or trust prompt, `STATUS: needs-input` or `blocked`, a model it can't use, or it stopped for 10 minutes without a STATUS line. |
| `worker.done` | A worker wrote `STATUS: done`. |
| `worker.status` | A worker wrote any new STATUS line. |

Arguments: `projectId?` (default every project) and `labels?`. Each event's `data` has `projectId`, `label`, `sessionId`, `kind`, `state`, `status?`, `reason?` and `confidence: "confirmed"`.

- **Confirmed states only.** A monitor reads the agent panes every 4 seconds and reports a state only after seeing it on two polls in a row. `unsent` and `starting`, which are guesses, never produce events.
- **Durable.** Every event is appended to `$ITERM_MCP_HOME/projects/<id>/events.jsonl` and every delivery carries a cursor (heartbeats too). A client that resubscribes with its cursor after a restart gets what it missed. What the monitor last reported per pane is kept in `monitor.json` next to it, so a change made while no server was running is reported on the next poll. If the events after a cursor are gone (the log is trimmed past 5,000 entries, or they are older than `maxAgeMs`), the stream starts with `truncated: true`.
- **One monitor.** The monitor runs only while some client has a stream open, and only in one server process at a time (`$ITERM_MCP_HOME/monitor.lock`), since Claude Code starts a copy of this server for every agent.

In opencode: `tools.opencode.list_mcp_events({ server: "iterm-mcp" })`, then `tools.automation.create({ trigger: { type: "event", server: "iterm-mcp", event: "worker.attention", args: { projectId } }, action: ... })`. The `iterm-project-status` skill has ready-made automations, including a 10-minute safety-net timer.

## A2A tasks (opt-in)

By default the orchestrator hands work to workers by typing into their panes and works out what happened by reading the screen. With `ITERM_MCP_A2A=1` (set it where the server starts; it is passed on to the workers it launches) they also exchange **tasks**: assignments, questions, answers, status and results as structured records instead of screen text. Panes, the user typing into them and screen watching stay: they remain the health check for what a worker can't report itself (permission prompts, crashes).

Tasks are stored as [A2A v1.0.0](https://a2a-protocol.org/v1.0.0/specification) `Task` objects (task states, message history, artifacts, `Part`s) as files under `$ITERM_MCP_HOME/projects/<id>/tasks/`, shared by every server process, so they survive any agent restarting. The caller's label comes from its pane, never from tool arguments. A new task or a reply types one short line (`[from orchestrator] T-7: <summary>`) into the other agent's pane to wake it; the orchestrator's pane is never typed into.

| Tool | A2A operation | What it does |
| --- | --- | --- |
| `task_send` | `SendMessage` | Sends a task to one or more members (`to`, `message`, `contextId?`); one task per recipient. |
| `task_get` | `GetTask` | The whole task: state, history, artifacts. |
| `task_list` | `ListTasks` | Lists tasks, newest update first, with filters (`contextId`, `state`, `from`, `to`, `statusTimestampAfter`) and paging (`pageSize`, `pageToken`). The orchestrator sees every task; others see the tasks they sent or were assigned. |
| `task_update` | status and artifact updates | The assignee sets `working`, `input-required`, `auth-required`, `completed`, `failed` or `rejected`, with a message and artifacts. |
| `task_reply` | `SendMessage` with a task id | The sender or orchestrator answers a question or adds to a task. |
| `task_cancel` | `CancelTask` | Cancels a task. |
| `task_wait` | `SubscribeToTask` / `ListTasks` | Waits (at most 60 s) for a watched task to change, and returns early when an assignee needs attention. |

The tools are listed only when the flag is on. With it on, every change is also a `task.updated` event (see "Worker events"), the monitor flags a task whose worker went quiet without updating it (`stalled`, reported as a `worker.attention` event), the team file tells workers how to handle tasks, and the skills use the task tools. `projects/<id>/a2a-log.md` has one line per change: the `iterm-fanout` skill offers a pane that runs `tail -f` on it, so you can follow the team without expanding tool results.

Phase 2 (not in this release) serves the same store over the A2A protocol binding, with an Agent Card per member, so remote or headless A2A agents can join a project next to pane workers. Design and conformance notes: [docs/a2a-design.md](docs/a2a-design.md).

The tools are also a custom A2A protocol binding (`mcp-tasks`): `task_send` is `SendMessage`, `task_list` is `ListTasks`, `task_wait` stands in for `SubscribeToTask`, and streaming, push notifications and the extended card are declared unsupported. `task_send` gives a task the project's `contextId` unless you pass another. The binding's spec, with examples, is [docs/a2a-binding.md](docs/a2a-binding.md).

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
| `iterm-fanout` | Reads a design doc, groups its action items into at most 6 parallel workers (or the number you give), shows you the plan, then creates a project, splits your current pane into a grid (your session stays top-left), and launches a Claude worker in each pane with a standalone brief. Workers end their turns with a `STATUS: done / blocked / needs-input` line. |
| `iterm-spawn` | Splits your pane and starts a Claude session (or a shell) beside you for a single task, or opens a tab or window if you ask. |
| `iterm-project-status` | Reads every pane in a project and reports which workers are working, done, blocked, or waiting on you. When you ask, it messages one or many workers in parallel and gathers their replies. When a worker reports done, it checks the repo for uncommitted or unpushed work and asks whether to close that worker's pane; it closes only the ones you approve. |
| `iterm-project-teardown` | Checks for busy workers and uncommitted or unpushed work, asks you, then closes panes and deletes the project. Claude may start it when every worker is done, but it never closes anything without your yes. |

Install them as symlinks in `~/.claude/skills`, so `git pull` keeps them current:

```bash
yarn install-skills
```

The skills refer to the tools as `mcp__iterm-mcp__<tool>`, so register the server under the name `iterm-mcp` as shown above. They pre-approve only the read-only and bookkeeping tools. `create_session(s)`, `launch_agent(s)`, `write_to_terminal`, `send_to_sessions` and `close_session(s)` still ask for permission, unless you allow them in your Claude Code settings.

To keep the orchestrator from stopping for its own permission prompts during a long run, allow the tools it uses in a loop. For example, in `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__iterm-mcp__wait_for_sessions",
      "mcp__iterm-mcp__read_terminal_output",
      "mcp__iterm-mcp__get_project",
      "mcp__iterm-mcp__send_to_sessions"
    ]
  }
}
```

Allowing `send_to_sessions` lets the orchestrator type into worker panes without asking. Leave `close_session(s)` and `send_keys` on ask.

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

Set `ITERM_MCP_TRACE=<file>` to log every tool call as one JSON line. Agents
started with `launch_agent(s)` inherit `ITERM_MCP_TRACE`, `ITERM_MCP_HOME` and
`ITERM_MCP_WORKER_MODEL` from the server that launched them.

### Debugging

Since MCP servers communicate over stdio, debugging can be challenging. We recommend using the [MCP Inspector](https://github.com/modelcontextprotocol/inspector), which is available as a package script:

```bash
yarn run inspector
```

The Inspector will provide a URL to access debugging tools in your browser.
