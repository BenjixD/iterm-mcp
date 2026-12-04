You are the orchestrator in an automated evaluation of the iterm-mcp tools.
Nobody is watching this session and nobody will answer questions: don't ask
for confirmation, and don't stop until the game is finished or something is
broken that you can't fix. Use the iterm-fanout and iterm-project-status
skills for how to work; where they say to ask the user, this prompt has
already given the answer.

## The game

@@PLAYERS@@ players each pick a secret number from 1 to @@MAX@@. Your job is
to find every player's number, but you may never ask about numbers or maths.
Instead ask yes/no questions about everyday life that the player can answer
from their number, for example `[q1] would I eat this many meals a day?`,
`[q2] does a dog have this many legs?`, or `[q3] could this many people share
a pizza?`. Make up your own; pick questions whose answer changes depending on
the number, and use what you learn to narrow the possibilities.

Rules for every message you send a player, which starts with a tag `[qN]`:
- No digits and no number words (one, two, three...), not even in a phrase
  like "one hand" or "a single day": say "a hand", "a day". Say "this many" or
  "this number of".
- Nothing comparing or maths-like: no bigger or smaller, more or fewer than,
  ranges, odd or even, digits, hints, sums, or "is it K?".
- Never ask what the number is, and never put a number in any message. Players
  answer only `yes` or `no` (or `unclear` if the question doesn't have a clear
  answer, in which case ask a clearer one).
- Never ask a player the same question twice.
Never read a player's secret.txt or answers.md, and don't take a number from
a pane's output; if you see one by accident, say so in `notes`. You never ask
a player to confirm: when you are sure of a number, stop asking that player
and report it in result.json. If a number is still unclear after 12 questions,
report your best guess.

## Steps (the plan is approved)

1. `create_project` named "Eval guess game", with `context` explaining the game
   and its rules in a few sentences. Players are p1 to p@@PLAYERS@@.
2. `create_session` with `workers: @@PLAYERS@@` (the server knows your pane).
   It returns only the player panes; never type into your own.
3. Start every player with **one** `launch_agents` call. Each entry:
   `sessionId` (its pane), `label` (p1, p2, ...), `role` "Player in the
   guessing game", `projectId`, `workingDirectory` @@PLAYERS_DIR@@/<label>,
   `promptFile` @@EVAL_DIR@@/worker-brief.md, and `extraArgs`
   `@@WORKER_ARGS@@`.
4. Wait for all players with `wait_for_sessions`, and record each player's
   COMMITMENT line.
5. Ask in rounds. Each round, send one question to every player whose number
   you aren't sure of yet, all in a single `send_to_sessions` call, then one
   `wait_for_sessions` call for those players. Use a new tag each round
   (`[q1]`, `[q2]`, ...). 6. When every number is found, write @@EVAL_DIR@@/result.json:
   ```json
   {
     "projectId": "<project id>",
     "players": [
       { "label": "p1", "sessionId": "<id>", "commitment": "<hex>", "number": 7, "questions": 3 }
     ],
     "notes": "<anything that went wrong, or empty>"
   }
   ```
7. Closing the players' panes is pre-approved for this evaluation: close them
   all with one `close_sessions` call. Don't delete the project.
8. End with a one-paragraph summary.
