# Improvement plan: iTerm workers vs subagents

Goal: agents pick iTerm workers when the user would want to see, steer, fork or
continue the work, and pick subagents for short lookups whose result only the
orchestrator needs. Then make iTerm workers cheap, readable and right-sized.

## Tracks and how each is measured

| Track | Question | Eval | Metric |
| --- | --- | --- | --- |
| 1. Routing | iTerm worker or subagent? | `evals/routing/run.mjs`: realistic prompts, headless, iterm-mcp in dry-run, stops at the first decisive step | pass rate per CLI (opencode, Claude Code), repeated runs |
| 2. Worker count | How many workers for an effort? | `evals/routing/run.mjs --scenarios evals/routing/sizing.json`: fan-out stops at its "confirm the plan" table | workers proposed vs the expected range |
| 3. Token spend | What does a worker run cost the orchestrator? | `evals/run.sh` (guess-game, end to end) | orchestrator cost, input tokens per tool result, worker brief size |
| 4. Layout | Can the user follow the workers? | live layouts in iTerm plus screenshots | orchestrator pane size, workers grouped together, readable pane width |
| 5. Interaction | Is talking to workers as easy as a subagent call? | guess-game eval | tool calls per round, seconds per round |

## Levers

- **Server instructions** (`src/instructions.ts`): both CLIs put them in the
  system prompt, so they're always in view at decision time. This is the main
  routing lever. Keep it short.
- **Skill descriptions**: lead with user intent ("other sessions", "workers I
  can follow"), not the mechanics.
- **Tool results**: return only what the next step needs (new output, state,
  status line). This lever is for tokens.
- **Brief boilerplate**: move shared rules into the team file once, and keep
  briefs to the task.
- **Layouts**: `create_session` layout presets.

## Loop

1. Baseline every track.
2. Change one lever, re-run the affected eval, and keep the change if it helps
   with no regressions elsewhere (routing passes must not drop on the
   subagent-expected scenarios).
3. Record results in `evals/routing/RESULTS.md`.
4. Stop when routing is ≥ 95% on both CLIs over repeated runs, worker counts
   fall in range, and the token and layout changes have been measured.
