# Design sketch: A2A between the orchestrator and iTerm workers

Status: sketch, not yet agreed.

## The idea

Today the orchestrator and the workers talk through the terminal. It types
into a pane (`send_to_sessions`), then reads the screen (`wait_for_sessions`,
`watch_project`) and works out what happened from the busy marker and the
`STATUS:` line.

The proposal splits this into two parts:

- **Control plane (iTerm):** opening panes, launching agents, showing the work
  to the user, and letting the user type into a pane.
- **Data plane (A2A):** tasks, replies, status and results, sent as structured
  [A2A](https://a2a-protocol.org) messages instead of screen text.

The orchestrator starts an A2A endpoint for the project, launches workers
through iterm-mcp as it does now, and from then on assigns work and collects
results over A2A.

## One correction to the shape: who is the server

In A2A, the agent that **receives** tasks is the server, and the one sending
them is the client. If the orchestrator only ran "the A2A server", workers
could report to it but it couldn't assign them work. So the orchestrator's
iterm-mcp runs a **gateway** that hosts an A2A endpoint for **every** member,
including itself:

```
http://127.0.0.1:<port>/p/<projectId>/agents/orchestrator/   ← workers send requests here
http://127.0.0.1:<port>/p/<projectId>/agents/p1/             ← orchestrator sends p1 tasks here
http://127.0.0.1:<port>/p/<projectId>/agents/p2/
```

Each member gets an Agent Card (`.../.well-known/agent-card.json`) built from
the roster in `TEAM.md`: label, role, repo, skills. On the wire, every member
looks like an ordinary A2A agent. Behind the gateway, each one is a pane.

## The part A2A doesn't solve: waking a CLI agent

Claude Code and opencode are turn-based TUIs. They don't listen on a socket,
so an A2A message alone can't start a turn in a worker. Something still has to
put text into the session. That leaves three options:

1. **Pane nudge (works today):** the gateway types a short line into the pane:
   `[from orchestrator] New task T-7. Call a2a_get_task("T-7").` The payload
   goes over A2A, and only a pointer goes through the terminal. This keeps the
   current submit and paste workarounds, but the text is short and fixed.
2. **MCP push into the session:** if the CLI accepts notifications from an MCP
   server into a running session (Claude Code has been adding this kind of
   channel support; check what the installed version actually offers), the
   worker's iterm-mcp can deliver the task with no typing at all.
3. **Headless workers:** run `claude -p` or the Agent SDK behind a real A2A
   server. This is clean A2A, but there is no pane for the user to watch or
   steer, which is the main reason this project exists. It could be an option
   for workers nobody needs to watch.

Recommendation: build on option 1, and switch to option 2 per CLI where it is
available. The pane stays the user's view and input, and A2A carries
everything the models act on.

## Flow

```
orchestrator (Claude)            gateway (orchestrator's iterm-mcp)           worker p1 (Claude in pane)
        │ create_project ───────────▶ start HTTP listener, mint tokens
        │ launch_agents ────────────▶ launch pane with A2A_URL + token ───────▶ brief: "use a2a_* tools"
        │ a2a_send(p1, task) ───────▶ Task T-7 [submitted]
        │                             nudge pane ─────────────────────────────▶ a2a_get_task(T-7)
        │                                                                       … works …
        │                             Task T-7 [working] ◀──────────────────── a2a_update(T-7, working, "…")
        │                             Task T-7 [input-required] ◀───────────── a2a_update(T-7, needs input, q)
        │ a2a_wait(any) ◀──────────── returns T-7 + question
        │ a2a_reply(T-7, answer) ───▶ nudge pane ─────────────────────────────▶ continues
        │                             Task T-7 [completed] + artifacts ◀────── a2a_update(T-7, completed, …)
        │ a2a_wait(any) ◀──────────── returns T-7 + artifacts (no screen text)
```

The worker's own iterm-mcp is the A2A **client**. It reads `ITERM_MCP_A2A_URL`
and `ITERM_MCP_A2A_TOKEN`, which `launch_agent` sets on the command line, so
the model never handles the URL or the token.

## New tools

Orchestrator side (replacing `send_to_sessions` / `wait_for_sessions` for agents in a project):

| Tool | What it does |
| --- | --- |
| `a2a_send` | `{ to: label \| label[], message, contextId? }`. Creates one task per worker and nudges each pane. Returns task ids. |
| `a2a_wait` | `{ taskIds? \| projectId, returnWhen: any \| all, timeoutSeconds }`. Long-polls the gateway's task store and returns tasks that changed state, with their messages and artifacts. This replaces `watch_project`. |
| `a2a_reply` | Answers a task in `input-required`. |
| `a2a_cancel` | Cancels a task. The gateway nudges the worker, and can send Ctrl-C as a fallback. |

Worker side:

| Tool | What it does |
| --- | --- |
| `a2a_get_task` | Reads the task: its message history and attached data. |
| `a2a_update` | `{ taskId, state, message?, artifacts? }`. Sets `working`, `input-required`, `completed` or `failed`, and attaches results (for example a branch name, a test summary or a file path). |
| `a2a_send` | A worker messages the orchestrator or another worker. This replaces "put requests in your STATUS line". |

## Mapping today's state onto A2A

| Today (`PaneState` / `STATUS:`) | A2A task state | Source after the change |
| --- | --- | --- |
| `working` (busy marker) | `working` | `a2a_update`, with the busy marker as a fallback |
| `STATUS: done` | `completed` + artifacts | `a2a_update` |
| `STATUS: blocked` | `failed`, or `input-required` with a reason | `a2a_update` |
| `STATUS: needs-input` | `input-required` | `a2a_update` |
| `approval` (permission prompt) | `auth-required` | **screen only**: the worker can't report a prompt it is stuck behind |
| `idle` with no update | stays `working` → gateway flags it as stalled | screen |

Screen reading doesn't go away. It becomes the **health check**, for cases
where a worker can't or won't report: permission prompts, crashes, or a model
that forgot to call `a2a_update`. When a pane goes idle and its task is still
`working`, the gateway nudges once (`You stopped without updating task T-7.`)
and then marks the task stalled.

## Visibility: what the user sees in the panes

Today the full message is typed into the worker's pane, so the user reads it
in one glance. With A2A, the full text lives in a tool result, which the CLI
usually collapses or shortens. Without changes, the user would see:

| Where | What shows | What's hidden |
| --- | --- | --- |
| Worker pane | the nudge line, the `a2a_get_task` call, the worker's own work, its `a2a_update` calls and their arguments | the task text (collapsed tool result) |
| Orchestrator pane | its `a2a_send` / `a2a_wait` calls | workers' replies (collapsed tool result) |

That loses the "watch the team talk" view this project is built around. Four
ways to keep it, and which ones to build:

1. **Summary in the nudge (build).** The nudge carries the sender, the task id
   and the first line of the message, cut to about 120 characters:
   `[from orchestrator] T-7: Add retry to the billing client… (a2a_get_task("T-7") for the full brief)`.
   The text is still short and fixed in shape, so it avoids the paste and
   submit hazards. Replies to `input-required` tasks get the same treatment,
   for example `[from orchestrator] T-7 answer: use exponential backoff…`.
2. **Team log pane (build).** The gateway appends every message, state change
   and artifact to `~/.iterm-mcp/projects/<id>/a2a/log.md`, one readable entry
   each:
   ```
   12:04:11  orchestrator → p1  T-7 submitted   Add retry to the billing client…
   12:09:52  p1 → orchestrator  T-7 input-required   Backoff cap: 30s or 60s?
   12:10:03  orchestrator → p1  T-7 reply   60s
   12:21:40  p1                 T-7 completed   branch feat/retry, 14 tests pass
   ```
   `create_project` with `a2aLog: true` (or the fan-out skill when the user
   asks for it) opens a shell pane in the worker group running
   `tail -f` on that file. The user gets one feed of all A2A traffic across
   workers, and the file doubles as the task history for status reports and
   evals.
3. **The worker restates the task (optional).** A rule in `TEAM.md` asks
   workers to start with one sentence saying what they were asked to do. This
   costs a few tokens per task. Turn it on only if 1 and 2 turn out not to be
   enough.
4. **MCP push instead of the nudge (later).** Where the CLI accepts messages
   pushed from an MCP server into a running session, the message would
   probably appear in the transcript as an incoming message. How each CLI
   shows these still needs checking, and the summary rule from option 1 should
   apply to them as well.

The user typing into a pane directly is unchanged: those turns are visible as
they are today and don't create tasks.

## Where the gateway lives

- **In the orchestrator's iterm-mcp process (simplest):** the gateway dies when
  the orchestrator's Claude session exits. That is acceptable at first, since
  the project is driven from that session.
- **Per-project daemon (later):** `create_project` starts a detached process,
  and its state lives in `~/.iterm-mcp/projects/<id>/a2a/`. Tasks survive
  orchestrator restarts, and `claude --resume` can reattach to them.

Start with the in-process gateway, and persist tasks to disk from day one so
moving to a daemon is cheap.

## Security

- Bind only to `127.0.0.1` on a random port. Write the port to the project
  folder.
- Each member gets a bearer token at launch. The gateway takes the sender from
  the token, not from the message. This is the same rule `Sender.ts` follows,
  so workers can't impersonate the orchestrator.
- The Agent Cards declare the bearer scheme, so an external A2A agent can join
  only if it is given a token.

## What this buys

- **Tokens:** results come back as artifacts and short messages, not 30-40 lines
  of screen per pane per wait. This matters for Track 3 in
  `improvement-plan.md`.
- **Reliability:** completion is explicit, not inferred from the busy marker and
  a regex on the `STATUS:` line.
- **Fewer terminal hazards:** long messages no longer go through paste handling
  or `possiblyUnsent` checks. Only a short, fixed nudge does.
- **Interop:** a remote or headless agent with an A2A endpoint can join a
  project next to pane workers. The orchestrator uses the same `a2a_send` either
  way.
- **History:** a task log per project, which is useful for status reports and
  evals.

## Costs and risks

- **Model compliance:** workers have to call `a2a_update`. Mitigations are a
  short rule in `TEAM.md`, the idle-without-update nudge, and screen fallback.
  Measure this with the guess-game eval before switching the default.
- **Two channels:** the user still types into panes directly, and those turns
  have no task. Don't force them into one. When a worker gets an untasked turn,
  it can still `a2a_send` the orchestrator if the user's input changes its plan.
- **Dependency:** either `@a2a-js/sdk` or a minimal hand-rolled JSON-RPC handler
  on `node:http`. The README promises minimal dependencies, and only a few
  methods are needed (`message/send`, `tasks/get`, `tasks/cancel`, plus SSE for
  `message/stream`), so hand-rolling is reasonable. If the SDK is used, pin a
  version released at least 3 days before install.
- **opencode:** nudges go through the pane the same way, but check that
  opencode exposes the worker's iterm-mcp tools.

## Rollout

1. **Gateway + task store + `a2a_update` / `a2a_get_task`,** with `STATUS:` kept
   as a fallback, summary nudges, and the team log file. Turn it on with
   `ITERM_MCP_A2A=1`.
2. **Orchestrator tools** (`a2a_send` / `a2a_wait` / `a2a_reply`). Update the
   `iterm-fanout` and `iterm-project-status` skills to use them when A2A is on.
3. **Eval:** compare guess-game with and without A2A, on orchestrator tokens,
   seconds per round, and missed or stalled turns. Check the panes and the log
   pane by eye too: can someone follow the team without expanding tool results?
4. **Default on** if it wins. Keep screen-based watching as the health check.
5. **Later:** a per-project daemon, MCP push instead of the pane nudge where the
   CLI supports it, and external or headless A2A members.
