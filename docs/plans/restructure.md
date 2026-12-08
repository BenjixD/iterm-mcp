# Plan: phase-2 folder restructure

Proposal from audit-hygiene for the single phase-2 worker. It is based on the import graph of `src/` at the start of phase 1 (`npx madge --extensions ts src`: 57 files, ~12.7k lines). Phase 1 moves no files, so this plan maps today's paths. Delete this file when phase 2 has landed.

## Status

**Round 2 (done, commit "Move files into the layered folder layout"):** every whole-file move below, plus the matching test moves, with import paths rewritten by a codemod. No content changes beyond import paths, `AgentCard`'s `../../package.json`, the `EventsE2E` repo-root path, `measure-tokens.mjs` build paths, and the `TaskStore` concurrency test (which transpiles source files into a temp folder; it now mirrors the folder layout, so each file the child process needs is listed as `folder/name`). 824 tests pass in 44 suites. Differences from the tables below:

- `a2a/args.ts` (new in round 1) moved to `shared/args.ts`: `TaskService`, `executor` and `taskTools` all use it, and `tasks` may not import `a2a`.
- `a2a/tokenTools.ts` (split from `tokens.ts` in round 1) is now `mcp/tokenTools.ts`; `a2a/tokens.ts` and `a2a/members.ts` are in `auth/`.
- The files that round 3 will split or merge sit whole at the path of their main part: `terminal/ItermScript.ts`, `projects/ProjectStore.ts`, `tasks/WorkerMonitor.ts`, `terminal/WriteResult.ts`, `mcp/ToolError.ts`, `a2a/servedCard.ts`. Their tests moved with them (`terminal/ItermScript.test.ts`, `projects/ProjectStore.test.ts`, `tasks/WorkerMonitor.test.ts`, `terminal/WriteResult.test.ts`, `mcp/ToolError.test.ts`).
- Test helpers: `test/helpers/{paneRunner,a2a,fakeRemoteAgent}.ts`.

**madge after round 2:** one cycle left, `projects/ProjectStore.ts <-> projects/agentCard.ts`. The tokens/members/TaskTools cycle was already gone after round 1.

**Layer check after round 2** (layers as in "Target layout"; `a2a/types.ts` and `a2a/contracts.ts` are exempt; `src/index.ts` is the entry). Two upward imports remain, both for round 3:

- `agents/ModelSwitcher.ts -> mcp/taskTools.ts`
- `projects/agentCard.ts -> a2a/client.ts`

## Left for round 3, by owner

| Owner | Work |
| --- | --- |
| terminal-io (`terminal/`, `shared/`) | Split `terminal/ItermScript.ts` into `applescript.ts`, `paneReads.ts`, `caller.ts` (and the test file the same way). Merge `terminal/WriteResult.ts` (and its test) into `terminal/CommandExecutor.ts`. `shared/spawns.ts`, `shared/args.ts` are theirs to tidy if needed. |
| agents-mcp (`projects/`, `shared/`, `mcp/`, `agents/`) | Split `projects/ProjectStore.ts` into `ProjectStore.ts`, `types.ts`, `teamFile.ts`, plus `shared/paths.ts` (`defaultHome`) and `shared/ids.ts` (`slugify`); break the `ProjectStore <-> agentCard` cycle and the `projects -> a2a/client` import; update `TaskStore.test.ts`'s transpile list for the new files (it is owned by a2a-tasks: tell them). Merge `mcp/ToolError.ts` into `mcp/handlers/shared.ts` (and its test into `Handlers.test.ts`). Remove `agents/ModelSwitcher.ts -> mcp/taskTools.ts` by passing the task sender in as a dependency. |
| a2a-tasks (`a2a/`, `auth/`, `tasks/`, `events/`) | Split `tasks/WorkerMonitor.ts`: `WorkerEventName`, `WorkerEventData`, `AttentionKind` to `events/types.ts`, so `events/Events.ts` stops importing the monitor. Merge `a2a/servedCard.ts` into `a2a/server.ts`. Optionally `withProjectLock` out of `events/EventLog.ts` into `shared/lock.ts`. Keep the `TaskStore` concurrency test's transpile list in step with whoever splits `ProjectStore`. |
| everyone | The import-layer test (round 3 per the team file): the layer order and the two leaf exemptions above. |

The tables below are the original proposal and still describe the final target.

## Problems in today's layout

- `src/` has 36 files at the top level for five unrelated concerns (terminal I/O, agents, projects, tasks, events), next to `a2a/` and `handlers/`. The layers can't be told apart.
- Two hubs with too many dependents: `ItermScript.ts` (21 importers; AppleScript runner, pane-read batching, retry and the "which pane is calling" context in one file) and `ProjectStore.ts` (23 importers; it also holds the types, `defaultHome`, `slugify` and `renderTeamFile`).
- Layering inversions: `ProjectStore -> AgentCard -> ProjectStore`; `EventLog` imports `ProjectStore` only for `defaultHome`; `AgentLauncher` and `handlers/shared` reach into `a2a/members`; `ModelSwitcher` imports `TaskTools`; `Events` imports `WorkerMonitor` only for event names; the token tool runner lives in `a2a/tokens.ts` and imports `TaskTools`.
- One domain spread over two places: tasks are `TaskStore.ts` and `TaskTools.ts` (top level) plus `a2a/TaskService.ts`; A2A wire types are `A2ATypes.ts` (top level) while `a2a/contracts.ts` holds the executor types.
- Tests mirror none of this: 31 flat files in `test/unit/` plus one `a2a/` folder.

## Circular imports (madge)

1. `AgentCard.ts <-> ProjectStore.ts`. `AgentCard` imports `slugify` (a value) and types from `ProjectStore`, and `refreshCard` takes the `ProjectStore` class; `ProjectStore` imports `buildAgentCards`, `writeRemoteCard` etc. from `AgentCard`.
   Fix: `slugify` and `defaultHome` go to leaf modules, the `Project*` types to `projects/types.ts`, and `refreshCard` takes a small `ProjectReader` interface (or moves next to its caller). `agentCard.ts` then depends on leaves only.
2. `a2a/members.ts -> a2a/tokens.ts -> TaskTools.ts -> a2a/members.ts`. `tokens.ts` needs `TaskTools` (and `ensureDaemon`) only for the default arguments of `runTokenTool`.
   Fix: move `TOKEN_TOOL_NAMES` and `runTokenTool` to `mcp/tokenTools.ts`; `tokens.ts` stays a pure `TokenStore`.

Both are already reported to their owners (T-6, T-7). Phase 2 should re-run madge after the phase-1 merges, since the owners may have fixed them already.

## Target layout

Layers, bottom to top. A folder imports only from folders above it in this list (lower layers). `a2a/types.ts` and `a2a/contracts.ts` are pure type/constant leaves and may be imported from anywhere.

`shared` -> `terminal` -> `projects` -> `events` -> `auth` -> `tasks` -> `agents` -> `a2a` -> `mcp` -> `eval`

```
src/
  index.ts          MCP stdio entry; MUST stay (bin: build/index.js)
  a2a/daemon.ts     daemon entry; MUST stay (bin: build/a2a/daemon.js)
  shared/           spawns, paths, ids
  terminal/         iTerm access: AppleScript, panes, sessions, I/O
  projects/         project registry, team file, agent cards
  events/           event log and the MCP events surface
  auth/             member and remote tokens
  tasks/            task store, task rules, sender, worker monitor
  agents/           launching, models, opencode
  a2a/              A2A protocol server/client, remote agents, daemon
  mcp/              tool schemas, handlers, task and token tools, instructions
  eval/             grader (stays: evals/run.sh calls build/eval/cli.js)
```

### shared/

| Current | New | Why |
| --- | --- | --- |
| `Spawns.ts` | `shared/spawns.ts` | Subprocess counter used by terminal, opencode and tracing; a leaf. |
| `ProjectStore.ts`: `defaultHome` | `shared/paths.ts` | `EventLog`, `a2a/*` and `ProjectStore` only want the home dir; today that drags in `ProjectStore`. |
| `ProjectStore.ts`: `slugify` | `shared/ids.ts` | Used by `AgentCard`; breaks cycle 1. |

### terminal/ (terminal-io's files)

| Current | New | Why |
| --- | --- | --- |
| `ItermScript.ts`: `RunAppleScript`, `defaultRunner`, `sleep`, `validateSessionId`, `normalizeSessionId`, `findSessionLines`, `notFoundLine`, `withSession`, the AppleScript handlers, `typeAndSubmitBody`, `escapeAppleScriptLiteral`, `retryTransient`, `isTransientItermError`, `conciseError` | `terminal/applescript.ts` | The one place that builds and runs AppleScript. |
| `ItermScript.ts`: `readPanesScript`, `parsePaneReads`, `readPanes`, `PaneReadBatcher`, `readPaneTtys`, `PaneRead` | `terminal/paneReads.ts` | Reading many panes in one call is a separate job from running a script. |
| `ItermScript.ts`: `CallerContext`, `withCaller`, `callerAgentSessionId`, `callerSource`, `paneFromItermSessionId`, `ownSessionId` | `terminal/caller.ts` | "Which pane is calling" has nothing to do with AppleScript; `Sender`, `TaskTools` and the handlers import only this part. |
| `SessionIO.ts` | `terminal/SessionIO.ts` | Read, wait and write on panes. |
| `SessionManager.ts` | `terminal/SessionManager.ts` | Create, list and close sessions. |
| `TtyOutputReader.ts` | `terminal/TtyOutputReader.ts` | |
| `CommandExecutor.ts` | `terminal/CommandExecutor.ts` | |
| `SendControlCharacter.ts` | `terminal/SendControlCharacter.ts` | |
| `WriteResult.ts` (24 lines) | merge into `terminal/CommandExecutor.ts` | Its only dependency is `CommandExecutor`; one caller. |
| `WaitFormat.ts` | `terminal/WaitFormat.ts` | Formats `SessionIO` wait results. |
| `PaneState.ts` | `terminal/PaneState.ts` | Pure screen classifier; a leaf. |
| `Layout.ts` | `terminal/Layout.ts` | Pure layout planner; a leaf. |
| `ProcessTracker.ts` | `terminal/ProcessTracker.ts` | |
| `AgentPanes.ts` | `terminal/AgentPanes.ts` | Pane/process lookup; depends only on terminal files. |

### projects/

| Current | New | Why |
| --- | --- | --- |
| `ProjectStore.ts`: the class | `projects/ProjectStore.ts` | The registry. |
| `ProjectStore.ts`: `Project`, `ProjectSession`, `ProjectSkill`, `RemoteMember`, `AgentRecord`, `SessionKind` | `projects/types.ts` | Lets `AgentCard`, `TaskStore` and the handlers depend on types without the class. |
| `ProjectStore.ts`: `renderTeamFile` | `projects/teamFile.ts` | Pure rendering of TEAM.md; testable on its own. |
| `AgentCard.ts` | `projects/agentCard.ts` | Cards are built from a project. **`new URL('../package.json', import.meta.url)` must become `'../../package.json'`** or the build breaks. |

### events/

| Current | New | Why |
| --- | --- | --- |
| `EventLog.ts` | `events/EventLog.ts` | Append-only log; also exports `withProjectLock`, which tasks and tokens use (optionally `shared/lock.ts`, if it is a clean cut). |
| `Events.ts` | `events/Events.ts` | The MCP events extension (hub, `serveStream`, `registerEvents`). |
| `WorkerMonitor.ts`: `WorkerEventName`, `WorkerEventData`, `AttentionKind` | `events/types.ts` | `Events` needs only the names; this removes its import of the monitor. |

### auth/

| Current | New | Why |
| --- | --- | --- |
| `a2a/tokens.ts` (minus the tool runner) | `auth/tokens.ts` | `TokenStore`; used by `a2a/server` and `members`. Moves down so `AgentLauncher` doesn't import from `a2a/`. |
| `a2a/members.ts` | `auth/members.ts` | Member-token minting; imported by `AgentLauncher`, `TaskTools`, the handlers. |

### tasks/

| Current | New | Why |
| --- | --- | --- |
| `TaskStore.ts` | `tasks/TaskStore.ts` | Storage. |
| `a2a/TaskService.ts` | `tasks/TaskService.ts` | The task rules; the daemon, executor and server consume it. It depends on terminal, projects and events, never on the HTTP layer. |
| `Sender.ts` | `tasks/Sender.ts` | Resolves who is sending from the caller pane and the project; needs `ProjectStore`, so it is not terminal. Used by `TaskService` and the handlers. |
| `WorkerMonitor.ts` | `tasks/WorkerMonitor.ts` | Reads panes and flags stalled tasks (`TaskStore`, `SessionIO`); runs in the daemon. |

### agents/

| Current | New | Why |
| --- | --- | --- |
| `AgentLauncher.ts` | `agents/AgentLauncher.ts` | Starts agent CLIs in panes. |
| `AgentKind.ts` | `agents/AgentKind.ts` | CLI detection; a leaf. |
| `OpencodeCaller.ts` | `agents/OpencodeCaller.ts` | |
| `ModelSwitcher.ts` | `agents/ModelSwitcher.ts` | Imports `TaskTools` today (an mcp-layer file); take a task-sender function as a dependency instead. |
| `Fanout.ts` | `agents/Fanout.ts` | |

### a2a/ (protocol, daemon, remote agents)

`daemon.ts` and `daemonClient.ts` must stay in one folder: `daemonClient` locates the daemon with `new URL('./daemon.js', import.meta.url)`, and `package.json` points `bin` at `build/a2a/daemon.js`.

| Current | New | Why |
| --- | --- | --- |
| `A2ATypes.ts` | `a2a/types.ts` | A2A wire types; imported by 15 files; a leaf. |
| `a2a/client.ts`, `contracts.ts`, `daemon.ts`, `daemonClient.ts`, `executor.ts`, `follower.ts`, `jsonrpc.ts`, `keychain.ts`, `remote.ts`, `server.ts`, `sse.ts`, `visibility.ts` | same paths | Already in the right place. |
| `a2a/servedCard.ts` (20 lines) | merge into `a2a/server.ts` | One function, one caller. |
| `a2a/members.ts`, `a2a/tokens.ts` | `auth/` | See above. |
| `a2a/TaskService.ts` | `tasks/TaskService.ts` | See above. |

### mcp/

| Current | New | Why |
| --- | --- | --- |
| `index.ts` | `index.ts` | Stays (bin); wiring only. |
| `toolSchemas.ts` | `mcp/toolSchemas.ts` | |
| `instructions.ts` | `mcp/instructions.ts` | |
| `ToolError.ts` (11 lines) | merge into `mcp/handlers/shared.ts` | Used by `index` and `handlers/projects` only. |
| `Trace.ts` | `mcp/trace.ts` | Tool-call tracing; the grader imports it too (`eval -> mcp`, allowed). |
| `Replies.ts` | `mcp/replies.ts` | Shapes tool replies (`projectView`, `paneRow`); depends on `ProjectStore` and `SessionIO`. |
| `TaskTools.ts` | `mcp/taskTools.ts` | The MCP-side client of the daemon (`a2a/client`, `daemonClient`), not task logic. |
| `runTokenTool`, `TOKEN_TOOL_NAMES` (from `a2a/tokens.ts`) | `mcp/tokenTools.ts` | Breaks cycle 2. |
| `handlers/{index,agents,io,projects,sessions,shared}.ts` | `mcp/handlers/` (same names) | |

### eval/

`src/eval/{cli,grade}.ts` stay: `evals/run.sh` and `evals/README.md` call `build/eval/cli.js`. `grade.ts` is 527 lines; splitting it (`parse` / `grade` / `report`) is optional and unrelated to the move.

## Files to split or merge, in one place

| Action | Files | Notes |
| --- | --- | --- |
| Split | `ItermScript.ts` into `terminal/{applescript,paneReads,caller}.ts` | The biggest win: 21 importers shrink to what they use. |
| Split | `ProjectStore.ts` into `projects/{ProjectStore,types,teamFile}.ts` + `shared/{paths,ids}.ts` | Breaks cycle 1. |
| Split | `a2a/tokens.ts` into `auth/tokens.ts` + `mcp/tokenTools.ts` | Breaks cycle 2. |
| Split | `WorkerMonitor.ts` into `tasks/WorkerMonitor.ts` + `events/types.ts` | Removes `Events -> WorkerMonitor`. |
| Merge | `WriteResult.ts` into `terminal/CommandExecutor.ts` | |
| Merge | `ToolError.ts` into `mcp/handlers/shared.ts` | |
| Merge | `a2a/servedCard.ts` into `a2a/server.ts` | |
| Consider | `TaskService.ts` (704 lines), `AgentLauncher.ts` (646), `SessionIO.ts` (587), `a2a/server.ts` (552) | Split only along a seam phase 1 found; not required. |

## Test layout (mirrors src/)

`test/unit/` gets the same folders. A flat test moves next to the module it tests; one that spans modules goes with the highest-level module.

| Current (`test/unit/`) | New |
| --- | --- |
| `ItermScript.test.ts` | `terminal/applescript.test.ts` (+ `terminal/paneReads.test.ts` if split) |
| `SessionIO`, `SessionManager`, `TtyOutputReader`, `CommandExecutor`, `SendControlCharacter`, `WaitFormat`, `PaneState`, `Layout`, `ProcessTracker`, `AgentPanes` `.test.ts` | `terminal/<same name>` |
| `WriteResult.test.ts` | fold into `terminal/CommandExecutor.test.ts` |
| `ProjectStore.test.ts` | `projects/ProjectStore.test.ts`; its team-file cases to `projects/teamFile.test.ts`, its `SERVER_INSTRUCTIONS` case to `mcp/instructions.test.ts` |
| `AgentCard.test.ts` | `projects/agentCard.test.ts` |
| `Events.test.ts`, `EventsE2E.test.ts` | `events/Events.test.ts`, `events/EventsE2E.test.ts` |
| `a2a/tokens.test.ts`, `a2a/members.test.ts` | `auth/tokens.test.ts`, `auth/members.test.ts`; token-tool cases to `mcp/tokenTools.test.ts` |
| `TaskStore.test.ts`, `a2a/TaskService.test.ts`, `WorkerMonitorTasks.test.ts` | `tasks/TaskStore.test.ts`, `tasks/TaskService.test.ts`, `tasks/WorkerMonitor.test.ts` |
| `TaskTools.test.ts` | `mcp/taskTools.test.ts` |
| `AgentLauncher`, `ModelSwitcher`, `OpencodeCaller`, `Fanout` `.test.ts` | `agents/<same name>` |
| `Handlers`, `ToolSchemas`, `Trace`, `Replies`, `SkillRecipes` `.test.ts` | `mcp/<same name>` |
| `ToolError.test.ts` | fold into `mcp/Handlers.test.ts` with the merge |
| `Spawns.test.ts` | `shared/spawns.test.ts` |
| `Grade.test.ts` | `eval/grade.test.ts` |
| other `a2a/*.test.ts` (client, daemon, daemonMonitor, executor, follower, keychain, remote, remoteMembers, server, visibility) | stay in `test/unit/a2a/` |
| `paneRunner.ts`, `a2a/helpers.ts`, `a2a/fakeRemoteAgent.ts` | `test/helpers/` (used from several folders) |
| `test/fixtures/*` | stays; tests load it with `new URL('../fixtures/…', import.meta.url)`, so every test that moves one folder down needs `../../fixtures/…` |

## Mechanical hazards for the move

- ESM imports end in `.js`: every relative import changes; 163 test imports point into `src/`. Use `git mv` so history follows, then a codemod (a script over the import paths, checked by `tsc`), not hand edits.
- `jest.config.cjs` (`testMatch: **/test/unit/**/*.test.ts`, the `.js` mapper) and both tsconfigs already work for nested folders. `collectCoverageFrom` is `src/**/*.ts`. No config change needed.
- Path-relative code: `AgentCard` reads `../package.json` (one more `..`); `daemonClient` finds `./daemon.js` (keep them together). `build/index.js` and `build/a2a/daemon.js` must not move (`package.json` `bin`, the `build` script's `chmod`, the `inspector` script, client configs in the README and `skills/`).
- `evals/run.sh` and `evals/README.md` use `build/eval/cli.js`; keep `src/eval/`.
- Source comments cite doc paths (`docs/a2a-phase2.md` in `a2a/daemon.ts`, `visibility.ts`, `contracts.ts`); phase 3 should update them when it merges the A2A design docs.
- Do all the moves in one commit with no content changes, then the cycle fixes and splits in follow-up commits, so each step builds and passes `yarn test` (832 tests in 44 suites at the start of phase 1).
