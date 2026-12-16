# Architecture

iterm-mcp is an MCP server and a command line that drive iTerm2 through AppleScript. It knows panes, windows and groups of panes, and nothing about agents, projects or tasks: those live in [agent-teams](https://github.com/BenjixD/agent-teams), which calls this shim. About 2,800 lines of TypeScript.

## Terms

| Term | Meaning |
| --- | --- |
| Pane | One iTerm split. iTerm and the tool names call it a session. `sessionId` is its bare iTerm id (no `w0t1p0:` prefix). Never write `paneId`. |
| Own pane | The pane the server runs in, from `$ITERM_SESSION_ID` (`terminal/ownPane.ts`). Never typed into or closed. Under opencode's shared server it is the pane that started the service, so callers pass `sessionId`. |
| Group | A name a set of panes carry (iTerm user variable `user.itermMcpGroup`), so they open into one tab and close together (`terminal/PaneGroups.ts`). |
| Settle | A pane whose text stopped changing for `settleMs` (`terminal/PaneWaiter.ts`). The only thing `wait_for_sessions` knows. |

The layout code (`layout.ts`, `WorkerPanes`, `SessionManager`, `sessionScripts.ts`) still says *orchestrator* for the pane that gets split and *worker* for the panes it opens: those names are in the `create_session` reply (`orchestratorSessionId`) and the `workers` argument, which callers use, so 2.0 kept them. They mean "the pane being split" and "a new pane", nothing more. One title is special: `PaneGroups.open` and `pane open` refuse a pane titled `orchestrator` unless `spawn` / `--spawn` is passed (`terminal/PaneGroups.ts`), because in agent-teams the orchestrator is the user's own session and gets no pane; only `team start --spawn` passes it.

Verbs: `get*` returns the thing or `undefined`; `require*` throws if missing; `read*` reads a screen.

## Folders

Layers, lowest first; a folder imports only from itself and earlier folders:

`shared` → `terminal` → `mcp` → `cli`

A folder's public interface is its `index.ts`. Other folders import only that, and files inside a folder import their siblings directly. `test/unit/layers.test.ts` checks both rules, the order and that there are no cycles. Entry points: `src/index.ts` (the bin: the CLI for `pane`, `window` and `help`, else `src/server.ts`, the MCP server).

| Folder | Purpose |
| --- | --- |
| `shared/` | Argument parsing, the group lock, home path, spawn counts, package version. Knows nothing of iTerm. |
| `terminal/` | Everything that touches iTerm: AppleScript (`applescript.ts`, `sessionScripts.ts`), reading and writing panes, sessions, layout and worker panes (`WorkerPanes.ts`), pane groups, settle waits. |
| `mcp/` | The tool surface: tool list (`toolSchemas.ts`), handlers, replies, server instructions, tracing. |
| `cli/` | `pane open\|close\|list` and `window close` over `terminal/`. |

## How a request flows

`src/server.ts` receives a `tools/call`, runs it through `runTool`, which finds the handler (`mcp/handlers/{io,sessions}.ts`) and calls `terminal/`: `SessionManager` for panes and windows (`WorkerPanes` for grids of `workers` panes), `SessionIO` and `TerminalWriter` for typing, `TerminalReader` for reading. Each pane operation is one AppleScript run (`applescript.ts` retries transient iTerm errors), and several panes are read or written with one script. With `ITERM_MCP_TRACE` set, every call is logged with how many `osascript` and `ps` processes it started; with `ITERM_MCP_DRY_RUN` set, nothing runs.

The CLI takes the same path from `cli/run.ts` to `SessionManager` and `PaneGroups`, without MCP and without an own pane.
