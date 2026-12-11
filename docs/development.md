# Development

For what each folder does and how requests flow, read [architecture.md](architecture.md). Tests: [test/README.md](../test/README.md).

```bash
yarn install
yarn build       # tsc; `yarn watch` rebuilds on change
yarn typecheck   # type-checks src/ and test/
yarn test
```

Before committing, build, typecheck and test must pass. The tests include a layer check (`test/unit/layers.test.ts`): a folder may import only from itself and the folders below it, and only through that folder's `index.ts`. Add a name to the `index.ts` when another folder needs it. A new import that points upward, or past an `index.ts`, fails the test. For import cycles run `npx madge --circular --extensions ts src`.

## Measuring token cost

`yarn measure` reports what agents pay for (the tool list, server instructions and skill descriptions every turn; skill files, team-file rules and sample tool replies when used), in bytes and ~tokens (bytes / 4). It runs offline, without iTerm, so you can compare before and after a change. `--no-build` skips the build; `--json` is for scripts.

## Evals

Both need a Mac and iTerm2.

- End-to-end: a headless orchestrator plays a multi-agent guessing game in real panes and a grader scores the run: `evals/run.sh --players 3`. See [evals/README.md](../evals/README.md).
- Routing: realistic prompts run headless in Claude Code and opencode with `ITERM_MCP_DRY_RUN=1` (no panes open), checking whether the agent picks iTerm workers or a subagent, and whether it hands work off instead of doing it itself, with its tokens and cost: `node evals/routing/run.mjs --cli opencode --repeat 3`. `--target <worktree>` tests another checkout (also on `evals/run.sh`). See [evals/routing/RESULTS.md](../evals/routing/RESULTS.md) and [evals/README.md](../evals/README.md).

## Environment variables

| Variable | Effect |
| --- | --- |
| `ITERM_MCP_HOME` | Where projects, tasks and tokens live (default `~/.iterm-mcp`). |
| `ITERM_MCP_TRACE=<file>` | Logs every tool call as one JSON line, with how many `osascript`, `ps` and `opencode` processes it started. |
| `ITERM_MCP_ALL_TOOLS=1` | Lists the rarely used tools too (`watch_project`, `send_control_character`, `create_sessions` and the remote-agent and token tools, see `RARE_TOOLS` in `src/mcp/toolSchemas.ts`). The server accepts them either way. |
| `ITERM_MCP_NO_INSTRUCTIONS=1` | Leaves out the server instructions that tell the client when to use iTerm workers (`src/mcp/instructions.ts`). |
| `ITERM_MCP_DRY_RUN=1` | Tool calls run nothing and answer that they were skipped (used by the routing evals). |
| `ITERM_MCP_MAX_WORKERS_PER_TAB`, `ITERM_MCP_MIN_WORKER_COLUMNS`, `ITERM_MCP_MIN_WORKER_ROWS` | Clutter limits for splitting workers in the orchestrator's tab (default 6, 60, 10); read in `src/mcp/handlers/panes.ts` and passed to `SessionManager`. |
| `ITERM_MCP_WORKER_MODEL`, `ITERM_MCP_AGENT_COMMAND` | Default model and command for launched agents. |

Agents started with `launch_agents` inherit `ITERM_MCP_HOME`, `ITERM_MCP_TRACE` and `ITERM_MCP_WORKER_MODEL`.

## Debugging

MCP servers talk over stdio, so use the [MCP Inspector](https://github.com/modelcontextprotocol/inspector): `yarn inspector` prints a URL for its browser UI.
