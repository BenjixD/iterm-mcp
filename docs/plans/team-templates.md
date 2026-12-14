# Team templates and charters: design

Status: proposal (phase 1, no code changed), with the user's decisions of 2026-12-11 folded in (section 14). Branch: `feat/team-templates-design`.

Goal: for large work the orchestrator defines a team up front (roles, models, approval mode) from a user-owned template, shows it to the user before launching, can change it later, and finished workers' clean worktrees are removed.

## 1. What the two systems do today

| | edison-factory | iterm-mcp today |
| --- | --- | --- |
| Roles | Fixed ladder: metaorc (Opus) → lane orchestrator (Sonnet) → worker (Luna) + reviewer (Sonnet). One table in `SKILL.md`: role, default model, responsibility, brief template. | The orchestrator (the user's own pane) and a flat list of workers. `Member.role` is one free-text line. |
| Defining the team | No team file. Defaults per role in `edisond.json` (`roles.<role>.{label,thinking,mode}`, extra `models`), validated at load (a mode must fit the model's provider), reloaded live. | Decided in conversation (`iterm-fanout` steps 2 and 3) and passed as `launch_agents` entries. Nothing records it. |
| Changing it | Parents launch and archive children; leaving a role default needs `--override <reason>`. | `launch_agents`, `remove_session_from_project`, `relaunch_agent`; no rules on who. |
| Approvals | Per-role `mode` (`auto`, `auto-review`, `full-access`), set at launch for every role. | Claude: only what the caller puts in `extraArgs`. opencode: nothing (its policy allows everything except `.env` reads). The orchestrator is the user's pane. |
| Models | Labels mapped to provider and exact id. | `model` per entry; default `claude-sonnet-5-5`; opencode `provider/model#variant`, checked against `opencode models`. `set_agent_model` switches. |
| State and history | SQLite, feed, state file per agent under 100 lines, SOP re-sent after compaction, watchdog findings. | `projects.json`, rendered `TEAM.md`, briefs, tasks, `events.jsonl` (last ~5,000). No history file. |
| Worktrees | A `Lane worktree:` line in a brief. | None in code. `teamFile.ts` tells workers to branch `<project>/<label>` in the one shared checkout. |
| Commands | Paseo. | `buildCommandLine`: claude gets `--model --name --add-dir --settings` and `extraArgs`; opencode gets `--session` and `--prompt`, and its model is set by creating the session through `/api/session`. |

Borrow from edison: one role table with default model and responsibility; defaults validated against the provider; a departure from the template is stated, not silent; state kept outside any one context. Not the daemon, mailbox, database or lane layer.

## 2. Template file format

One markdown file per template in `~/.config/iterm-mcp/templates/` (`$XDG_CONFIG_HOME` honoured; state stays in `~/.iterm-mcp`, two roots as asked). Strict subset, about 60 lines to parse, no YAML dependency (`package.json` has only the MCP SDK and zod).

- **Front matter** (flat `key: value`): `format: 1`, `name`, `description` (one line), `approval` (`approve-all` | `orchestrator-only` | `everywhere`), `model` (default for members), `retire` (`keep` | `close`, default `close`: the team's default for finished workers, section 11; `keep` keeps everyone), `external` (`ask` | `auto`, default `ask`: posting outside the team, section 6), `external-tools` (MCP server names, default `slack, atlassian`), `external-read` (tool globs of those servers that may run without asking, default none).
- **Text before the first `##`:** team rules, copied into the charter.
- **`## <id>` or `## <id> x<N>`** per member (`x3` gives `<id>-1..3`). Leading `key: value` lines up to the first blank line are fields; the rest is base context placed at the top of the member's brief.
  - `role` (required), `kind` (session-name kind from `feat/session-names`: `developer`, `research`, `reviewer`, `communicator`, `watcher`; default from the id: `coder`→`developer`, `research*`→`research`, else the id; stored as `Member.roleKind` from that branch, which is unmerged; `Member.kind` already means `agent|shell|remote`. If it has not merged when A starts, the key is kept in the charter only), `model`, `agent` (`claude` | `opencode`; absent: `launch_agents`' default, `$ITERM_MCP_AGENT_COMMAND` else the orchestrator's own CLI, so an opencode orchestrator gets opencode workers; a non-Anthropic `model` without an `agent` line means `opencode`; `agent: claude` with such a model is an error; on Paseo, in [agent-teams](https://github.com/BenjixD/agent-teams/blob/main/docs/design.md) section 6.1, the field also takes `codex`, and only opencode members get an iTerm pane), `worktree` (`yes` | `no`), `checks` (ids it reviews or challenges; drawn in the hierarchy and named in its brief; the checker and the checked may `task_send` each other), `talks-to` (ids or a group it may `task_send` directly; symmetric; shown in the roster's "Talks to" column; workers may `task_send` nobody else but the orchestrator, and the server rejects it), `start` (`now` | `on-demand`), `retire` (`close` | `keep`: whether it closes once its task is done; absent: by kind, developer and research `close`, reviewer, watcher and communicator `keep`, else the team's; a team `retire: keep` overrides it).
- Unknown keys warn and are ignored (saved templates survive renames). Errors, with the line number: missing `role`, unknown id in `checks` or `talks-to`, `agent: claude` with a non-Anthropic model.
- `model:` is a full id (`claude-sonnet-5-5`, `openai/gpt-5.6-sol`) or absent for the default. No alias table: ids go stale in code, and the environment knows what exists.

### Sample: `full-team.md` (the user's example)

```markdown
---
format: 1
name: full-team
description: Large cross-repo change: 3 coders, research with an adversary, a communicator, 2 reviewers, a watcher
approval: orchestrator-only
retire: close
external: ask
external-tools: slack, atlassian
---
Rules: coders own disjoint files (the orchestrator writes the split into the context). Nothing merges
without a reviewer's approval. Only the communicator posts to Slack or Atlassian.

## coder x3
role: Implements one work package in its own worktree, tests it, pushes its branch, opens a PR
worktree: yes
Own only the files your task lists. Commit in small steps.

## researcher
role: Investigates questions the orchestrator or coders raise; writes findings to a file
Read-only. Cite sources and paths. Report one sentence and the file path.

## research-adversary
role: Challenges the researcher's findings: gaps, wrong assumptions, better options
kind: research
model: openai/gpt-5.6-sol
agent: opencode
checks: researcher
Read the findings file, send your objections with `task_send`. At most 2 rounds.

## communicator
role: Reads and posts Slack and Atlassian (Jira, Confluence) for the orchestrator
Draft in `<project dir>/drafts/`. Posting needs the user's yes in your pane. Summarise what you read; never paste long threads.

## reviewer x2
role: Reviews coders' PRs against the task and the rules
model: openai/gpt-5.6-sol
agent: opencode
checks: coder-1, coder-2, coder-3
Read the diff with `gh pr diff` or `git diff <base>...<branch>`. Reply approve or a list of required
changes. Do not edit code.

## watcher
role: Watches worker health, summarises state, organises the team, writes the history
agent: opencode
Follow skill iterm-project-status, `watcher.md`.
```

Hierarchy shown in the proposal and in TEAM.md:

```
user
└─ orchestrator
   ├─ coder-1..3        (checked by reviewer-1..2)
   ├─ researcher        (checked by research-adversary)
   ├─ communicator
   └─ watcher
```

### Smaller samples

`solo-review.md`:

```markdown
---
format: 1
name: solo-review
description: One coder plus one reviewer for a single well-bounded change
approval: orchestrator-only
---
## coder
role: Implements the change in its own worktree, pushes, opens a PR
worktree: yes

## reviewer
role: Reviews the PR; approves or lists required changes
checks: coder
start: on-demand
```

`research-pair.md`:

```markdown
---
format: 1
name: research-pair
description: A researcher and an adversary who challenges the result; read-only, for questions and design docs
approval: approve-all
---
## researcher
role: Investigates and writes the findings file

## research-adversary
role: Challenges the findings; at most 2 rounds
checks: researcher
```

`feature-team.md`:

```markdown
---
format: 1
name: feature-team
description: Typical feature: 2 coders, a reviewer, a researcher on demand, a watcher
approval: orchestrator-only
retire: close
---
## coder x2
role: Implements one work package in its own worktree, pushes, opens a PR
worktree: yes

## reviewer
role: Reviews the coders' PRs
checks: coder-1, coder-2
start: on-demand

## researcher
role: Answers design questions, read-only
start: on-demand

## watcher
role: Watches health, keeps HISTORY.md, retires finished workers
agent: opencode
```

(The three small samples use Sonnet only, so they work on any machine; `full-team` names Sol because that is the user's example.)

## 3. Discovery and install

- **Install:** the repo ships `templates/*.md` (in `package.json` `files`). On server start `installTemplates()` writes each into the user folder, tracking them in `.shipped.json` as `{name: sha256 of the shipped text}`:
  - not in the manifest → copy (`COPYFILE_EXCL`), record;
  - in the manifest and the user's file still hashes to the recorded value (unedited) → replace with the newer shipped text;
  - edited by the user → leave it, and the index (below) notes "newer shipped version exists";
  - deleted by the user → stays deleted.
  A user's edited file is never overwritten.
- **Discovery:** the server also writes `INDEX.md` there (one `name: description` line per valid template, regenerated on start). The orchestrator reads that one file (a Read inside `allowed-tools`, no shell). `create_project` with an unknown `team` lists the names in its error. Files without `name:` front matter are ignored.

## 4. How the orchestrator picks, adapts and presents

`skills/iterm-fanout/SKILL.md` gets a 3-line pointer to `skills/iterm-fanout/team.md`, read only for large work. No new skill, so the always-listed text does not grow.

1. **Large?** Three or more work items, several repos, or the user says "team". Otherwise skip (one worker: `iterm-spawn`).
2. **Pick** from `INDEX.md`; if none fits, draft one in the same format.
3. **Adapt** a copy at `$ITERM_MCP_HOME/drafts/<name>.md`; never edit the user's template. If a member has `agent: opencode` or a non-Anthropic model, check once that `opencode` exists and `opencode models` lists the model. If not, that member falls back to `agent: claude` with the default Sonnet and the proposal says so (so `full-team` works on a Claude-only machine). The watcher is the exception: on Claude it would have to loop on `task_wait` and has no events, so the proposal offers to drop it instead.
4. **Present** before anything starts, unless the user said "just do it" or named a template and no adaptation was needed. A table (Member, Role, Model, Worktree, Starts) and four lines: the template and what was changed; the approval mode in plain words and what it means for the orchestrator's own pane (section 6); what happens when a worker finishes (it pushes and opens a PR; its pane closes and its worktree goes, and it can be resumed); who may post outside the team (`external`); the work split with file ownership. Also the count of sessions running at once (full-team: 9 workers plus you) so the user can trim.
5. **On yes:** `create_project` with `team` (template name or draft path) and `context`. The server copies the file to `projects/<id>/template.md` (not `team.md`: it would be the same file as `TEAM.md` on a case-insensitive disk), stores `project.charter`, renders it in TEAM.md. Then `launch_agents` with entries `{ member: "coder-1", workingDirectory, task }`; `model`, `role`, `extraArgs` on an entry still override.

## 5. The charter in TEAM.md

`project.charter` (in `projects.json`) holds `template`, `approval`, `retire`, `external`, `externalTools`, `externalRead`, `rules`, and `members[]` (`id`, `role`, `kind`, `model`, `agent`, `worktree`, `checks`, `talksTo`, `start`, `state`: `planned` | `active` | `retired`; and, once retired, `resume`: agent, session id, branch, `retiredAt`, one-sentence `summary`). `renderTeamFile` renders, between Context and Team:

```markdown
## Charter
Template: full-team (changes: 1 reviewer removed) · Approval: orchestrator-only · Approved by the user: 2026-12-11 14:02
Rules: <the template text>
Hierarchy: <the tree>
Authority: the orchestrator changes the team and tells the user. The watcher only proposes (to the orchestrator).
Finished work: push your branch and open a PR. When your task is completed and your worktree is clean and pushed,
your pane closes and the worktree is removed; the orchestrator is told and can resume you (`retire: close`).
External: posting to Slack, Atlassian or GitHub comments is the communicator's, and needs the user's yes (`external: ask`).
```

`teamFile.ts` also renders: "push your branch and open a PR when done" for charter members (the default text says no PR). The Team table gains Model and State columns. The server sets `state` when a member is launched or removed. Projects without a charter render as today.

`teamFile.ts` renders its "How everyone works" bullets from the charter. Today they say "work on a branch `<project>/<label>`, don't push": a worktree member is told instead "you are already on branch X in worktree Y; push it before reporting done". Without the charter the text is unchanged.

`Member` now also stores what was applied at launch: `model`, `command` (the agent), `approval`, `worktree {path, branch, repo}`. `relaunch_agent` reads them (explicit arguments still win). Without that, relaunching a Sol reviewer starts Sonnet, and an opencode watcher under a Claude orchestrator comes back as `claude`.

## 6. Approval modes

Applied by the server at launch, from `charter.approval`; workers only. One mode per team in v1.

| Mode | Claude Code worker | opencode worker |
| --- | --- | --- |
| `approve-all`, `orchestrator-only` | `--permission-mode bypassPermissions` | session `permissions: [{action:"*", resource:"*", effect:"allow"}]` |
| `everywhere` | default mode (`--permission-mode manual` if the CLI lists it, else no flag) + `--allowedTools "mcp__iterm-mcp__*"` | `permissions`: `edit`, `shell`, `external_directory` = `ask`; then `allow` for `external_directory` on the project dir and the worktree root, and for `iterm-mcp_*` (last match wins) |

- Claude: through `buildCommandLine` (new `approval` option); a `--permission-mode` or `--dangerously-skip-permissions` already in `extraArgs` wins, as `--model` does now. The project dir is already passed with `--add-dir`.
- opencode: `createOpencodeSession` already posts the model to `POST /api/session`; the same body takes `permissions` ("applied on top of the agent's rules", `/openapi.json` of v2.4.4). Per-session, not the `--auto` flag, because workers and the orchestrator share one service. **Fail closed:** today `chooseModel` creates the session only when a model is set and downgrades a failed create to a warning, which would start an `everywhere` worker with no ask rules. B creates the session whenever an approval mode applies (the body's `model` is nullable) and a failed create fails the launch; the same for an explicit non-default model, so a Sol worker never silently runs opencode's default. Action names (`edit`, `shell`, `external_directory`, `<server>_<tool>`) are from opencode's permissions docs; the spike confirms them from a real `permission.asked` event.
- Without the `iterm-mcp` and project-dir allowances, `everywhere` would stop every worker on `task_update` or its first read of TEAM.md.
- A prompt in `everywhere` reaches the orchestrator as `worker.attention` (`approval`); the rule stands: tell the user, never answer.

**External communication (`external`, separate from the approval mode; package B).** Covers writing outside the team: the MCP servers in `external-tools` (Slack, Atlassian) and GitHub writes other than a coder's own push and PR (`gh pr comment`, `gh pr review`, `gh issue ...`, `gh api` writes). The communicator drafts freely (files under `projects/<id>/drafts/`); a post needs the user's yes unless `external: auto`.

| Who | Claude Code | opencode |
| --- | --- | --- |
| Every member except the communicator | `--disallowedTools "mcp__*slack*,mcp__*Slack*,mcp__*atlassian*,mcp__*Atlassian*"` (spike: names follow how the user registered each server, e.g. `plugin:...:slack`) | `deny` rules `slack_*`, `atlassian_*` appended last |
| Communicator, `ask` | never bypassed: default mode, `--allowedTools "mcp__iterm-mcp__*"` + `external-read` globs + `Edit` on its drafts dir; unlisted external tools prompt in its pane | its team rules, then `ask` for `external-tools` actions, `allow` for `external-read`, `allow` for `edit` on the drafts dir |
| Communicator, `auto` | as above with the external tools in `--allowedTools` | `allow` for them |
| GitHub comment commands, any member | charter rule, unless the spike shows `--disallowedTools "Bash(gh pr comment:*)"` and the like survive bypass | `shell` `ask` rules for the same commands after allow-all |

Tool names come from the user's own MCP config (`mcp__<server>__<tool>`, `<server>_<tool>`), so the templates name servers, not tools. With `ask`, every call to those servers prompts, reads included, until `external-read` lists the read tools. The prompt reaches the orchestrator as `worker.attention` (`approval`); the user answers in the communicator's pane. The orchestrator's own posting is its pane's business and is not covered. The spike also checks that `--disallowedTools` is honoured under `bypassPermissions`; if not, Claude members run `acceptEdits` plus an explicit allow list instead of bypass.

**What "orchestrator keeps prompts" means.** We never launch the orchestrator: it is the pane the user started, in whatever mode they chose, and the server never types into it. The orchestrator half of a mode is stated, not enforced:
- `orchestrator-only`: nothing to do. The default, since a person is already watching the orchestrator.
- `approve-all`: the proposal says "your pane still asks; restart it with `claude --permission-mode bypassPermissions` or `opencode --auto` to stop that" (`--auto` is fine for the user's own pane; it is wrong for workers because they share the service). The user decides.
- `everywhere`: workers ask; the orchestrator is unchanged.

**Destinations (add-on, package B).** Where the communicator may post is settled with the user before it launches and kept in the charter: front matter keys `<service>-<field>` (`slack-channels`, `slack-dm`, `slack-threads-only`; `jira-site`, `-project`, `-epic`, `-backlog`, `-issue-types`, `-may`; `confluence-space`, `-parent`, `-may`; `github-repo`, `-comments`), all optional, parsed in `src/projects/destinations.ts` (an unknown field or a bad value is an error with its line; a `<placeholder>` allows nothing). TEAM.md lists them under the external line, and the communicator's brief (added by `expandMember`) lists them or says it only drafts. **Enforcement:** the permission rules match tool names, not arguments, so no channel or epic can be enforced through either CLI. What is enforced: `external: auto` is per service (the launcher). A server, or the `gh` comment commands, goes without asking only if the destinations grant a place for that service: a non-empty `slack-channels` or `slack-dm: yes`; a `jira-project`, `-epic` or `-backlog`; a `confluence-space` or `-parent`; a `github-repo` or `github-comments: yes`. `no`, `may`, `threads-only`, `site` and `issue-types` grant nothing. Everything else asks, so the user sees every post. `atlassian` is one server, so a Jira grant also opens Confluence under `auto`. Under `auto` the brief and the charter are the only limit on channel or epic. A check the communicator must call before posting (a new tool, so every-turn tokens, and skippable) or a Claude `PreToolUse` hook (Slack takes channel ids, the list has names, and opencode would need a plugin) is not worth building now; the watcher can read the communicator's pane if the user wants a second pair of eyes.

**Spike, first and a gate (package B, before A or C code against modes):** does `bypassPermissions` start with no confirmation (a one-time "Bypass Permissions" prompt would stop every worker at launch); does Claude's "trust this folder?" prompt appear in a new worktree path; which `--permission-mode` names the installed CLI lists; opencode rule names, that a later allow beats an earlier ask, and opencode's defaults (asks only for `.env` reads; `external_directory` allowed unless a rule says otherwise) which this doc takes from its docs; that `opencode api` reaches the service when the orchestrator is Claude. B runs the spike now, in parallel with the seam (it needs no code); results go into a block at the end of this section and into the mode table before A's templates or C's cleanup depend on them.

**Spike results (2026-12-11, Claude Code 2.1.345, opencode 2.4.4, run by `coder-approvals`).** Each line was observed on this machine, in a fresh git repo and linked worktree under `$TMPDIR`; "headless" means driven through `opencode api` with Haiku, "pane" means a real Claude pane.

Claude Code:
- **Bypass confirmation.** `--permission-mode bypassPermissions` starts with no prompt here only because `~/.claude/settings.json` has `skipDangerousModePermissionPrompt: true`. With `--setting-sources project,local` (user settings off) the pane stops at "WARNING: ... Bypass Permissions mode" (No, exit / Yes, I accept), and it asks again on each launch while the user setting is absent. So on a machine without that setting every bypass worker stops at launch. A and B treat it as a precondition: before an `approve-all` / `orchestrator-only` launch the server reads the setting; if it is not `true`, the proposal says "one-time Bypass Permissions confirmation in each pane" (the existing approval-prompt health path reports the pane).
- **Trust prompt.** "Do you trust this folder?" is keyed to the *repository*, not the path: a new linked worktree (never opened) of an already-trusted repo opened in `manual` mode with no prompt, and its dialog text reads "This folder is part of the repository at <main checkout>". An untrusted repo prompts once (in `manual` and in bypass without the skip setting). With the skip setting, bypass opened a never-seen repo without any dialog and recorded the trust. So worktrees of the user's own repos never prompt; a first-ever repo may, once.
- **Permission-mode names** (`claude --help`): `acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk`, `plan`. There is no `default`; use `manual` (the section 6 table is already right). In `manual`, `touch` in the cwd and an allowed `mcp__iterm-mcp__*` call ran silently, `git add -A && git commit` prompted ("Bash command ... Do you want to proceed?").
- **`--disallowedTools` is honoured under `bypassPermissions`**, so no `acceptEdits` fallback is needed. A `Bash(...)` rule answers "permission denied · rule from CLI argument". An MCP rule removes the server's tools from the model's catalog (it reports them as unavailable, not as an error).
- **Names and globs.** `mcp__iterm-mcp__*`, `mcp__iterm-mcp` (the whole server) and `mcp__*iterm*` all blocked the server; globs are case-sensitive (`mcp__*ITERM*` did not). A server's tool prefix follows how the user registered it: `claude mcp list` here shows `plugin:sigma-engineering:slack` (so a prefix like `mcp__plugin_sigma-engineering_slack__`, not `mcp__slack__`) and claude.ai connectors are named like `claude_ai_Slack`. **B therefore derives the rule from each `external-tools` name as `mcp__*<name>*`, also `mcp__*<Name>*` capitalised**, not `mcp__<name>__*`. The same applies to the `--allowedTools` globs of the communicator.
- **`--disallowedTools` and `--allowedTools` are variadic**: they swallow a following prompt ("was read as a value of --disallowedTools"). `buildCommandLine` already ends options with `--` before the brief; B puts the flags before it and tests that order.
- **GitHub write commands.** `--disallowedTools "Bash(gh pr comment:*),Bash(gh pr review:*),Bash(gh issue:*)"` denied `gh pr comment ...` and `cd . && gh pr comment ...`, but not `bash -c 'gh pr comment ...'` nor `gh api ... --method POST`. It is a deterrent, not a boundary: the charter rule stays the primary control (the fourth row of the external table), the Bash deny globs are added on top.
- **Session ids.** `claude -p --session-id <uuid>` creates it and `claude -p --resume <uuid>` recalled the earlier turn, also from another worktree directory (the transcript lookup is not cwd-bound here). C can rely on `--session-id` at launch and `--resume` later. (Reusing a `--session-id` for a second run: not tested; resume uses `--resume`.)

opencode (headless, `POST /api/session` with `permissions`):
- **Rule shape** `{action, resource, effect: allow|deny|ask}`; `permissions` on create is stored on the session and returned. Replies are `once` | `always` | `reject` (`POST /api/session/<id>/permission/<req>/reply`), the pending list is `GET /api/session/<id>/permission`; `Permission.Request` carries `action`, `resources`, `save`. A reject ends the turn.
- **Action names** from real `permission.asked` events: `shell` (resource = the command, `save: ["touch *"]`), `edit` (resource = the path: relative inside the session directory, absolute outside it), `read` (resource = path), `external_directory` (resource = a directory glob such as `/etc/*`), and MCP tools as `<server>_<tool>`: `iterm-mcp_list_projects`, `slack_slack_search_public`, `atlassian_atlassianUserInfo`, `slack_slack_send_message_draft`. The names include the user's server key, so the globs are `slack_*`, `atlassian_*`, `iterm-mcp_*`, and read globs like `slack_*search*`.
- **Order.** Last match wins: `ask` for `shell *` then `allow` for `echo *` ran `echo` silently and asked for `touch`; `ask` for `edit *` then `allow` for `edit <abs>/drafts/*` wrote the draft silently, asked for another absolute path and for a relative one; `external_directory` `ask *` then `allow /etc/*` and `allow <projectdir>/*` did not ask. MCP: `slack_*` ask followed by `slack_*search*` allow ran the search without asking and asked for `send_message_draft`; `iterm-mcp_*` allow also covered calls through Code Mode's `execute`.
- **`deny` removes the tool from the model's catalog**: with `slack_*` and `atlassian_*` denied, the model searched the catalog, found nothing and reported "no Slack tool in this session". Ordering of deny last is fine.
- **Defaults** with no `permissions`: `touch` and a read of `/etc/hosts` ran silently; only `read` of `.env` asked (`action: read`, resource `.env`). Matches the doc's assumption.
- **Model.** The `model` field of `POST /api/session` can be left out, so creating the session only to attach `permissions` works. But a session with no model takes opencode's own default, which on this machine is `opencode/muse-ember-1.1-free` and failed with a 429 "Free usage limit reached". So B always passes the resolved model (the default Sonnet, `anthropic/claude-sonnet-5-5` here) when it creates the session for an approval mode; the existing `createOpencodeSession` check that the session got that model stays.
- **`opencode api` from a plain shell pane** (not under opencode; Claude-orchestrator case): `get /api/session/active`, `post /api/session` with `permissions` and `delete` all reached the background service. `opencodeExecutable()` falls back to `opencode` on PATH.

Consequences for the design: (1) the bypass precondition above; (2) the Claude external rules use `mcp__*<server>*` (and the capitalised form); (3) GitHub comment blocking by Bash rules is best effort; (4) opencode `permissions` always travel with an explicit model. Nothing else in sections 6 and 7 changes.

`iterm-fanout` today says "never bypass unless the user explicitly asks". It becomes "unless the approved team's approval mode says so".

## 7. Per-worker models

`model:` is the existing `model` string, so `launch_agents`, `relaunch_agent` and `set_agent_model` need no new path. Default (absent) = `claude-sonnet-5-5` (`DEFAULT_WORKER_MODEL`, `ITERM_MCP_WORKER_MODEL` respected). Claude gets `--model`. opencode checks `opencode models` in the directory and uses another allowed provider of the same model if needed.

"GPT 5.2 Sol": this machine's `opencode models` lists `openai/gpt-5.2` and `openai/gpt-5.6-sol` (also `-fast`, `-flex`, `-pro`), no 5.2 Sol. The sample uses `openai/gpt-5.6-sol` (the user's decision). A Sol member needs `agent: opencode`: the entry sets `command: opencode`, which `launch_agents` already allows per entry, so a Claude orchestrator can have Sol workers. opencode needs the `iterm-mcp` server in its config (present here).

## 8. The watcher role

Event automations are Code Mode scripts and can already call tools without a model (`relaunch_agent`, `task_send`), so mechanical triage needs no model turn. What they do not do is judge, remember, or organise. The watcher is an opencode worker (`agent: opencode`): events exist only in opencode, so a Claude orchestrator gets none, and the watcher hosts them for the team.

1. **Mechanical, no model, never mutating.** At start the watcher creates event automations (from `watcher.md`): a first `stalled` → `task_send` "status in one line"; a crashed or exited worker → one line to the orchestrator proposing `relaunch_agent` (once per member per 10 minutes, count in the automation's `state`).
2. **Everything else wakes the watcher once**, with a per-task cooldown in the automation's `state`. It judges and sends the orchestrator one `task_send` with a proposal; the orchestrator decides and tells the user. The watcher never launches, relaunches, closes or removes. The saving is the mechanical filter and the cooldown; there is no batching window (an event automation only runs on an event, so it cannot flush a buffer later).
3. **History.** `projects/<id>/HISTORY.md`: a `## Now` block (under 15 lines: who does what, blockers, next) rewritten when state changes, then an append-only dated `## Log` (decisions, handovers, outcomes, team changes with the reason). A fresh orchestrator reads TEAM.md and this file and takes over.
4. **Organises the team, by proposal.** Suggests adding, removing or resuming members and when an on-demand member is due. Finished workers are not its job: the server retires them (section 11) and the watcher records it in the history, adding what the worker did and what is left.
5. **Digest.** Answers "status" from `HISTORY.md` without touching anyone's context.

The orchestrator, if it is opencode, keeps a `worker.attention` automation with `labels: ["watcher"]`, so a dead watcher is noticed; it drops its own per-worker ones. A Claude orchestrator has no events: it learns from the watcher's tasks, `task_wait` attention, and `get_project` (`alive: false`). The watcher's tool access is what any member has today; its authority (propose only) is written in the charter, not enforced (any member can already call these tools, and gating them is new code for little gain).

## 9. Adding and removing members mid-project

No new tools.

- **Add:** only the orchestrator launches `on-demand` members; there is no detection logic. A retired member comes back with its conversation (section 11). `launch_agents` with `member: "<id>"` (a planned or retired charter member) or with explicit `label`, `role`, `model` (appended to the charter as `active`).
- **Remove:** `remove_session_from_project` is unchanged (registry only, pane stays); it sets the charter member `retired`. Ending the worker is `close_sessions`, which also cleans its worktree (section 11).
- **Who:** the orchestrator decides; the watcher only proposes. The orchestrator tells the user in one line, and asks first when a change adds a model or a looser approval mode than the charter's. A change to the rules goes through `set_project_context`, then "re-read TEAM.md".
- The watcher writes the reason to `HISTORY.md`; without a watcher the orchestrator's one-line notice is the record.

## 10. Worktrees

- **Create:** a member with `worktree: yes` gets, from `launch_agents`, `git worktree add <repo-parent>/<repo>-wt/<label>` on branch `feat/<label>` (`-b` only if the branch is absent, otherwise it checks the existing branch out; if it is checked out elsewhere the entry fails with that reason). A relaunch (`relaunch_agent`, a crashed worker) reuses the recorded `Member.worktree` path (`workingDirectory` is that path) and never runs `git worktree add` again, so a dirty tree survives it. A new worktree starts from the HEAD of the entry's `workingDirectory`; for stacked work the orchestrator points `workingDirectory` at the worktree that holds the base. Recorded in `Member.worktree`. Not a git repo: the entry fails with a clear reason.
- **Readers** (reviewers, researchers) have `worktree: no`: they read with `git diff <base>...<branch>` and `gh pr diff`; branches share one object store.

## 11. Worktree cleanup

**Who:** the server, in a function `cleanupWorktree(member)` in `src/worktrees/`: deterministic, no model turn. A worker never removes the directory it stands in.

**When:** `close_sessions` on a member's pane (the agent is gone with the pane), `delete_project` for every member, and the automatic retire below. `remove_session_from_project` does no cleanup.

**Checks, all required, else keep it and say why in the tool's reply:**
- the path is a linked worktree the server created, not locked, and no other member's `workingDirectory` is inside it;
- `git status --porcelain` is empty (untracked files count; ignored files such as build output or `.env.local` are lost with the directory: stated, accepted);
- `git ls-remote --heads origin <branch>` returns the worktree's HEAD, so the branch is pushed. The charter tells coders to push their branch before reporting done; without a push the worktree is kept;
- every git call has a 10 s timeout; offline or timed out means keep.

Then `git worktree remove <path>` (never `--force`) and `git worktree prune`. Never `branch -d`, never delete the remote branch. The replies of `close_sessions` and `delete_project` list `worktrees: [{label, removed|kept, reason}]`; the teardown skill reports kept ones.

## 11a. Automatic retire and resume (package C)

When a member's task becomes `completed`, it holds no other open task, its pane has been idle 60 s (a sender may still reply), and the charter says `retire: close`, the server (a hook on task completion, deterministic, no model) does this in order:

1. **Check:** for a worktree member, the section 11 checks. If one fails nothing closes; the orchestrator gets `worker.attention` kind `retire-blocked` with the reason (usually "push your branch").
2. **Record how to resume** on the charter member: `resume {agent, sessionId, branch, retiredAt, summary}`. opencode: the stored `agentSessionId` (`opencode --session <id>`). Claude: new at launch, `--session-id <uuid>` (so the id is ours; stored in `agentSessionId`), resumed with `claude --resume <uuid>`. `summary` is the last task message, one sentence.
3. **Close** the pane, **remove** the worktree (section 11), set `state: retired`, append a dated line to `HISTORY.md` (the server creates the file if there is no watcher; the watcher adds prose).
4. **Tell the orchestrator:** `worker.attention` kind `retired` with label, branch, PR if known, and the resume command. It reaches an opencode orchestrator as an event and a Claude one through `task_wait` `attention`. No new event type or tool.

**Resume:** `launch_agents` with `member: "<retired id>"`. The launch sees `resume`, starts `claude --resume <uuid>` or `opencode --session <id>` (the brief is not typed again; the conversation has it), re-adds the worktree on the existing branch (`git worktree add <path> <branch>`), then sends the task. If the session is gone, the entry fails with that reason and the orchestrator launches a fresh member with the `HISTORY.md` summary as context.

## 12. Tools, skills and token cost

The tool list is paid every turn and was just cut 30%: no new tools, and everything else in files read on demand.

| Change | About tokens per turn |
| --- | --- |
| `create_project`: `team` (name or path) | +30 |
| `launch_agents` entry: `member`, `worktree` | +45 |
| `close_sessions`: "also removes a clean, pushed worktree" | +10 |
| Server instructions: "Large work: `iterm-fanout`, team.md." | +15 |
| **Total** | **about +100 (1.5% of the tool list)** |

A test fails if the serialized tool list grows more than 500 characters over the baseline; any growth is offset by trimming prose in the same schemas.

Skills, files only: new `iterm-fanout/team.md`; 3-line pointer in `iterm-fanout/SKILL.md` and `allowed-tools` gains `Read(~/.config/iterm-mcp/templates/**)` (Claude only; an opencode orchestrator gets one `external_directory` prompt for `INDEX.md`); new `iterm-project-status/watcher.md` (automations from section 8); `iterm-project-teardown` uses the worktree report; `iterm-spawn` gets one line on `member` and `worktree`. `docs/tools.md` and `docs/architecture.md` rows go with the package that owns the behaviour.

## 13. Work packages and file ownership

Shared files are settled by a **seam commit by A**. B and C branch from A's seam branch (stacked) and merge in order; B's spike starts at once.

- types: `Charter`, `CharterMember`, `ApprovalMode`; `Member` fields `model`, `command`, `approval`, `worktree` (not `kind`: see section 2); `LaunchRequest.approval` and `LaunchRequest.resume`; `CharterMember.resume`; charter fields `external`, `externalTools`, `externalRead`;
- every edit to `toolSchemas.ts` and `instructions.ts` in section 12;
- the handler pipeline in `handlers/agents.ts`: `entry → expandMember (A) → prepareWorktree → LaunchRequest`; calls to `cleanupWorktree` in `closeSessions` and `deleteProject`; both worktree functions are no-op stubs in `src/worktrees/index.ts`;
- a stub `markCharterMember(project, label, state)` in `src/teams/charter.ts`, called when members are added and removed;
- a stub `maybeRetire(project, label)` in `src/worktrees/index.ts`, called where a task becomes `completed` (`TaskService`).

| | Owns | Delivers |
| --- | --- | --- |
| **A `coder-templates`** | `src/teams/*` (parse and validate incl. `external*` keys, install, index, charter), `templates/*.md`, `package.json` `files`, `projects/types.ts`, `teamFile.ts` (charter section and the "How everyone works" bullets), `toolSchemas.ts`, `instructions.ts`, `handlers/agents.ts` pipeline, `createProject`, `skills/iterm-fanout/*`, `test/teams/` | Sections 2 to 5 and 12 |
| **B `coder-approvals`** | `src/agents/approval.ts`, `commandLine.ts`, `opencodeApi.ts` (`permissions`), `AgentLauncher.ts` (apply approval and the `external` rules; write the member fields at launch; `relaunch` reads them; build `--resume`/`--session` and pass `--session-id` for Claude), `ModelSwitcher.ts` if it needs the stored member, `test/agents/` (incl. fail-closed session creation, external deny/ask rules); the spike block in section 6 | Sections 6 (incl. external) and 7. Spike first |
| **C `coder-lifecycle`** | `src/worktrees/*` (replace the stubs; `retire.ts`, the history line and the `retired`/`retire-blocked` attention), `skills/iterm-project-status/*` (watcher.md, recipe note), `skills/iterm-project-teardown/*`, `skills/iterm-spawn/*`, `test/worktrees/` (incl. a crash relaunch of a coder with a dirty worktree keeps its files), docs rows for worktrees and the watcher | Sections 8 to 11a |

After the seam no file has two owners except this doc (B edits only the spike block).

## 14. Decisions and open questions

**Decided by the user (2026-12-11):**
1. The Sol model is `openai/gpt-5.6-sol`, opencode only; Claude-only machines fall back to Sonnet.
2. External communication has its own setting, `external: ask | auto` (default `ask`), separate from the approval mode (section 6).
3. Coders push their branch and open a PR when done.
4. Finished workers close automatically (pane closed, worktree removed, orchestrator told) after recording how to resume them (section 11a).
5. The watcher only proposes; the orchestrator decides and tells the user.

**Still open:**
1. **Orchestrator mode:** OK that it is advised, never enforced, because we do not launch it?
2. **Worktrees:** decided: `../<repo>-wt/<label>`, branch `feat/<label>`; every coder gets one.
3. **Retire wait:** a finished worker closes after 60 s idle with no new task, so a reviewer's reply can still reach it; a resumed worker pays for a cold start. OK, or a different wait?
4. **Communicator reads:** with `external: ask` every Slack and Atlassian call prompts, reads included, until `external-read` names your servers' read-only tools. Want me to list those names from your MCP config when we implement it?
