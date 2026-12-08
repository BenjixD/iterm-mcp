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
| Orchestrator | The member that plans and assigns work: the pane that created the project. Label `orchestrator`. | `ORCHESTRATOR_LABEL` | `Project.orchestratorSessionId` |
| Agent | A running agent CLI (Claude Code or opencode) in a pane. | `agent` | `agents/agentKind.ts: AgentKind` |
| Worker | An agent member that is not the orchestrator. | `worker` | `Member`, `kind: 'agent'` |
| Brief | The starting instructions an agent gets at launch, as a file. | `briefPath` | `Member.briefPath` |
| Task | Work one member gives another: an A2A task with state, messages and artifacts. | `taskId` (`T-n`; `R-n` for a remote agent's) | `a2a/types.ts: Task` |
| Caller | The member making a tool call, found from the calling pane, never from arguments. | `caller` | `tasks/types.ts: Caller` |
| Team file | `TEAM.md`: the project's context, roster and task rules. | `teamFile` | `projects/teamFile.ts` |
| Agent Card | The A2A description of one member. Holds no pane ids or paths. | `agentCard` | `a2a/types.ts: AgentCard` |
| Daemon | The one `iterm-mcp-a2a` process per home. Serves A2A on loopback, is the only writer of tasks, runs the pane monitor. | `daemon` | `a2a/daemon.ts: Daemon` |
| Event | An entry in a project's append-only log: `task.updated` or `worker.attention`. Pushed to MCP clients. | `event` | `events/EventLog.ts: LoggedEvent` |
| Remote agent | An A2A agent outside iTerm, with no pane. | `remote` | `Member`, `kind: 'remote'` |
| Token | A bearer credential naming the caller. Member tokens (local panes) don't expire; remote tokens do. | `token` | `auth/TokenStore.ts` |
| Home | Where files live: `$ITERM_MCP_HOME`, default `~/.iterm-mcp`. | `home` | `shared/paths.ts: defaultHome()` |

Two words need care. **Context** is either the project context (text for the team, `project.context`) or the context id (`contextId`, groups a project's tasks). **Agent session** (`agentSessionId`) is opencode's own conversation id, not a pane.

## 2. Name audit

### Synonyms and overloaded words

| In use | Problem | Canonical |
| --- | --- | --- |
| `sessionId`, `paneId(s)`, `ownSessionId` | Three names for one id; `ownSessionId` is the caller's | `sessionId`; `paneId(s)` goes; `ownSessionId` becomes `callerSessionId` |
| `ProjectSession`, `Project.sessions`, `addSession` | "Session" also means a member | `session` means a pane only; the member type is `Member` (the persisted key `sessions` stays) |
| `worker`, `agent`, `member` | Used interchangeably | member = anyone, agent = the CLI, worker = non-orchestrator agent member |
| `name`, `label`, `paneName` | Title vs id vs pane title | `name`: a project's title. `label`: a member's id. `paneTitle`: a pane's title |
| `brief`, `prompt`, `promptFile` | Three words for the launch input | **brief** in code; the tool fields keep their names |
| `Caller` (twice), `CallerContext` | Three types for "who is calling" | one `Caller` in `tasks/`; terminal keeps a small `CallerPane` |
| `target`, `recipient`, `assignee`, `to` | Several names for the receiving end | `assignee` |
| `TaskState`, `ShortState`, `PaneState` | Three "state"s, two spellings of one | `TaskState` (stored); `TaskStateName` (tool spelling); `PaneStatus` |
| `CommandExecutor` vs "executor API" | Two unrelated executors | `CommandExecutor` becomes `TerminalWriter`, `TtyOutputReader` becomes `TerminalReader` |
| `RemoteMember`, `SessionKind` | Names misdescribe: a field type, a member kind | `RemoteInfo`, `MemberKind` |
| `auth/members.ts` | It handles tokens | `memberTokens.ts` |
| `'orchestrator'` literal | Same string as `ORCHESTRATOR_LABEL` | always the constant |

Verbs: `get*` returns the thing or `undefined`; `require*` throws if missing; `find*` searches; `ensure*` creates if missing; `read*` reads a file or screen; `fetch*` uses the network.

### Renames by owner

Tool names, tool fields and on-disk keys (`sessionId`, `sessions`, `agentSessionId`, `label`) do not change.

**terminal-io (`terminal/`)**
- `paneIds` becomes `sessionIds`; `ownSessionId()` becomes `callerSessionId()` (41 uses across folders: one mechanical commit).
- `CallerContext` becomes `CallerPane`, and its `pane` becomes `sessionId`.
- `PaneState` becomes `PaneStatus`.
- `CommandExecutor` becomes `TerminalWriter`; `TtyOutputReader` becomes `TerminalReader`; `SendControlCharacter` becomes `ControlCharacterSender`.

**agents-mcp (`projects/`, `shared/`, `agents/`, `mcp/`, `eval/`)**
- `ProjectSession` becomes `Member`; `SessionKind` becomes `MemberKind`; `RemoteMember` becomes `RemoteInfo`.
- `ProjectStore.addSession/removeSession/findSession` become `addMember/removeMember/findMembership` (the project and member of a pane).
- New `projects/members.ts` with `findMemberByLabel`, `findMemberBySessionId`, `membersOf` (orchestrator included). It replaces about 25 hand-written `project.sessions.find(...)`, in other folders too.
- `paneName`, `sessionName` become `paneTitle`; `agentPaneIds()` becomes `sessionIdsOfAgents()`; literal `'orchestrator'` becomes `ORCHESTRATOR_LABEL`.
- One argument parser: merge `optionalString`, `requireSessionId` and `handlers/args.ts` into `shared/args.ts`.
- One launch request type for `LaunchAgentOptions`, `FanoutEntry` and the `agents[]` entry.
- `AgentLauncher` stops building AppleScript: terminal gets `renamePane` and `typeLine`.

**a2a-tasks (`a2a/`, `auth/`, `tasks/`, `events/`)**
- `auth/members.ts` becomes `auth/memberTokens.ts`; `ShortState` becomes `TaskStateName`.
- One `Caller` in `tasks/`, used by `TaskService` and `TaskTools`; locals `target`/`recipient` become `assignee`.
- Move `ItermTaskMeta`, `ItermMessageMeta`, `TEAM_EXTENSION_URI` out of `a2a/types.ts` into `a2a/itermMeta.ts`.
- One `tasks/views.ts` for the tool-facing task shapes (today `compactTask`, `taskView`, `listView`, `updateView`).
- `events/Events.ts` becomes `events/EventHub.ts`; `WorkerEventData.state` becomes a `PaneStatus`.

## 3. Domain model

```
Project ──┬── Member (agent | shell | remote) ── Pane (sessionId; none for remote)
          │     label, role, briefPath, agentSessionId?, remote?
          └── Orchestrator (a Member labelled "orchestrator"; today only a pane id on Project)

Member ──► Token        member or remote; TokenStore keeps hashes
Member ──► Agent Card   built from the member (remote: the card it published)
Project ─► Team file    rendered from the project and its cards
Project ─► Task         from, to, state, messages, artifacts
Project ─► Event log    task.updated | worker.attention
```

On disk under home: `projects.json`, and per project `TEAM.md`, `context.json`, `agents/<label>/agent-card.json`, `tasks/`, `events.jsonl`, `briefs/`, `a2a/{tokens,members}.json`; plus `a2a/daemon.json`.

Shapes to unify:

1. **Finding a member.** About 25 places search `project.sessions` and each treats the orchestrator differently. Shared helpers, plus the orchestrator as a real `Member`, remove the `ProjectSession | 'orchestrator'` union.
2. **Caller.** Three types answer "who is calling".
3. **Task views.** One task is shaped four ways for tools.
4. **Launch request.** `LaunchAgentOptions`, `FanoutEntry` and the schema entry describe one request.
5. **Opencode identity.** `AgentRecord` (every agent this server launched, in a project or not; capped) and `Member.agentSessionId` (a team member's own copy; the orchestrator's comes from `Project.orchestratorAgentSessionId`) both map an opencode session to a pane. Both stay: `projects.json` keeps its keys, and agents outside a project have no member.
6. **Task state.** Two spellings plus `PaneState`.
7. **Protocol vs iterm extension.** `a2a/types.ts` mixes A2A's types with iterm-mcp's metadata.

## 4. Folder map

Layers, lowest first; a folder imports only from itself and earlier folders:

`shared` → `terminal` → `projects` → `events` → `auth` → `tasks` → `agents` → `a2a` → `mcp` → `eval`

Entry points: `src/index.ts`, `a2a/daemon.ts`, `eval/cli.ts`.

| Folder | Purpose | Public interface |
| --- | --- | --- |
| `shared/` | Utilities that know nothing of iTerm or projects. | every file |
| `terminal/` | Everything that touches iTerm: AppleScript, reading and writing panes, sessions, pane state, layout. | `SessionIO`, `SessionManager`, `AgentPanes`, `TerminalWriter`, `TerminalReader`, `ControlCharacterSender`, `ProcessTracker`, `caller.ts`, `paneState.ts`, `layout.ts`, `waitFormat.ts` |
| `projects/` | Projects and members, and the files derived from them (team file, Agent Cards). | `ProjectStore`, types, `members.ts`, `agentCard.ts` |
| `events/` | The per-project event log and the MCP events served from it. | `EventLog`, `EventHub`, event types |
| `auth/` | Who may call the daemon: token storage. | `TokenStore`, `memberTokens.ts` |
| `tasks/` | Task storage and rules, delivery to panes, the worker monitor. | `TaskStore`, `TaskService`, `TaskWaiter`, `views.ts`, `Caller` (types.ts), `WorkerMonitor` |
| `agents/` | Launching and managing agent CLIs: command lines, models, briefs. | `AgentLauncher`, `launchFanout`, `ModelSwitcher`, `opencodeCaller.ts` |
| `a2a/` | The A2A protocol and the daemon: server, executor API, client, remote agents. | `daemonClient.ts`, `A2AClient`, `RemoteGateway`, wire types |
| `mcp/` | The MCP tool surface: tool list, handlers, task and token tools, instructions. | `runTool`, `listTools`, `SERVER_INSTRUCTIONS`, `TaskTools` |
| `eval/` | The eval grader. | none (a bin) |

**Protocol folder.** `a2a/types.ts` and `a2a/contracts.ts` are imported by `events`, `projects` and `tasks`, which sit below `a2a`, so the layer test exempts them. Moving them to a bottom-layer `protocol/` folder removes the exemption.

**Should each folder get an `index.ts`?** Yes for every folder except `shared` and `eval`. It writes the interface down, and the layer test can fail any import from outside a folder that skips `<folder>/index.ts`. Today `agents/` imports AppleScript helpers straight from `terminal/`. The costs are small:
- ESM needs the explicit `./index.js` path, default-exported classes need `export { default as X }`, and types need `export type` (`isolatedModules`). About 100 import lines change, mechanically.
- Loading a barrel loads its folder, but the server loads nearly everything anyway.
- Cycles stay unlikely if files import siblings directly, never their own `index.ts`, and only higher layers import a lower layer's barrel. The cycle check already runs on every edge.
- `a2a/daemon.ts` stays out of the barrel (it is run as a script and found by file name). Tests may import internals.

## 5. How a request flows

### `launch_agents`

`src/index.ts` receives the call. Under opencode it first works out which pane the call came from and runs it as that caller. `runTool` finds `launchAgents`, which turns the `agents[]` argument into launch requests and passes them to `launchFanout`.

`launchFanout` opens a worker pane for each request without a `sessionId` (`SessionManager` plans the layout from the orchestrator pane's size). Then `AgentLauncher` launches each agent: it writes the brief, picks the model, types the command line into the pane, registers the agent as a member in `ProjectStore` (which re-renders the team file and Agent Cards) and rotates its member token. A pane whose agent never started is closed again.

If a request carries a `task`, the flow waits for the agents to settle and sends each healthy one its task with `task_send`. The handler returns a summary and per-agent results.

### `task_send` from the orchestrator to a worker, and back

`TaskTools` works out the caller from the calling pane, reads its member token, and finds the daemon (`ensureDaemon` starts one if none is running). It posts an A2A `SendMessage` to the worker's member URL with the token as a bearer credential.

In the daemon, the A2A server resolves the token to the sender's label and passes the call to `TaskService`. For a pane worker, `TaskService` creates the task in `TaskStore`, which also logs a `task.updated` event. It then nudges the worker: `SessionIO` types `[from orchestrator] T-7: <summary>` into its pane. For a remote agent, the gateway sends the task over A2A instead and mirrors it as an `R-n` task. The result returns to the caller as the tool result.

The worker's own `iterm-mcp` process then calls `task_get` and `task_update`, which go to the daemon's executor API with the worker's member token. `TaskService` applies each change and logs another event. If the worker goes quiet, `WorkerMonitor` nudges once, then flags the task stalled.

The orchestrator learns of changes through `task_wait`, or under opencode through a subscribed `task.updated` event pushed by `EventHub`. Its pane is never typed into.
