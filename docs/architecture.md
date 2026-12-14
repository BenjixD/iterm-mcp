# Architecture

iterm-mcp is an MCP server that drives iTerm, plus a daemon that lets agents in iTerm panes hand each other tasks. This page defines the words the code uses, how the main objects relate, what each folder is for, and how two requests flow. Use these names in code, tool descriptions and docs.

## 1. Glossary

Paths are under `src/`.

| Concept | Definition | Name in code | Type |
| --- | --- | --- | --- |
| Pane | One iTerm split. iTerm and the tool names call it a session. "Pane" is its screen; "session" is its identity. | `sessionId` (bare iTerm id, no `w0t1p0:` prefix) | `string` |
| Project | A named team working on one goal. | `projectId` (slug of its name) | `projects/types.ts: Project` |
| Member | Anyone on a project's team: orchestrator, worker, shell pane or remote agent. | `member` | `projects/types.ts: Member` |
| Label | A member's name, unique in its project; also the sender and assignee name in tasks. | `label` | `string` |
| Orchestrator | The member that plans and assigns work: the pane that created the project. Label `orchestrator`. | `ORCHESTRATOR_LABEL` | `Member` from `projects/members.ts: membersOf()` |
| Agent | A running agent CLI (Claude Code or opencode) in a pane. | `agent` | `agents/agentKind.ts: AgentKind` |
| Worker | An agent member that is not the orchestrator. | `worker` | `Member`, `kind: 'agent'`; `workersOf()` |
| Brief | The starting instructions an agent gets at launch, as a file. | `briefPath` | `Member.briefPath` |
| Task | Work one member gives another: an A2A task with state, messages and artifacts. | `taskId` (`T-n`; `R-n` for a remote agent's) | `protocol/types.ts: Task` |
| Caller | The member making a tool call, found from the calling pane or token, never from arguments. | `caller` | `tasks/types.ts: Caller` |
| Team file | `TEAM.md`: the project's context, roster and task rules. | `teamFile` | `projects/teamFile.ts` |
| Charter | The team the user approved: a copy of a template's settings and members, with each member's state (`planned`, `active`, `retired`). Stored in `projects.json`, shown in `TEAM.md`. | `charter` | `projects/types.ts: Charter` |
| Agent Card | The A2A description of one member. Holds no pane ids or paths. | `agentCard` | `protocol/types.ts: AgentCard` |
| Daemon | The one `iterm-mcp-a2a` process per home. Serves A2A on loopback, is the only writer of tasks, runs the pane monitor. | `daemon` | `a2a/daemon.ts: Daemon` |
| Event | An entry in a project's append-only log: `task.updated` or `worker.attention`. Pushed to MCP clients. | `event` | `events/EventLog.ts: LoggedEvent` |
| Remote agent | An A2A agent outside iTerm, with no pane. | `remote` | `Member`, `kind: 'remote'` |
| Token | A bearer credential naming the caller. Member tokens (local panes) don't expire; remote tokens do. | `token` | `auth/TokenStore.ts` |
| Home | Where files live: `$ITERM_MCP_HOME`, default `~/.iterm-mcp`. | `home` | `shared/paths.ts: defaultHome()` |

Two words need care. **Context** is either the project context (text for the team, `project.context`) or the context id (`contextId`, groups a project's tasks). **Agent session** (`agentSessionId`) is opencode's own conversation id, not a pane.

## 2. Naming rules

Tool names, tool fields and on-disk keys (`sessionId`, `sessions`, `agentSessionId`, `label`) are a public contract and keep their spelling. Inside the code:

- **session** names a pane's identity (`sessionId`), never a member. Don't write `paneId`.
- **member** is anyone on the team, **agent** is the CLI, **worker** is a non-orchestrator agent member.
- **name** is a project's title, **label** a member's id, **paneTitle** a pane's title.
- **brief** is the launch input in code, whatever the tool field is called.
- A task has a `from` (sender) and a `to`; name the receiving member `assignee`.
- Task states: `TaskState` is stored, `TaskStateName` is the lowercase tool spelling, `PaneStatus` is what a pane shows.
- Write `ORCHESTRATOR_LABEL`, never the literal.

Verbs: `get*` returns the thing or `undefined`; `require*` throws if missing; `find*` searches; `ensure*` creates if missing; `read*` reads a file or screen; `fetch*` uses the network.

## 3. Domain model

```
Project ──┬── Member (agent | shell | remote) ── Pane (sessionId; none for remote)
          │     label, role, briefPath, agentSessionId?, remote?
          └── Orchestrator (a Member built from the project's own fields)

Member ──► Token        member or remote; TokenStore keeps hashes
Member ──► Agent Card   built from the member (remote: the card it published)
Project ─► Team file    rendered from the project and its cards
Project ─► Task         from, to, state, messages, artifacts
Project ─► Event log    task.updated | worker.attention
```

On disk under home: `projects.json`, and per project `TEAM.md`, `context.json`, `template.md` (with a team), `agents/<label>/agent-card.json`, `tasks/`, `mail.json`, `events.jsonl`, `briefs/`, `a2a/{tokens,members}.json`; plus `a2a/daemon.json`.

The registered members are `Project.sessions` (persisted key); the orchestrator is not in that list, so use `membersOf()`, `findMemberByLabel()` and `findMemberBySessionId()` instead of searching it.

Opencode sessions are mapped to panes twice on purpose: `AgentRecord` covers every agent this server launched, in a project or not; `Member.agentSessionId` is a member's own copy.

## 4. Folder map

Layers, lowest first; a folder imports only from itself and earlier folders:

`shared` → `protocol` → `terminal` → `projects` → `teams` → `events` → `auth` → `worktrees` → `tasks` → `agents` → `a2a` → `mcp` → `cli` → `eval`

A folder's public interface is its `index.ts`. Other folders import only that, and files inside a folder import their siblings directly, never their own `index.ts`. `test/unit/layers.test.ts` checks both rules, the layer order and that there are no cycles. Tests may import internals. Entry points: `src/index.ts` (the bin: the CLI for `pane` and `window` commands, else `src/server.ts`, the MCP server), `a2a/daemon.ts` and `a2a/stopHook.ts` (run as scripts, so not in the `a2a` barrel; the second is the Stop hook of Claude workers, see [a2a](a2a.md)), `eval/cli.ts`.

| Folder | Purpose | Main exports of its `index.ts` |
| --- | --- | --- |
| `shared/` | Utilities that know nothing of iTerm or projects. | argument parsing, ids, paths, atomic writes, project lock, spawn counts |
| `protocol/` | The vocabulary of A2A and of the daemon: wire types, iterm metadata, daemon and executor contracts. No behavior to speak of. | `Task`, `AgentCard`, `itermMeta`, `DaemonInfo`, `ExecutorMethod` |
| `terminal/` | Everything that touches iTerm: AppleScript, reading and writing panes, sessions, pane groups, pane state, layout. | `SessionIO`, `SessionManager`, `PaneGroups`, `AgentPanes`, `TerminalWriter`, `TerminalReader`, `ControlCharacterSender`, caller and pane-state functions |
| `projects/` | Projects and members, and the files derived from them (team file, Agent Cards). | `ProjectStore`, `Project`, `Member`, member and card helpers |
| `teams/` | Team templates and the charter: the template file format, installing the shipped samples into `~/.config/iterm-mcp/templates/`, the `INDEX.md`, building a project's charter, filling a `launch_agents` entry from the charter member it names. | `parseTemplate` (in `format.ts`), `loadTemplate`, `setUpTemplates`, `buildCharter`, `markCharterMember`, `expandMember` |
| `worktrees/` | A member's git worktree: prepare at launch, clean up and retire at close. | `prepareWorktree`, `cleanupWorktree`, `maybeRetire` |
| `events/` | The per-project event log and the MCP events served from it. | `EventLog`, `EventHub`, event types |
| `auth/` | Who may call the daemon: token storage. | `TokenStore`, member token functions |
| `worktrees/` | A member's git worktree: made at launch, removed when it ends cleanly (clean, pushed, not in use; never forced), and the retiring of finished workers with `HISTORY.md`. | `prepareWorktree`, `cleanupWorktree`, `maybeRetire`, `retireIfDue` |
| `tasks/` | Task storage and rules, the mailbox of unread tasks (`MailBox`), the worker monitor that delivers pointers to idle panes. | `TaskStore`, `TaskService`, `MailBox`, `WorkerMonitor`, `Caller`, sender marks, views |
| `agents/` | Launching and managing agent CLIs: command lines, models, briefs. | `AgentLauncher`, `launchFanout`, `ModelSwitcher`, the opencode caller functions |
| `a2a/` | The A2A server and client and the daemon. | `ensureDaemon`, `addRemoteAgent`, `errorNameFor`, `stopHookCommand` |
| `mcp/` | The MCP tool surface: tool list, handlers, task and token tools, instructions. | `runTool`, `listTools`, `SERVER_INSTRUCTIONS`, tool errors, tracing |
| `cli/` | The command line (`pane open\|close\|list`, `window close`) over `terminal/`. | `runCli`, `isCliInvocation` |
| `eval/` | The eval grader. | none: nothing imports it, `cli.ts` is a bin |

## 5. How a request flows

### `launch_agents`

`src/server.ts` receives the call. Under opencode it first works out which pane the call came from and runs it as that caller. `runTool` finds `launchAgents`, which turns the `agents[]` argument into launch requests and passes them to `launchFanout`.

`launchFanout` opens a worker pane for each request without a `sessionId` (`SessionManager` plans the layout from the orchestrator pane's size). Then `AgentLauncher` launches each agent: it writes the brief, picks the model, types the command line into the pane, registers the agent as a member in `ProjectStore` (which re-renders the team file and Agent Cards) and rotates its member token. A pane whose agent never started is closed again.

If a request carries a `task`, the flow waits for the agents to settle and sends each healthy one its task with `task_send`. The handler returns a summary and per-agent results.

### `task_send` from the orchestrator to a worker, and back

`TaskTools` works out the caller from the calling pane, reads its member token, and finds the daemon (`ensureDaemon` starts one if none is running). It posts an A2A `SendMessage` to the worker's member URL with the token as a bearer credential.

In the daemon, the A2A server resolves the token to the sender's label and passes the call to `TaskService`. For a pane worker, `TaskService` creates the task in `TaskStore`, which also logs a `task.updated` event. It then records the change as unread mail for the worker (`MailBox`, `mail.json`); nothing is typed. For a remote agent, the gateway sends the task over A2A instead and mirrors it as an `R-n` task. The result returns to the caller as the tool result.

The worker's own `iterm-mcp` process then calls `task_get` and `task_update`, which go to the daemon's executor API with the worker's member token. `TaskService` applies each change and logs another event. Reading a task (`task_get`, `task_list`, `task_wait`) clears its mail. `WorkerMonitor` polls the panes and, once a pane is confirmed idle, delivers one pointer for everything pending, by Stop hook (Claude), hidden message (opencode) or typing (fallback). A task still unread after two pointers or ten minutes raises `worker.attention` `unread`; an idle worker with an open task it did not update gets one reminder, then the task is flagged stalled.

The orchestrator learns of changes through `task_wait` (answered by `TaskWaiter`), or under opencode through a subscribed `task.updated` event pushed by `EventHub`. Its pane is never typed into.
