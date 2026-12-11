# Tools

Every tool the server offers. Parameters and exact behavior are in the schemas in [`src/mcp/toolSchemas.ts`](../src/mcp/toolSchemas.ts) and [`taskToolSchemas.ts`](../src/mcp/taskToolSchemas.ts); this page says what each group is for. Without `sessionId`, pane tools act on the frontmost window's active pane. Terms (pane, member, brief, task) are defined in [architecture.md](architecture.md).

## Terminal

| Tool | Use |
| --- | --- |
| `write_to_terminal` | Type a command into a pane and wait until it goes quiet. Refuses an agent pane whose agent has exited: `relaunch_agent` it. |
| `read_terminal_output` | Read the last N lines of a pane. |
| `send_control_character`, `send_keys` | Send Ctrl-C and the like, or named keys (`Enter`, `Escape`, arrows...) without Return. `send_control_character` is listed only with `ITERM_MCP_ALL_TOOLS=1`. |
| `send_to_sessions` | Type into several panes at once, for shell panes and free-form chat. Work for an agent is a task (`task_send`). Flags agent panes where the text may still be sitting unsent. |
| `wait_for_sessions` | Health check of several panes: returns when they settle, with a `state` for agents (`working`, `idle`, `approval`, `exited`, `starting`, `unsent`, `model-unavailable`). Returns early at a permission or trust prompt (`needsApproval`) so you can tell the user. Pane text comes only with `outputLines` > 0, or for a pane a person must act on (approval prompt, `model-unavailable`, `unsent`, `exited`). It says nothing about what a worker achieved: that comes from `task_wait`. |
| `watch_project` | The same for every live agent of a project; returns on the first news. Listed only with `ITERM_MCP_ALL_TOOLS=1`. |

Text and Return are typed 300 ms apart (`ITERM_MCP_SUBMIT_DELAY_MS`), because Claude Code treats a burst as a paste and a newline in a paste doesn't submit.

## Layout

| Tool | Use |
| --- | --- |
| `create_session` | With `workers: N`, open N grouped worker panes in your tab: beside or below your pane, or, when the tab already holds worker panes, added to that group (`addTo` picks a group pane). Splitting is the default; a new window opens only if the tab would get too cluttered (more than 6 workers, a worker under 60x10, or your pane under 80x20; see below) or with `layout: "window"`, and the reply says why. Without it, split a pane into a `rows` x `columns` grid, or open a window or tab. |
| `create_sessions` | Several of those in one call. Listed only with `ITERM_MCP_ALL_TOOLS=1`. |
| `list_sessions` | All panes with window, tab, tty, project and label; your own pane is marked `isSelf` when the server knows it (`selfGuessed` when it only guessed from focus; under opencode an unknown pane is never marked). |
| `close_sessions` | Close panes. A member's worktree is removed only if it is clean, pushed (or already merged) and unused (never forced; branches stay); the reply (also `close_session`'s) lists `worktrees: [{ label, status: "removed" \| "kept", reason? }]`. `delete_project` lists them too. |

Clutter limits (read once by the server): `ITERM_MCP_MAX_WORKERS_PER_TAB` (6), `ITERM_MCP_MIN_WORKER_COLUMNS` (60), `ITERM_MCP_MIN_WORKER_ROWS` (10). 80x12 stays the preferred worker size that ranks the splits, not a reason to leave the tab.

iTerm halves a pane on every split: grids of 1, 2 or 4 columns come out even, 3 come out 1/4, 1/4, 1/2 (*Window → Arrange Split Panes Evenly* fixes it).

## Projects and agents

| Tool | Use |
| --- | --- |
| `create_project`, `set_project_context`, `list_projects`, `get_project`, `delete_project` | A project is a named team. The pane that creates it is the orchestrator. `get_project` lists members (`alive: false` once a pane is closed) and pending model switches; `delete_project` archives its folder under `$ITERM_MCP_HOME/archive/`. |
| `add_session_to_project`, `remove_session_from_project` | Register an existing pane as a member, or unregister it. |
| `launch_agents` | Start agents in panes, one entry per agent; see below. Anything longer than a few lines goes in a file (`promptFile`, `taskFile`) so it isn't also in the orchestrator's context. |
| `relaunch_agent` | Quit the agent in a pane and start it again from the same brief, optionally on another model. For a worker whose model is unavailable, whose brief never went in, or that should start over. |
| `set_agent_model` | Switch a running worker's model in place, now or `after-task`. |

Each project has a team file, `~/.iterm-mcp/projects/<id>/TEAM.md`: the orchestrator's context, the roster and the task rules, rewritten whenever the project changes. Messages the server types into an agent's pane start with the sender, from the registry and not from the model: `[from orchestrator]`. Task reminders are pointers, `[iterm-mcp] 2 tasks need you (T-7, T-9): task_list`, with ids only; the sender is in the task.

### Launching agents

`launch_agents` opens a pane for each entry without a `sessionId`, writes the entry's `prompt` (or `promptFile`) to a brief file, starts the agent, and registers it in the project. Placeholders in a brief (`{{label}}`, `{{role}}`, `{{teamFile}}`, ...) are filled in per agent. An entry with a `task` (or `taskFile`, a file holding its text) is sent that task once its agent is up; an agent stopped at a permission or trust prompt is not, and comes back with `health.needsApproval`. `health` is the pane's state and reason, never its text.

* **CLI:** workers run the same CLI as the orchestrator (`claude` or `opencode`), found from the process tree and then the environment. `ITERM_MCP_AGENT_COMMAND`, or `command` on an entry, overrides it.
* **Model:** Claude Sonnet 5.5 unless `ITERM_MCP_WORKER_MODEL` or the entry's `model` says otherwise; `default` leaves it to the CLI. For opencode (`provider/model`, `anthropic` assumed) the model is checked against `opencode models` in the working directory: the same model through another allowed provider is used with a warning, and an unavailable one fails before anything is typed.
* **Brief delivery:** Claude Code is told to read the brief file once its input box is ready (passing it on the command line fired before trust prompts and was lost); opencode gets it with `--prompt`.
* **Approval:** in a project with a charter, a Claude worker starts with the team's approval mode (`approve-all` and `orchestrator-only`: `--permission-mode bypassPermissions`; `everywhere`: the CLI's asking mode, with the `iterm-mcp` tools allowed) and an opencode worker's session is created with the equivalent permission rules, together with its model. The rules also keep everyone but the communicator out of the template's external servers (`slack`, `atlassian`) and, best effort, off `gh pr comment|review` and `gh issue`; the communicator asks first unless the charter says `external: auto`. An opencode session that cannot be created with its rules or a non-default model fails the launch instead of running on opencode's default. `model`, `command`, `approval` and `worktree` are stored on the member, so `relaunch_agent` starts it the same way; a `--permission-mode` in `extraArgs` wins. A launch that bypasses permissions warns when `~/.claude/settings.json` lacks `skipDangerousModePermissionPrompt` (Claude then waits at a one-time confirmation), and `everywhere` warns when the CLI's asking mode cannot be found. An external server name that would also match `iterm-mcp` (`mcp`, `iterm`) is not denied. Claude workers get `--session-id`, kept as `claudeSessionId`; a `resume` brings the conversation back (`claude --resume`, `opencode --session`) without typing a brief.
* **Names:** a worker is called `<Kind>: <label> · <project>` (`Developer: coder-api · Self-improve iterm-mcp`) in its iTerm pane, its opencode session title and Claude Code's `--name` (what `claude --resume` takes). The kind is the entry's `roleKind` (`orchestrator`, `developer`, `research`, `reviewer`, `communicator`, `watcher`), else guessed from the first word of the label or role that names one (`coder-*`, `dev*` developer; `research*` research, so `research-adversary` too; `*review*`, `qa` reviewer; `slack`, `jira` communicator; `watch*`, `monitor*` watcher), else `Worker`. It is stored on the member, so `relaunch_agent` keeps the name. The project part is cut to 28 characters. `create_project` and `launch_agents` rename the orchestrator's pane, and its opencode session, to `Orchestrator: <project>` once; Claude Code can't have its session renamed from outside, so only its pane is renamed (`/rename` sets the session name).
* **Problems:** an agent that starts but can't work (opencode shows its model as unavailable, or leaves the brief unsent) comes back `ok: false, launched: true` with a `state` and reason. It is running and registered: fix it with `relaunch_agent`.

## Tasks, tokens and remote agents

The `task_*` tools (`task_send`, `task_get`, `task_list`, `task_update`, `task_reply`, `task_cancel`, `task_wait`) are how members give each other work; see [a2a.md](a2a.md). `task_get` returns the last 2 messages unless `historyLength` asks for more; `task_list` the last one. `add_remote_agent` adds an A2A agent outside iTerm, and `a2a_issue_token`, `a2a_revoke_token` and `a2a_list_tokens` manage the tokens remote agents use. These last four are listed only with `ITERM_MCP_ALL_TOOLS=1`; the server accepts every tool either way.

## What the tool list leaves out

The tool list and the server instructions are sent on every turn, so the descriptions hold only what a model needs to choose and call a tool (`yarn measure` shows the cost). The rest is here. Every tool accepts all the parameters below although its schema does not list them.

* **Hidden tools** (`RARE_TOOLS`): `watch_project`, `send_control_character`, `create_sessions` and the remote and token tools. Set `ITERM_MCP_ALL_TOOLS=1` to list them. `task_update` is a worker tool, but it stays listed: opencode runs one server for orchestrator and workers, so the list cannot depend on who asks.
* **`wait_for_sessions`:** `settleSeconds` (default 3; quiet time that counts as settled for non-agent panes), `returnOnApproval` (default true), `maxApprovalWaitSeconds` (default 180, with `waitThroughApprovals`), `newOnly` (default true: only text added since the pane was last read). `returnWhen: "any"` returns on the first news and marks the panes that had no news `interrupted`.
* **`launch_agents`:** `command` (default `$ITERM_MCP_AGENT_COMMAND`, else your own CLI), `skills` (Agent Card skills `{ id?, name, description, tags?, examples? }`; default one made from label and role), `addTo` and `layout` as in `create_session`. `model` defaults to `$ITERM_MCP_WORKER_MODEL`, else `claude-sonnet-5-5`; for opencode it is checked against the models allowed in `workingDirectory`. With a `task`, `launch_agents` waits up to 60 s for the agents to come up; without one, opencode returns once it took its brief (up to about 45 s), Claude at once. A duplicate `sessionId` or `label` is rejected. `member` (a charter member id, needs a project with a team) fills `label`, `role`, `roleKind`, `model`, `command` (only when the template names an `agent`; else the default above applies), `worktree` and the approval mode from the charter, and puts the member's base context at the top of its brief; what the entry says wins. A retired member comes back with its saved conversation. `worktree: true` gives the agent its own git worktree.
* **Worktrees:** an entry with `worktree: true` (or a team member whose charter says so) works in its own git worktree, `<repo parent>/<repo>-wt/<label>` on branch `feat/<label>`, started from the HEAD of `workingDirectory`. A branch is never silently reused: if `feat/<label>` or its path is taken, `<repo>-wt/<project>-<label>` on `feat/<project>-<label>` is tried, and if that is taken too the launch fails with the reason. Only a member coming back (a relaunch, or a retired one resumed) reuses its own branch. The worktree is recorded on the member, so `relaunch_agent` returns to it with its uncommitted files. When a member ends (`close_session`, `close_sessions`, `delete_project`), its worktree goes only if it is clean, no other member works in it, and its branch is on `origin` at its HEAD or everything on it is already in `origin`'s default branch (merged; `git merge-base --is-ancestor` or `git cherry`; a squash merge is not seen); `git worktree remove` is never forced and branches are never deleted. A worker that completed its task, in a team whose charter says `retire: close`, is retired once its pane has been idle for 60 s with no open task: how to resume it is recorded on its charter member, its pane is closed, its worktree removed, a line added to `HISTORY.md`, and the orchestrator told by `worker.attention` `retired` (or `retire-blocked` while work is unpushed or uncommitted). The watcher is never retired.
* **`create_session`:** `profile` (iTerm profile name). With `workers: N` the panes join your tab's group; a new window opens only when the tab would get too cluttered.
* **`relaunch_agent`:** `command`, `label`, `role`, `skills`, to change them.
* **`create_project`:** `description`, `designDoc` (path to the plan the tasks come from), `team` (a template name from `~/.config/iterm-mcp/templates/INDEX.md`, or the path of a draft copy). The team becomes the project's charter: a `## Charter` section and Model and State columns in `TEAM.md`, and the template text is kept as `template.md` in the project folder. An unknown name is an error that lists the available ones. See `skills/iterm-fanout/team.md`.
* **`add_session_to_project`:** `workingDirectory` (recorded only, no `cd`), `notes`.
* **`task_send`:** `contextId` groups related tasks. **`task_list`:** `contextId`, `statusTimestampAfter` (ISO 8601), `pageSize` (default 50, max 100), `historyLength` (default 1), `includeArtifacts`. **`task_update`:** artifacts also take `description` and `data` (any JSON). **`task_wait`:** also returns `pending`.
* **`send_to_sessions`:** messages to project agents get the sender marker, e.g. `[from orchestrator]`.
