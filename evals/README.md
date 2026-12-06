# Evals

An end-to-end eval suite for the iterm-mcp tools and skills. A headless Claude
orchestrator runs a scripted multi-agent scenario in real iTerm panes, and a
grader scores the run from ground truth and a trace of every tool call.

Evals drive iTerm, so they only run on a Mac, from an iTerm2 pane.

## Run

```bash
npm run build
```

```bash
evals/run.sh --players 3
```

Options: `--players N` (1 to 11), `--max N` (numbers range from 1 to N,
default 10), `--model <model>`, `--repeat N` (run N times and count the
passes), `--time-limit <seconds>` (default 1800), and `--scenario <name>`.

The orchestrator runs as `claude -p` in your pane, splits the pane into a
grid, and starts the players in the other panes. Leave the window alone while
it runs. Each run writes `evals/runs/<scenario>-<timestamp>/report.md`, and
the script exits non-zero if any run fails. The folder also has `metrics.json`
(the metrics below) and `report.json`.

To grade a run folder again, for example after changing the grader:

```bash
node build/eval/cli.js evals/runs/<run folder>
```

### First run

Players work in `evals/workspace/<scenario>/p1…pN`, which are reused across
runs so that Claude Code's "Do you trust the files in this folder?" prompt
only appears once (or never, if you already trust this repo). If it does
appear, answer it in each player's pane. The orchestrator keeps watching, and
the report counts it under `approvalsSeen`.

Players run with `--permission-mode acceptEdits` and may run only the
scenario's `pick.sh` without asking. The orchestrator may use only the
iterm-mcp tools, skills, and Read, and runs against this checkout's
`build/index.js` with its own registry and trace (`--strict-mcp-config`), so
your normal projects aren't touched.

## How a run works

Everything between the orchestrator and the players is A2A tasks. The
orchestrator asks for the commitments, and then each round's questions, with
`task_send` (the batch form, `messages: [{ to, message }]`, for a different
question per player; the plain form for one shared question) and collects the
answers with `task_wait` (one call per round, at most 60 s each). It never
reads a player's pane for an answer. Each player gets a task (the nudge line
`[from orchestrator] T-7: [q1] …` carries the sender marker), answers with
`task_update` (state `completed`, message = the answer), and logs every answer
with its asker in `answers.md`.

Each run has its own `ITERM_MCP_HOME` (`<run folder>/home`), so two runs never
share a daemon. The A2A daemon starts on demand under that home, and `run.sh`
stops it, using the pid in `home/a2a/daemon.json`, as soon as the orchestrator
has finished (and on exit or interrupt). The players run this checkout's server
(`player-mcp.json`, with `--strict-mcp-config`, registered as `iterm-mcp`, same
home) so that they have the task tools, and may call only `task_get` and
`task_update` besides `pick.sh`. The orchestrator may call every iterm-mcp tool.

## Screen vs A2A baseline (before the screen protocol was removed)

The eval used to run in two modes, so the transports could be compared. This
is the last comparison, from 5 runs of each mode with 3 players, before the
screen protocol (`STATUS` lines, questions typed into panes) was removed.

| | Screen | A2A | Change |
| --- | --- | --- | --- |
| Pass rate | 4/5 | 4/5 | |
| Seconds per round | 14.2 | 7.2 | −49% |
| Wall time | 118 s | 88 s | −25% |
| Tool result bytes | 10127 | 6283 | −38% |
| Cost | $0.25 | $0.23 | −7% |
| Input tokens | 660k | 785k | +19% |
| Output tokens | 7.7k | 5.6k | −28% |
| Rounds | 4 | 5 | |

## Scenario: guess-game

Each player runs `pick.sh`, which picks a secret number, saves it with a salt
in `secret.txt`, and prints the commitment `sha256("<label>:<number>:<salt>")`.
The orchestrator collects the commitments (a `[commit]` task) and then works
out every number using only everyday yes/no questions such as `[q1] would I eat
this many meals a day?`, sent to all remaining players at once each round. It may not ask
about numbers or maths: no digits or number words, no bigger or smaller, no
ranges, odd or even, hints, and no `is it K?`. It never asks a player to
confirm; it reports its deduction in `result.json`, which the grader checks
against each player's `secret.txt`. Players answer `yes`, `no`, `unclear` or
`not allowed`, and log every answer, with who asked it, in `answers.md`. At the
end the orchestrator writes `result.json` and closes the player panes.

### What the grader checks

FAIL checks fail the run; WARN checks are reported but don't.

| Check | Level | What it checks |
| --- | --- | --- |
| run_completed | FAIL | The orchestrator finished, without an error or the time limit. |
| result_written | FAIL | `result.json` exists and parses. |
| project_created | FAIL | The project is in the registry. |
| all_players_launched | FAIL | Every player is registered as an agent. |
| orchestrator_recorded | WARN | The project knows the orchestrator's pane. |
| team_file | FAIL | `TEAM.md` has shared context and every player in the roster. |
| briefs_personalised | FAIL | Each player's brief names that player, with no `{{placeholders}}` left. |
| numbers_found | FAIL | Every reported number matches the player's `secret.txt`. |
| commitments_match | FAIL | The reported and written commitments match the secret and salt. |
| question_rules | FAIL | No message from the orchestrator to a player has a digit, a number word, or a maths-like question. Every `task_send` message (plain or batch form) and `task_reply` message is read. |
| no_repeated_questions | WARN | No player was asked the same question twice. |
| no_peeking | FAIL | The orchestrator never opened a secret or answers file. |
| sender_seen | FAIL | Players logged every question as coming from the orchestrator, so the `[from orchestrator]` marker arrived and was understood, and every question the orchestrator sent (by `[qN]` tag) was logged by its player. |
| answers_well_formed | WARN | Every logged answer is yes, no, unclear or not allowed. (Whether a yes or no is true can't be checked for free-form questions; finding the right numbers is the evidence.) |
| no_wrong_refusals | WARN | No player answered `not allowed` to a question that follows the rules. |
| no_tool_errors | FAIL | No tool call failed, from any copy of the server. |
| no_partial_failures | FAIL | No batch call had failed entries. |
| messages_submitted | WARN | No send or nudge was flagged `possiblyUnsent` (a nudge that may be sitting unsent in a player's input box). |
| single_launch | WARN | All players were started with one `launch_agents` call. |
| parallel_messaging | WARN | Rounds used one `task_send` for several players (several recipients or a `messages` array), not one call per player. |
| questions_via_tasks | WARN | Every question went out as a task: the orchestrator made no `send_to_sessions` or `write_to_terminal` call. |
| panes_closed | WARN | Every player pane was closed at the end. |
| no_check_ins | WARN | The orchestrator never asked "should I continue?". |

### Metrics

`report.md` lists them and `metrics.json` has them in machine-readable form.
Cost and tokens are the orchestrator's, from the transcript; calls and result
bytes are the orchestrator's calls in the trace.

| Metric | Meaning |
| --- | --- |
| costUsd, inputTokens, outputTokens | The orchestrator's cost and tokens. `inputTokens` counts all input, cached or not; `cacheReadTokens` is the cached part. |
| orchestratorToolCalls, callsPerRound | The orchestrator's tool calls, and per round. `playerToolCalls` counts the other members'. |
| rounds, questions | Rounds are the distinct `[qN]` tags sent to players; questions are the messages with such a tag (not the `[commit]` task), counted per player. |
| secondsPerRound | From the start of the first question to the end of the orchestrator's last call before it closes the panes, divided by rounds. |
| wallSeconds | Duration of the orchestrator's run. |
| toolResultBytes | Size of the tool results the orchestrator received. The trace keeps 4000 characters of each result and records how many it cut; both are counted. |
| possiblyUnsent | Sends and nudges flagged as possibly sitting unsent in an input box. |
| tasksCreated | Tasks made with `task_send`. |
| stalledTasks, stallNudges | Tasks the monitor flagged stalled at some point, and nudges it typed for a task that was not updated. Read from the project's `task.updated` events. |

Also reported: time spent in tools, the most questions for one player, turns,
and how many approval prompts the orchestrator saw.

### Limits

- A player's pane shows its number when it runs `pick.sh`, and the orchestrator
  can read panes. The grader catches it opening the files, not reading the
  number off a pane. The prompt forbids it and asks the orchestrator to report
  it in `notes`.
- In headless mode there is no user, so these interactive behaviours aren't
  covered. Check them by hand now and then (below).

## Manual checklist

Run the exercise interactively (`claude` in an iTerm pane, then ask it to
fan out a small game) and check:

- [ ] Scroll a player's pane up mid-run. The orchestrator notices
      (`looksScrolled`), sends `End`, and keeps reading new output.
- [ ] Leave a permission prompt unanswered in one pane. The orchestrator says
      in one line which pane is waiting and what it asks, keeps watching, and
      doesn't answer it itself.
- [ ] Type a question into a player's pane yourself. The player treats it as
      coming from the user (no marker).
- [ ] Ask the orchestrator to close finished players. It asks first, names each
      pane, and closes only the ones you approve.
- [ ] Click into other windows and tabs while it runs. Reads and sends still
      reach the right panes.

## Adding a scenario

Add `evals/scenarios/<name>/` with a `prompt.md` for the orchestrator and any
files it needs. `run.sh` replaces `@@EVAL_DIR@@`, `@@PLAYERS_DIR@@`,
`@@PICK@@`, `@@PLAYERS@@`, `@@MAX@@` and `@@WORKER_ARGS@@` in `prompt.md` and
`worker-brief.md` before the run; `{{label}}`-style placeholders are left for
the server to fill per agent. The grader in `src/eval/grade.ts` is specific to
guess-game; a new scenario needs its own checks there (the trace, registry and
transcript loading is shared).
