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

`yarn measure` reports what agents pay for (the tool list, server instructions and skill descriptions every turn; skill files and sample tool replies when used), in bytes and ~tokens (bytes / 4). It runs offline, without iTerm, so you can compare before and after a change. `--no-build` skips the build; `--json` is for scripts.

## Routing check

`evals/routing/` is the shim's small routing eval: do models open a pane for a dev server (`dev-server`) and keep read-only questions out of panes (the negative controls)? It runs the prompts headless in Claude Code and opencode with `ITERM_MCP_DRY_RUN=1` (no panes open) and needs a Mac with the CLIs installed: `node evals/routing/run.mjs --cli claude --repeat 3`. `--target <worktree>` tests another build. The prompts name files that 2.0 deleted, so the sandbox is a clone of iterm-mcp at tag `v1.2.6`. The worker scenarios and the guess-game eval moved to agent-teams.

## Environment variables

| Variable | Effect |
| --- | --- |
| `ITERM_MCP_HOME` | Where the pane-group locks live (default `~/.iterm-mcp`). |
| `ITERM_MCP_TRACE=<file>` | Logs every tool call as one JSON line, with how many `osascript` and `ps` processes it started. |
| `ITERM_MCP_ALL_TOOLS=1` | Lists the rarely used tools too (`create_sessions`, see `RARE_TOOLS` in `src/mcp/toolSchemas.ts`). The server accepts them either way. |
| `ITERM_MCP_NO_INSTRUCTIONS=1` | Leaves out the server instructions (`src/mcp/instructions.ts`). |
| `ITERM_MCP_DRY_RUN=1` | Tool calls run nothing and answer that they were skipped (used by the routing check). |
| `ITERM_MCP_MAX_WORKERS_PER_TAB`, `ITERM_MCP_MIN_WORKER_COLUMNS`, `ITERM_MCP_MIN_WORKER_ROWS` | Clutter limits for splitting panes in a tab (default 6, 60, 10); read in `src/terminal/layout.ts`. |
| `ITERM_MCP_SUBMIT_DELAY_MS` | Pause between typing text and pressing Return (default 300). |

## Debugging

MCP servers talk over stdio, so use the [MCP Inspector](https://github.com/modelcontextprotocol/inspector): `yarn inspector` prints a URL for its browser UI.
