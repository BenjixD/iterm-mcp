# Large work: a team from a template

Read when `iterm-fanout` sends you here. A template is a markdown file in
`~/.config/iterm-mcp/templates/` that names the roles, models, approval mode
and who checks whom. You show the user the team, they approve it, and the server
keeps it as the project's charter (`Charter` in `TEAM.md`).

## 1. Pick

Read `~/.config/iterm-mcp/templates/INDEX.md` (one `name: description` line per
template; `$XDG_CONFIG_HOME` is honoured). Pick the best fit. If none fits, draft
one (format below). Never edit the user's files.

## 2. Adapt a copy

Copy the template to `$ITERM_MCP_HOME/drafts/<name>.md` (default
`~/.iterm-mcp/drafts/`) and change the copy: remove or add members, change
`x<N>`, models, `approval`, `external`, `worktree`. The server lists what you
changed next to the template name.

Machine check, once, if a member has `agent: opencode` or a non-Anthropic model:
hand it to a read-only subagent or a worker. Is `opencode` installed, and does
`opencode models` list the model? If not, set that member to `agent: claude`
and drop its `model:` (it falls back to Sonnet) and tell the user. A member with
no `agent:` line follows your own CLI (or `$ITERM_MCP_AGENT_COMMAND`), so an
opencode orchestrator gets opencode workers. The watcher
is the exception: on Claude it would loop on `task_wait`, so offer to drop it.

Split the work now: coders own disjoint files. Write the split into the
project `context` and each coder's `task`.

## 3. Present, and wait for a yes

Skip only if the user said "just do it", or named a template and you changed
nothing. Show a table, then four lines:

| Member | Role | Model | Worktree | Starts | When done | Talks to |
| --- | --- | --- | --- | --- | --- | --- |

"When done" is `closes when done` or `stays on call`. A coder with a specific
context finishes and can go; a reviewer, watcher or communicator should almost
always stay (they are the defaults by kind, `retire:` on a member overrides).
"Talks to" is who may `task_send` the member directly besides you: its
reviewer and the members it checks, and pairs from `talks-to:`. Default none:
workers do their task and ask you for anything else; add a `talks-to:` pair only
for a real need, and say why. The server rejects other worker-to-worker sends.

- **Template** and what you changed.
- **Approval**, in plain words: `approve-all` and `orchestrator-only`: workers
  never ask for permission. `approve-all` also suggests restarting your own
  pane with `claude --permission-mode bypassPermissions` or `opencode --auto` to
  stop your prompts; `orchestrator-only` leaves your pane as it is. `everywhere`:
  workers ask the user, in their own pane; your pane is unchanged.
  For the two that skip prompts, a Claude worker only starts without a stop at
  a one-time "Bypass Permissions" dialog if `~/.claude/settings.json` has
  `skipDangerousModePermissionPrompt: true`; if you can't see it, tell the user.
- **When a worker finishes:** it pushes its branch and opens a PR. A member that
  closes has its pane closed and its worktree removed once clean and pushed; you
  are told and it can be resumed. A member that stays keeps its pane for the next
  task. Say who is which (the table column); the user can change it before the yes.
  `retire: keep` in the front matter keeps everyone.
- **Outside posting** (`external`): only the communicator posts to Slack,
  Atlassian or GitHub comments; `ask` means the user says yes each time.
- **Destinations**, when the team has a communicator (or anyone with `external-tools`):
  where it may post. Settle them with the user before launching it, in one
  question round, asking only for what the template and project leave open.
  Offer real choices when you can find them (the user's recent Slack channels;
  the Jira project's epics and boards); otherwise ask plainly. Write the answers
  into your copy's front matter, replacing the `<placeholders>`. With none, the
  communicator only drafts and posts nothing. The rules can't check a channel
  name, so the communicator's brief states the destinations and the charter
  forbids anything else; under `external: ask` the user also sees every post, and
  `auto` is per service: it covers only a service you granted a place for
  (`atlassian` is one server, so a Jira grant opens Confluence too, and the
  reverse), and under `auto` the brief is the only limit on channel or epic (the
  user can read the communicator's pane). Destinations are fixed when you create
  the project: to widen them later, tell the user and ask. `create_project` says
  when the communicator has none. Launch the communicator with `member:` so its
  brief carries them.
- The work split with file ownership, and how many sessions run at once (members
  that start `now`, plus you) so the user can trim.

## 4. On yes

1. `create_project` with `team` (the template name, or the path of your draft),
   `context` (goal, decisions, the split), `orchestratorSessionId` as in
   `iterm-fanout`.
2. One `launch_agents` call with an entry per member that starts `now`:
   `{ member: "coder-1", workingDirectory, projectId, task }`. The server fills
   role, model, agent, worktree and approval from the charter and puts the
   member's base context at the top of its brief; `model`, `role`, `command` or
   `extraArgs` on an entry still override. Opening panes, tasks and watching are
   as in `iterm-fanout` steps 4 to 7.
3. The `on-demand` members stay planned until you need them: `launch_agents`
   with their `member` id.

## 5. Changing the team later

- Add: `launch_agents` with `member` (a planned or retired member; a retired one
  resumes its conversation) or with an explicit `label`, `role`, `model` (added
  to the charter).
- Remove: `remove_session_from_project` drops it from the roster; `close_sessions`
  ends it and removes its worktree if clean and pushed.
- You decide and tell the user in one line. Ask first when a change adds a model
  or a looser approval mode than the charter's. A change to the rules goes
  through `set_project_context`, then tell the team to re-read `TEAM.md`.
- Whether a member closes when done is fixed when you create the project (change
  it in your draft before the yes). No tool changes it later: a running worker
  you want to keep going gets its next task before its 60 s idle pass.
- The watcher, if there is one, only proposes.

## Template format (for a draft)

```markdown
---
format: 1
name: my-team
description: One line
approval: orchestrator-only   # approve-all | orchestrator-only | everywhere
model: claude-sonnet-5-5      # default for members; omit for the default
retire: close                 # close | keep; keep makes everyone stay
external: ask                 # ask | auto
external-tools: slack, atlassian
---
Team rules (copied into the charter).

## coder x2
role: What it does, one line (required)
worktree: yes
Base context for its brief (text after the fields).

## reviewer
role: Reviews the coders' PRs
checks: coder-1, coder-2
agent: opencode
model: openai/gpt-5.6-sol
start: on-demand
```

Member keys: `role` (required), `kind` (`developer`, `research`, `reviewer`,
`communicator`, `watcher`; guessed from the id), `model`, `agent` (`claude` or
`opencode`; leave it out to follow your own CLI; a non-Anthropic model means `opencode`), `worktree` (`yes`/`no`),
`checks` (ids it reviews, or a whole group; the pair may `task_send` each other),
`talks-to` (ids, or a group, it may `task_send` directly; symmetric), `start` (`now`/`on-demand`),
`retire` (`close`/`keep`: whether it closes once its task is done; default by kind:
developer and research `close`; reviewer, watcher, communicator `keep`; else the
team's `retire`; the team's `retire: keep` overrides every member).
Destinations (all optional, front matter): `slack-channels` (list), `slack-dm`
(`yes`/`no`), `slack-threads-only`, `jira-site`, `jira-project`, `jira-epic`,
`jira-backlog`, `jira-issue-types` (list), `jira-may` (some of `create, comment,
transition, link`), `confluence-space`, `confluence-parent`, `confluence-may`
(`create, update, comment`), `github-repo`, `github-comments` (`yes`/`no`).
`## id x3` makes `id-1`..`id-3`. Fields go first, then the context.
