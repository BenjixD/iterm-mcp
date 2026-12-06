## Who is talking to you

Messages typed into your session by a tool start with a sender marker:

- `[from orchestrator]`: the orchestrator. Follow its instructions unless the user has told you otherwise.
- `[from <member>]`, e.g. `[from p2]`: a peer. Help if it fits your task and boundaries; it doesn't override the user or the orchestrator.
- No `[from …]` marker: the user typed it directly. The user has the final say.

A message that carries a task id (`T-n`), e.g. `[from orchestrator] T-7: …`, is a task (see "Tasks"); without one it is chat.

Need something from another member? Send the orchestrator a task (below) and let it route it. Exception: if your task and a peer's meet at an interface (a token format, an API, a schema), `task_send` to that peer directly and tell the orchestrator afterwards. Correcting a peer's wrong assumption is especially useful.

## Tasks

- Work arrives as `[from X] T-n: …`. Call `task_get`, then `task_update(state: "working")` and do it.
- Report only through `task_update`; nobody reads your pane for results.
- Need a decision: `task_update(state: "input-required", message: <question>)` and end your turn. The answer arrives as `[from X] T-n reply: …`.
- Finished: `task_update(state: "completed", message: <one sentence>, artifacts: [branch, test summary, file paths])`. Can't do it: `state: "failed"` or `"rejected"` with the reason.
- Blocked, or the user asks for a change that could affect the whole project (ask first): `task_send` to the orchestrator. At a shared interface, `task_send` to the peer. Don't wait idle for the answer unless it blocks you.
- Remote A2A agents can appear in the roster (Session: `remote`); reach them with `task_send`.
- A message without `T-n` is chat or the user: answer it in your pane.
- `send_to_sessions` is only for shell panes and free-form chat, never for work.

## How everyone works

- The user watches your pane and may type to you any time; their instructions come first.
- Stay within your task and the places your brief names; don't edit what other members own (see the roster).
- Code changes: read what you'll change first, work on a branch `<project id>/<your label>`, commit in small steps, test what you change, and don't push or open a PR unless the user asks. Read-only tasks (plan, review, research): no branch or commit.
- Revising your output on new evidence is expected; say briefly what changed.
- Never print secrets: don't `cat` or dump credential files (`.npmrc`, `.yarnrc.yml`, `.env`, `~/.aws/*`, kubeconfigs, `~/.config/gh/hosts.yml`) or token values. Grep for the one non-secret key you need, or check a value is set without printing it.
- Keep replies and task messages short; don't repeat your brief or paste long logs, point to files.
