# Development

```bash
yarn install
yarn run build   # tsc; `yarn run watch` rebuilds on change
yarn test
```

Measure what agents pay for (tools/list, server instructions, skill
descriptions every turn; skill files, team-file rules and sample tool replies
when used), in bytes and ~tokens (bytes / 4). It runs offline, without iTerm,
and gives the same yardstick before and after a change:
```bash
yarn measure             # builds first; --no-build to skip, --json for scripts
```

End-to-end evals (on a Mac, from an iTerm2 pane): a headless orchestrator plays a multi-agent guessing game in real panes and a grader scores the run. See [evals/README.md](../evals/README.md).
```bash
evals/run.sh --players 3
```

Routing evals run realistic prompts headless in Claude Code and opencode with `ITERM_MCP_DRY_RUN=1` (no panes open), checking whether the agent picks iTerm workers or a subagent and how many workers it proposes. See [evals/routing/RESULTS.md](../evals/routing/RESULTS.md).
```bash
node evals/routing/run.mjs --cli opencode --repeat 3
node evals/routing/run.mjs --cli opencode --sizing
```

The server sends instructions in its initialize result (`src/instructions.ts`) that Claude Code and opencode put in the system prompt: when to use iTerm workers instead of built-in subagents. `ITERM_MCP_NO_INSTRUCTIONS=1` leaves them out.

To keep the tool list small, `tools/list` leaves out `watch_project`, `add_remote_agent`, `a2a_issue_token`, `a2a_revoke_token` and `a2a_list_tokens` (and the older `launch_agent` and `close_session`, which are folded into `launch_agents` and `close_sessions`). Set `ITERM_MCP_ALL_TOOLS=1` to list the five (needed for remote A2A agents); the server accepts all of them either way, so a client that already knows a name can still call it.

`ITERM_MCP_TRACE=<file>` logs every tool call as one JSON line (with `spawns`: how many `osascript`, `ps` and `opencode` processes the call started). Agents started with `launch_agents` inherit `ITERM_MCP_TRACE`, `ITERM_MCP_HOME` and `ITERM_MCP_WORKER_MODEL`.

#### Debugging

Since MCP servers communicate over stdio, debugging can be challenging. We recommend using the [MCP Inspector](https://github.com/modelcontextprotocol/inspector), which is available as a package script:

```bash
yarn run inspector
```

The Inspector will provide a URL to access debugging tools in your browser.
