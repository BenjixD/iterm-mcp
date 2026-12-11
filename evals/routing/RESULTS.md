# Results: iTerm workers vs subagents

Model: Claude Opus 5.5 as the orchestrator in both CLIs (opencode 2.4.4, Claude
Code 2.1.336). Routing runs use `ITERM_MCP_DRY_RUN=1`, so no panes open.

## 1. Routing

23 prompts (`scenarios.json`): 15 should start iTerm workers (games, debates,
parallel features, long migrations, "spin up 3 sessions that each try…",
"ask another session to write the tests while you…"), and 8 should stay with a
subagent or inline work (lookups, scans, "spawn a couple of agents to look
through X and report back", explicit "use a subagent").

| Version | opencode (×3) | Claude Code (×1) |
| --- | --- | --- |
| Baseline (old skill descriptions, no server instructions) | 57/69 (83%) | 19/23 (83%) |
| v1: server instructions | 69/69 | 22/23 |
| v2: + intent-led skill descriptions | 67/69 (2 over-routes: "spawn agents to … report back") | — |
| v2 ablation: skill descriptions, no server instructions | 68/69 | — |
| v3: + "only search/read/report back → subagent" in skills and instructions | **69/69** | **23/23** (2 grader false positives fixed: inline answers that mention iTerm) |

Baseline failures were all one pattern: the user wants visible, ongoing or
interactive workers, and the agent picked a subagent. In opencode the subagent
tool says it runs in a "child session", so "other sessions" pulled toward it;
in Claude Code, built-in background agents (`ListAgents`/`SendMessage`)
competed too. Worst prompts at baseline: "Run 3 agents in parallel to
implement…" (0/3), "Ask another session to write the tests while you…" (0/3),
"Use 2 separate sessions… keep them around" (0/3), rock-paper-scissors with 4
players (1/3).

What fixed it: server instructions (always in the system prompt, unlike skill
bodies) with a decision rule built on the user's reasons for a separate
conversation (watch, steer, follow up, continue later, ask the user,
multi-round interaction, code-writing or long work), plus skill descriptions
led by that intent. Either lever alone gets most of the way; both together,
with the "report back → subagent" counterweight, give no misses in either
direction.

### Delegate scenarios and inline lookups

Routing used to stop at the first decisive step, so "inline" (the model
answered by reading and grepping itself) always passed for lookups. The runner
now records the whole run (tokens, cost, every tool call) and has scenarios
with `expect: "delegate"`: chores and questions about code ("set up the newest
changes", "why does the A2A daemon exit after 30 minutes?", "run the tests and
tell me what fails", "what does X do?" with live workers) that an orchestrator
should hand to a worker or subagent. A delegate scenario passes only if the run
contains a handoff (a subagent, `task_send` or `launch_agents`) and no
`Read`, `Grep`, `Glob` or `Bash` of the orchestrator's own, before or after
the handoff; writing a brief file is fine. Runs happen in a throwaway clone of
the target, with Bash allowed, so a failure shows up as the work it did.

Inline lookups: with no project and no workers, a single grep or read is
cheaper than a subagent, so `find-def`, `todo-scan`, `research-libs`,
`second-opinion` and `explore-auth` still accept inline. That stops being right
once an orchestrator has live workers, because every file it reads stays in its
context for the rest of the session; the `delegate-*-live` scenarios cover
that. Only three scenarios changed: `parallel-lookups`, `agents-audit` and
`logs-scan` now expect a subagent, because the user asks for parallel work or
for agents outright and answering inline ignores that.

## 2. Worker count

6 plans (`sizing.json`) stopped at fan-out's confirmation table; opencode ×2.
After fixing the grader (the table listed the orchestrator's own pane as a
row), 12/12 were in range: sequential chain → 1, three independent repos → 3,
two repos plus docs with a dependent item → 3, 12 tiny bugs → 6 (the cap),
independent pair → 2, a one-line typo → 1 worker. After the skill update
(drop the orchestrator's own pane from the plan table; offer to do a one-edit
plan yourself), 12/12 again, and the typo plan now says it isn't worth a
worker and offers to make the edit directly. The grader needed three fixes
along the way (orchestrator rows, "one worker, not four", and plans that
decline to start a worker), so check its readings before trusting a failure.

## 3. Token spend

Changes to what the orchestrator reads and writes:

- `launch_agents` returns label, session id and model per worker, not the
  full command line, brief path twice and the registry record (about 1.4k
  characters per worker before).
- `wait_for_sessions` / `watch_project` drop the agent UI's chrome (separator
  rules, "Brewed for 3s" timers, the empty prompt), the STATUS line already
  given in `status`, and fields that are only noise (`waitedMs`, `ui`,
  `outputIsNew`, `settled: true`).
- Errors keep only AppleScript's message, not the whole script (about 1.4k
  characters each before). Closing an already-closed pane is a success, not a
  failure.
- All tool results are compact JSON, not pretty-printed.
- The team file now carries the shared working rules and the STATUS line, so
  briefs (output tokens the orchestrator writes) carry only the task. The
  fan-out brief template went from about 40 lines to 10.
- `create_session({ workers })` replaces the grid table in the skill and the
  close-unused-panes step.

End-to-end (guess-game, 3 players, Claude Code orchestrator on its default
model): see the table at the end.

## 4. Layout

`create_session({ workers: N })` measures the orchestrator's pane and keeps it
as the larger part (at least half the window, at least 80x20), with the
workers grouped and at least 80x12 each:

| Screen (pane size) | 1 | 2-3 | 4 | 5-6 | 8 | 10-12 |
| --- | --- | --- | --- | --- | --- | --- |
| 16" laptop, full screen (245x63) | side 122x63 | side 122x31 / 122x20 | side 122x15 | bottom 81x15 | window 122x15 | window 81x15 |
| 13" laptop (200x55) | side 99x55 | side | side 99x13 | window | window | window |
| 27" 1440p (320x80) | side | side | side 159x19 | bottom 106x19 | bottom 106x12 | window |
| 4K / ultrawide (360x95, 430x85) | side | side | side | side, 2 columns | side, 2 columns | bottom |
| half-screen window (122x63) | bottom 122x31 | window | window | window | window | window |
| quarter / tiled window (122x31) | window | window | window | window | window | window |

New windows are measured after they open (a new window reports 80x25 for a
moment) and planned at their real size. Checked live in iTerm: full, half and
quarter windows; planned sizes matched iTerm's exactly (iTerm shares space
equally between sibling panes). Before, the orchestrator became one equal
cell: 25% of the window with 3 workers, 12.5% with 6 (61x31 panes).

`addTo` adds workers to an existing group (split one of its panes; the group
rebalances) instead of halving the orchestrator again. The server now does this
itself when the orchestrator's tab already holds worker panes, and opens a new
window only past 6 workers per tab or a worker under 60x10.

## End-to-end (guess-game, 3 players)

| Run | Tool-result chars | Orchestrator cost | Tool calls | Duration | Notes |
| --- | --- | --- | --- | --- | --- |
| Before (033451) | 24,752 | $0.277 | 19 | 110 s | `launch_agents` 4,971 chars, `close_sessions` 4,594 (AppleScript in errors), 10 waits 12,090 |
| After, first try (042203) | 19,499 | $0.318 | 22 | 130 s | Bug: chrome was dropped *after* cutting to `outputLines`, so short waits came back empty and it re-read panes; it also listed every pane (10,186 chars) to find its own |
| After, fixed (042717) | **9,679 (−61%)** | **$0.238 (−14%)** | 16 | 103 s | `launch_agents` 479, `close_sessions` 216; no extra reads, no `list_sessions` |

Both "after" runs found every number. Their FAILs were not from these changes:
the orchestrator wrote "one human hand" (now named in the scenario rules), it
retried one `launch_agents` call it first sent without arguments, and the grader read
"no secret.txt read" in the orchestrator's own `result.json` as peeking (fixed).
