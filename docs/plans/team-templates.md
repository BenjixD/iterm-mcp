# Team templates and charters: design

Status: proposal (phase 1, no code changed). Branch: `feat/team-templates-design`.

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

- **Front matter** (flat `key: value`): `format: 1`, `name`, `description` (one line), `approval` (`approve-all` | `orchestrator-only` | `everywhere`), `model` (default for members), `retire` (`keep` | `close`, default `keep`).
- **Text before the first `##`:** team rules, copied into the charter.
- **`## <id>` or `## <id> x<N>`** per member (`x3` gives `<id>-1..3`). Leading `key: value` lines up to the first blank line are fields; the rest is base context placed at the top of the member's brief.
  - `role` (required), `kind` (session-name kind from `feat/session-names`: `developer`, `research`, `reviewer`, `communicator`, `watcher`; default from the id: `coder`→`developer`, `research*`→`research`, else the id; stored as `Member.roleKind` from that branch, which is unmerged; `Member.kind` already means `agent|shell|remote`. If it has not merged when A starts, the key is kept in the charter only), `model`, `agent` (`claude` | `opencode`; default `claude`), `worktree` (`yes` | `no`), `checks` (ids it reviews or challenges; drawn in the hierarchy and named in its brief), `start` (`now` | `on-demand`).
- Unknown keys warn and are ignored (saved templates survive renames). Errors, with the line number: missing `role`, unknown id in `checks`, `agent: claude` with a non-Anthropic model.
- `model:` is a full id (`claude-sonnet-5-5`, `openai/gpt-5.6-sol`) or absent for the default. No alias table: ids go stale in code, and the environment knows what exists.

### Sample: `full-team.md` (the user's example)

```markdown
---
format: 1
name: full-team
description: Large cross-repo change: 3 coders, research with an adversary, a communicator, 2 reviewers, a watcher
approval: orchestrator-only
retire: close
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
Post only text the orchestrator gave you. Summarise what you read; never paste long threads.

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
4. **Present** before anything starts, unless the user said "just do it" or named a template and no adaptation was needed. A table (Member, Role, Model, Worktree, Starts) and four lines: the template and what was changed; the approval mode in plain words and what it means for the orchestrator's own pane (section 6); what happens when a worker finishes (`retire`, push); the work split with file ownership. Also the count of sessions running at once (full-team: 9 workers plus you) so the user can trim.
5. **On yes:** `create_project` with `team` (template name or draft path) and `context`. The server copies the file to `projects/<id>/team.md`, stores `project.charter`, renders it in TEAM.md. Then `launch_agents` with entries `{ member: "coder-1", workingDirectory, task }`; `model`, `role`, `extraArgs` on an entry still override.

## 5. The charter in TEAM.md

`project.charter` (in `projects.json`) holds `template`, `approval`, `retire`, `rules`, and `members[]` (`id`, `role`, `kind`, `model`, `agent`, `worktree`, `checks`, `start`, `state`: `planned` | `active` | `retired`). `renderTeamFile` renders, between Context and Team:

```markdown
## Charter
Template: full-team (changes: 1 reviewer removed) · Approval: orchestrator-only · Approved by the user: 2026-12-11 14:02
Rules: <the template text>
Hierarchy: <the tree>
Authority: the orchestrator changes the team and tells the user. The watcher may relaunch crashed members,
launch planned ones when the orchestrator asks and retire finished ones; it never adds a role, model or approval mode.
Finished work: push your branch (no PR unless asked). `retire: close`: a finished worker's pane is closed
and its clean, pushed worktree removed.
```

The Team table gains Model and State columns. The server sets `state` when a member is launched or removed. Projects without a charter render as today.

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

**What "orchestrator keeps prompts" means.** We never launch the orchestrator: it is the pane the user started, in whatever mode they chose, and the server never types into it. The orchestrator half of a mode is stated, not enforced:
- `orchestrator-only`: nothing to do. The default, since a person is already watching the orchestrator.
- `approve-all`: the proposal says "your pane still asks; restart it with `claude --permission-mode bypassPermissions` or `opencode --auto` to stop that" (`--auto` is fine for the user's own pane; it is wrong for workers because they share the service). The user decides.
- `everywhere`: workers ask; the orchestrator is unchanged.

**Spike, first and a gate (package B, before A or C code against modes):** does `bypassPermissions` start with no confirmation (a one-time "Bypass Permissions" prompt would stop every worker at launch); does Claude's "trust this folder?" prompt appear in a new worktree path; which `--permission-mode` names the installed CLI lists; opencode rule names, that a later allow beats an earlier ask, and opencode's defaults (asks only for `.env` reads; `external_directory` allowed unless a rule says otherwise) which this doc takes from its docs; that `opencode api` reaches the service when the orchestrator is Claude. B runs the spike now, in parallel with the seam (it needs no code); results go into a block at the end of this section and into the mode table before A's templates or C's cleanup depend on them.

`iterm-fanout` today says "never bypass unless the user explicitly asks". It becomes "unless the approved team's approval mode says so".

## 7. Per-worker models

`model:` is the existing `model` string, so `launch_agents`, `relaunch_agent` and `set_agent_model` need no new path. Default (absent) = `claude-sonnet-5-5` (`DEFAULT_WORKER_MODEL`, `ITERM_MCP_WORKER_MODEL` respected). Claude gets `--model`. opencode checks `opencode models` in the directory and uses another allowed provider of the same model if needed.

"GPT 5.2 Sol": this machine's `opencode models` lists `openai/gpt-5.2` and `openai/gpt-5.6-sol` (also `-fast`, `-flex`, `-pro`), no 5.2 Sol. The sample uses `openai/gpt-5.6-sol`; the user confirms. A Sol member needs `agent: opencode`: the entry sets `command: opencode`, which `launch_agents` already allows per entry, so a Claude orchestrator can have Sol workers. opencode needs the `iterm-mcp` server in its config (present here).

## 8. The watcher role

Event automations are Code Mode scripts and can already call tools without a model (`relaunch_agent`, `task_send`), so mechanical triage needs no model turn. What they do not do is judge, remember, or organise. The watcher is an opencode worker (`agent: opencode`): events exist only in opencode, so a Claude orchestrator gets none, and the watcher hosts them for the team.

1. **Mechanical, no model.** At start the watcher creates event automations (from `watcher.md`): a crashed or exited worker → `relaunch_agent` (once per member per 10 minutes, count kept in the automation's `state`); a first `stalled` → `task_send` "status in one line".
2. **Everything else wakes the watcher once**, with a per-task cooldown in the automation's `state`. It judges, handles what its authority covers, and sends the orchestrator one `task_send` only for a decision. The saving is the mechanical filter and the cooldown; there is no batching window (an event automation only runs on an event, so it cannot flush a buffer later).
3. **History.** `projects/<id>/HISTORY.md`: a `## Now` block (under 15 lines: who does what, blockers, next) rewritten when state changes, then an append-only dated `## Log` (decisions, handovers, outcomes, team changes with the reason). A fresh orchestrator reads TEAM.md and this file and takes over.
4. **Organises the team.** Retires finished workers (when `retire: close`, `close_sessions` on the pane, which triggers cleanup), launches planned (`start: on-demand`) members when the orchestrator asks, proposes additions to the orchestrator.
5. **Digest.** Answers "status" from `HISTORY.md` without touching anyone's context.

The orchestrator, if it is opencode, keeps a `worker.attention` automation with `labels: ["watcher"]`, so a dead watcher is noticed; it drops its own per-worker ones. A Claude orchestrator has no events: it learns from the watcher's tasks, `task_wait` attention, and `get_project` (`alive: false`). The watcher's tool access is what any member has today; authority is written in the charter, not enforced (any member can already call these tools, and gating them is new code for little gain).

## 9. Adding and removing members mid-project

No new tools.

- **Add:** only the orchestrator, or the watcher on its request, launches `on-demand` members; there is no detection logic. `launch_agents` with `member: "<id>"` (a planned or retired charter member) or with explicit `label`, `role`, `model` (appended to the charter as `active`).
- **Remove:** `remove_session_from_project` is unchanged (registry only, pane stays); it sets the charter member `retired`. Ending the worker is `close_sessions`, which also cleans its worktree (section 11).
- **Who:** the orchestrator, and the watcher within the charter's Authority line. The orchestrator tells the user in one line, and asks first when a change adds a model or a looser approval mode than the charter's. A change to the rules goes through `set_project_context`, then "re-read TEAM.md".
- The watcher writes the reason to `HISTORY.md`; without a watcher the orchestrator's one-line notice is the record.

## 10. Worktrees

- **Create:** a member with `worktree: yes` gets, from `launch_agents`, `git worktree add <repo-parent>/<repo>-wt/<project>/<label>` on branch `<project>/<label>` (`-b` only if the branch is absent, otherwise it checks the existing branch out; if it is checked out elsewhere the entry fails with that reason). A relaunch (`relaunch_agent`, a crashed worker) reuses the recorded `Member.worktree` path (`workingDirectory` is that path) and never runs `git worktree add` again, so a dirty tree survives it. A new worktree starts from the HEAD of the entry's `workingDirectory`; for stacked work the orchestrator points `workingDirectory` at the worktree that holds the base. Recorded in `Member.worktree`. Not a git repo: the entry fails with a clear reason.
- **Readers** (reviewers, researchers) have `worktree: no`: they read with `git diff <base>...<branch>` and `gh pr diff`; branches share one object store.

## 11. Worktree cleanup

**Who:** the server, in a function `cleanupWorktree(member)` in `src/worktrees/`: deterministic, no model turn. A worker never removes the directory it stands in.

**When:** `close_sessions` on a member's pane (the agent is gone with the pane), and `delete_project` for every member. Closing needs the user's yes, or the charter's `retire: close` that the user approved in the proposal; then the watcher (or orchestrator) closes a finished worker's pane. `remove_session_from_project` does no cleanup.

**Checks, all required, else keep it and say why in the tool's reply:**
- the path is a linked worktree the server created, not locked, and no other member's `workingDirectory` is inside it;
- `git status --porcelain` is empty (untracked files count; ignored files such as build output or `.env.local` are lost with the directory: stated, accepted);
- `git ls-remote --heads origin <branch>` returns the worktree's HEAD, so the branch is pushed. The charter tells coders to push their branch before reporting done; without a push the worktree is kept;
- every git call has a 10 s timeout; offline or timed out means keep.

Then `git worktree remove <path>` (never `--force`) and `git worktree prune`. Never `branch -d`, never delete the remote branch. The replies of `close_sessions` and `delete_project` list `worktrees: [{label, removed|kept, reason}]`; the teardown skill reports kept ones.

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

- types: `Charter`, `CharterMember`, `ApprovalMode`; `Member` fields `model`, `command`, `approval`, `worktree` (not `kind`: see section 2); `LaunchRequest.approval`;
- every edit to `toolSchemas.ts` and `instructions.ts` in section 12;
- the handler pipeline in `handlers/agents.ts`: `entry → expandMember (A) → prepareWorktree → LaunchRequest`; calls to `cleanupWorktree` in `closeSessions` and `deleteProject`; both worktree functions are no-op stubs in `src/worktrees/index.ts`;
- a stub `markCharterMember(project, label, state)` in `src/teams/charter.ts`, called when members are added and removed.

| | Owns | Delivers |
| --- | --- | --- |
| **A `coder-templates`** | `src/teams/*` (parse, validate, install, index, charter), `templates/*.md`, `package.json` `files`, `projects/types.ts`, `teamFile.ts` (charter section and the "How everyone works" bullets), `toolSchemas.ts`, `instructions.ts`, `handlers/agents.ts` pipeline, `createProject`, `skills/iterm-fanout/*`, `test/teams/` | Sections 2 to 5 and 12 |
| **B `coder-approvals`** | `src/agents/approval.ts`, `commandLine.ts`, `opencodeApi.ts` (`permissions`), `AgentLauncher.ts` (apply approval; write the member fields at launch; `relaunch` reads them), `ModelSwitcher.ts` if it needs the stored member, `test/agents/` (incl. fail-closed session creation); the spike block in section 6 | Sections 6 and 7. Spike first |
| **C `coder-lifecycle`** | `src/worktrees/*` (replace the stubs), `skills/iterm-project-status/*` (watcher.md, recipe note), `skills/iterm-project-teardown/*`, `skills/iterm-spawn/*`, `test/worktrees/` (incl. a crash relaunch of a coder with a dirty worktree keeps its files), docs rows for worktrees and the watcher | Sections 8 to 11 |

After the seam no file has two owners except this doc (B edits only the spike block).

## 14. Open questions for the user

1. **Sol:** "GPT 5.2 Sol" is not in `opencode models` here; the sample uses `openai/gpt-5.6-sol` for the adversary and reviewers. Right model, right roles? (The proposal falls back to Sonnet when the id is missing.)
2. **Bypass:** `approve-all` and `orchestrator-only` run workers with every check off, including the communicator, which would then post to Slack and Jira unprompted (per-member `ask` is cut from v1). Is the template's choice enough consent, or should the proposal ask separately?
3. **Push:** coders push their branch (no PR) before reporting done. A branch that is not pushed keeps its worktree forever. OK?
4. **Retire:** should finished coders' panes close and their worktrees go automatically (`retire: close`, shown in the proposal), or always wait for your yes?
5. **Watcher:** run on opencode even under a Claude orchestrator (idle cost zero)? May it relaunch, launch planned members and retire finished ones alone, or only report?
6. **Orchestrator mode:** OK that it is advised, never enforced?
7. **Worktrees:** `../<repo>-wt/<project>/<label>`, branch `<project>/<label>`, every coder gets one?
