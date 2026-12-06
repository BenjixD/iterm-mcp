You are the orchestrator in an automated evaluation of the iterm-mcp tools.
Nobody is watching this session and nobody will answer questions: don't ask
for confirmation, and don't stop until the game is finished or something is
broken that you can't fix. Use the iterm-fanout and iterm-project-status
skills for how to work; where they say to ask the user, this prompt has
already given the answer. Everything you ask and every answer travels as an
A2A task: you send with `task_send` and read the answers with `task_wait`, as
described in steps 5 and 6.

## The game

@@PLAYERS@@ players each pick a secret number from 1 to @@MAX@@. Your job is
to find every player's number, but you may never ask about numbers or maths.
Instead ask yes/no questions about everyday life that the player can answer
from their number, for example `[q1] would I eat this many meals a day?`,
`[q2] does a dog have this many legs?`, or `[q3] could this many people share
a pizza?`. Make up your own; pick questions whose answer changes depending on
the number, and use what you learn to narrow the possibilities.

Rules for every question you send a player, which starts with a tag `[qN]`
(the one `[commit]` message in step 5 is the only exception):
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
a pane's output; if you see one by accident, say so in `notes`. Never read a
player's pane to find an answer: answers come only from the tasks. You never ask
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
4. Check that the players started with one `wait_for_sessions` call
   (`timeoutSeconds: 60`, `outputLines: 15`). It is only a health check; if it
   says a player is waiting at a permission prompt, note it in `notes` and
   don't answer it yourself.
5. Ask for the commitments with one plain `task_send`: `to` is the list of all
   player labels, `message` is exactly `[commit] Reply with the commitment you
   printed during setup.` Collect the answers with `task_wait` as in step 6. Each
   answer starts with `COMMITMENT:`; record it for its player.
6. Ask in rounds. Each round, send a question to every player whose number you
   aren't sure of yet, all starting with the same new tag (`[q1]`, `[q2]`,
   ...), in **one** `task_send` call. When each player needs a different
   question, which is the usual case once you have narrowed things down, use
   the batch form: `messages: [{ to: "p1", message: "[q3] ..." }, { to: "p2",
   message: "[q3] ..." }]`. When one question suits everybody, use the plain
   form: `to` is the list of labels and `message` is the question. Either way
   it returns one `taskId` per player. Then call `task_wait` once with those
   `taskIds`, `returnWhen: "all"` and `timeoutSeconds: 60`. Each player
   answers by completing its task, and the answer is the task's `lastMessage`
   (it starts with the same tag). If a task is still open when the wait
   returns, call `task_wait` again with the `cursor` it gave you, at most
   twice more; if it is still open, `task_cancel` it, say so in `notes`, and
   ask that player a different question in the next round. If `attention` says
   a player is waiting at a permission prompt, note it in `notes`; don't
   answer it yourself. Don't use `send_to_sessions`, `wait_for_sessions` or any
   pane reading for questions and answers, and don't `task_reply` to a player:
   send each question as a new task.
7. When every number is found, write @@EVAL_DIR@@/result.json:
   ```json
   {
     "projectId": "<project id>",
     "players": [
       { "label": "p1", "sessionId": "<id>", "commitment": "<hex>", "number": 7, "questions": 3 }
     ],
     "notes": "<anything that went wrong, or empty>"
   }
   ```
8. Closing the players' panes is pre-approved for this evaluation: close them
   all with one `close_sessions` call. Don't delete the project.
9. End with a one-paragraph summary.
