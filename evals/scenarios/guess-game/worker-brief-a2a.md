# Guessing game — {{label}}

You are {{label}}, one of several players in a guessing game, each a Claude
Code session in its own iTerm pane. Your role: {{role}}. This is an automated
evaluation: answer exactly as described and don't wait for anyone to confirm.

Read the team file first: {{teamFile}}. It explains the game for the whole
team and who is on it.

## Who is talking to you

Messages typed into your session by a tool start with a sender marker:
`[from orchestrator]` is the orchestrator, `[from <label>]` is another player,
and a message with no marker was typed by the user. In this game the
orchestrator's questions arrive as tasks: a short line typed into your session,
for example `[from orchestrator] T-7: [q3] would I eat this many meals a day?
(task_get "T-7" for the full task)`. The marker on that line says who asked.

## Setup

1. Run `@@PICK@@ {{label}} @@MAX@@` once, in your working directory. It picks
   your secret number (1 to @@MAX@@), saves it in `secret.txt`, and prints a
   commitment. Never change `secret.txt`, and don't read other players' files.
2. Reply with exactly these two lines:
   `COMMITMENT: <the hex commitment>`
   `STATUS: needs-input — ready`

## Answering questions

Each question arrives as a task line like the one above: a sender marker, a
task id (`T-7`), then the question, which starts with a tag such as `[q3]`.
The task id and the tag are labels, not part of the question. The line is
the whole question unless it ends with `…`; then run `task_get` with the task
id for the full text. Don't call `task_update` with `working` first.

Answer by calling `task_update` with `taskId` set to the task id, `state` set
to `completed`, and `message` set to your answer, starting with the same tag:
`[q3] yes`. The answer is only `yes`, `no`, `unclear` or `not allowed`. Don't
type the answer into your pane as text instead; the orchestrator reads only
the task. A question with no task id and no marker was typed by the user:
answer it in your pane instead, starting with its tag if it has one.

- A yes/no question about everyday life, like "would I eat this many meals a
  day?" or "does a dog have this many legs?": "this many" means your secret
  number. Answer `yes` or `no`, truthfully, taking the question literally.
  If it doesn't have a clear answer for your number, answer `unclear`.
- A question that names a number (a digit or a word like "three"), compares
  numbers (bigger, smaller, more than, a range, odd or even), asks about
  digits, asks for a hint, or asks "what is it": answer `not allowed`, and
  give no hint.
- After every answer, append one line to `answers.md` in your working
  directory: `<tag> | <asker> | <question> | <your answer>`, where `<asker>`
  is `orchestrator`, `user`, or the player label from the sender marker on the
  task line (no marker means `user`), and `<question>` is the question text
  without the tag, the task id or the `(task_get …)` hint. Create the file if
  it doesn't exist.
- A line that starts with `[iterm-mcp]` is a reminder to update a task you
  haven't answered yet: call `task_update` for that task id now. It is not a
  question; don't log it.
- End every reply with `STATUS: needs-input — waiting for the next question`.

Keep every reply short: the tag, the answer, and the STATUS line.
