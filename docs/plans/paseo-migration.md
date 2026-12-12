# Migrating orchestration onto Paseo: design

Status: proposal, no code changed. Branch: `claude/gracious-feynman-aavuep`. Facts about Paseo, opencode and Codex were read from their source on 2026-12-12 (Paseo `3167b62`, opencode `0530f79`, Codex `90404df`); each claim cites the file.

## 1. Goal

iterm-mcp grew from an iTerm driver into an agent orchestrator: launching agents, reading their screens to tell their state, a task daemon, tokens, charters, approvals, worktrees. Paseo already does the bottom half of that with structured events instead of screen reading, on every platform. The user's direction (2026-12-12):

1. **iterm-mcp becomes the iTerm shim again.** Keep the pane tools; above all, creating and closing panes and windows.
2. **The orchestration layer moves out**, probably to its own repo, and is built on Paseo.
3. **opencode first.** Paseo also runs Claude Code, with its own harness, but without a terminal view.
4. **The team layer sits on the orchestration layer:** starting the orchestrator, making a team from a template, roles, approvals and A2A tasks.
5. **iTerm is how the user manages it:** every worker gets a pane, so the user can follow the conversations they care about, review alongside the orchestrator, and type into a worker directly.

## 2. Target shape

```
┌──────────────────────────── user ────────────────────────────┐
│ iTerm: orchestrator pane + one pane per worker (opencode TUI) │
└───────────────▲──────────────────────────────▲───────────────┘
                │ open/close panes, windows     │ same opencode session
        ┌───────┴────────┐               ┌──────┴───────────────────┐
        │ iterm-mcp      │◄── CLI ───────│ team plugin (new repo)   │
        │ (shim, MCP+CLI)│               │ charter, roles, approvals│
        └────────────────┘               │ tasks/A2A, window manager│
                                         └──────┬───────────────────┘
                                                │ Paseo plugin API
                                         ┌──────┴───────────────────┐
                                         │ Paseo daemon             │
                                         │ agents, worktrees,       │
                                         │ permissions, events      │
                                         └──────┬───────────────────┘
                                                │ opencode SDK over HTTP
                                         ┌──────┴───────────────────┐
                                         │ opencode serve           │
                                         └──────────────────────────┘
```

Three pieces, each knowing only the one below it:

| Piece | Knows about | Does not know about |
| --- | --- | --- |
| **iterm-mcp** | iTerm | Paseo, agents, teams |
| **Team plugin** | Paseo, iterm-mcp's CLI, opencode's attach command | iTerm's AppleScript |
| **Paseo** | providers (opencode, Claude, Codex) | teams, iTerm |

## 3. Why a Paseo plugin

The plugin API covers what the team layer needs (`skills/paseo-plugin/SKILL.md`, "Server contributions" and "Hook into agent and workspace operations"; `packages/server/src/server/plugins/agent-tools.ts`):

| Team feature | Paseo plugin mechanism |
| --- | --- |
| Charter text, brief and TEAM.md pointer in every member's prompt | `agent.open.before` → `appendSystemPrompt` |
| Task tools (`task_send`, `task_update`, `task_wait`, …) for members | `defineAgentTool`, attached in `agent.open.before` → `tools`. `execute` gets `{ agent, paseo }`, so the **caller is the Paseo agent**, set by the daemon and never taken from arguments (today: found from the calling pane or token) |
| Saving a member's label, role and project with the agent | `agent.create.before` → `metadata` |
| Approval modes, external-posting rules | `agent.permission.before`: answer a pending permission through `paseo` |
| Knowing a worker finished a turn, handing results on, retire | `agent.turn.after` |
| Opening and closing worker panes | `agent.create.after`, `agent.close.after`, `agent.archive.after` → spawn the iterm-mcp CLI (`spawnProcess` from `@getpaseo/plugin/server`) |
| Retire checks on worktrees | `worktree.create.after`, `workspace.archive.after`; Paseo's own worktrees |
| Telling the user | `server.notifications.send` |
| Template folder, defaults | `registerSettings` |

Paseo's built-in agent-to-agent tools (`create_agent`, `send_agent_prompt`, …) are off by default (`CHANGELOG.md:3865`). Leave them off for members: if the only team tools an agent has are the plugin's, the charter's rules about who may launch or message whom are enforced in code, not just written in the prompt.

## 4. iterm-mcp after the split

A small MCP server plus a CLI over the same code. The CLI is what the plugin calls: deterministic, no model in the loop.

**Tools kept:** `create_session`, `create_sessions`, `list_sessions`, `write_to_terminal`, `send_to_sessions`, `send_keys`, `send_control_character`, `read_terminal_output`, `wait_for_sessions` (settle-time only, no agent-state detection), `close_sessions` (without worktree cleanup).

**Added:**
- `create_window` and `close_window` as their own tools. Today a window only comes from `location: "window"` or `layout: "window"` (`src/mcp/toolSchemas.ts:38,42`), and nothing closes one.
- A `group` on created panes (a project name), so a project's panes can be found, laid out and closed together.
- **CLI:** `iterm-mcp pane open --title <t> --group <g> [--layout side|bottom|window] -- <command…>` prints the pane's `sessionId`; `iterm-mcp pane close <sessionId>`; `iterm-mcp window close --group <g>`; `iterm-mcp pane list --group <g> --json`.

**Removed** (moved or replaced, section 8): `launch_agents`, `relaunch_agent`, `set_agent_model`, every project tool, every `task_*` tool, `watch_project`, `add_remote_agent`, the token tools, and the `iterm-mcp-a2a` daemon binary.

## 5. Panes for workers

### 5.1 What a worker's pane runs

| Provider | Pane | Source |
| --- | --- | --- |
| **opencode** | The real opencode TUI on the same session: `opencode --server http://127.0.0.1:<port> --session <id>`. Paseo runs `opencode serve --port <random>` on loopback; the TUI's `--server` connects to a server URL and `--session` opens a session. | Paseo `providers/opencode/server-manager.ts:352`; opencode `cli-rs/crates/cli/src/args.rs:264,291` |
| Claude (later) | No live TUI is possible: Paseo runs Claude through the Agent SDK. A stream pane (`paseo agent attach <id>` plus a prompt line that calls `paseo agent send`), or none. Taking over for real means archiving in Paseo, then `claude --resume`. | Paseo `providers/claude/agent.ts:4316`; `packages/cli/src/commands/agent/attach.ts` |
| Codex (later) | Possible once Paseo starts `codex app-server` with `--listen unix://…`; then `codex --remote unix://…`. Today Paseo uses the stdio default. | Paseo `codex-app-server-agent.ts:8894`; Codex `app-server-transport/src/transport/mod.rs:123`, `cli/src/main.rs:965` |

### 5.2 Who opens panes

**Recommended: the plugin does it, not an agent.** On `agent.create.after` for a team member, the plugin looks up the opencode server port and session id, runs `iterm-mcp pane open --group <project> --title <label> -- opencode --server … --session …`, and stores the returned `sessionId` in the agent's metadata. On close or archive it runs `iterm-mcp pane close`. The orchestrator still has the iterm-mcp tools for ad-hoc layout ("put coder-2 in its own window"), but nothing depends on it remembering to open a pane.

This replaces the idea of a "window manager" agent with deterministic code. An agent can still be given the job later; the CLI is the same either way.

### 5.3 Following and steering

- **Following:** the pane is the worker's own TUI, so the user sees everything the worker does, as it happens.
- **Direct input:** what the user types goes into the same opencode session. If Paseo's timeline shows that turn (spike S2), `agent.turn.after` fires and the plugin can tell the orchestrator "the user steered coder-1" so its picture stays right.
- **Reviews:** the orchestrator reviews through tasks (a worker's result arrives as a completed task with artifacts); the user reviews in the pane and can answer the worker there or tell the orchestrator.
- **The orchestrator** is a Paseo opencode agent too, with its own pane. That pane is the user's main conversation.

## 6. Team layer on Paseo

### 6.1 Starting and manifesting a team

1. `team start [<template>]` (plugin CLI command or Paseo screen): creates a Paseo workspace, creates the orchestrator agent with `metadata.team = { project, label: "orchestrator" }`, opens its pane.
2. The orchestrator proposes a team from a template, as today (`docs/plans/team-templates.md` sections 2 to 4). The user approves.
3. `create_project` and `launch_member` (plugin tools) store the charter and create each `start: now` member as a Paseo agent: provider and model from the charter, a Paseo worktree when `worktree: true`, the brief as its first prompt, its label and role in metadata. Panes open per section 5.2.

### 6.2 Tasks and A2A

Keep the A2A data model: Task, states, messages, artifacts, Agent Cards. Change the transport.

| Today | On Paseo |
| --- | --- |
| `iterm-mcp-a2a` daemon is the only writer of tasks, over loopback HTTP | The plugin's server process is the only writer; tools run in it |
| Caller from the calling pane or a member token | `execute`'s `agent` |
| Assignee told by typing into its pane, or by opencode's API | `paseo.agents.ref(id)` → send a prompt (spike S4: queued if the agent is busy?) |
| Waiting: `task_wait`, Stop hook, pane monitor | `task_wait` as a plugin tool; `agent.turn.after` instead of the Stop hook and pane monitor |
| Agent Card per member, on disk | Built from charter member + Paseo agent, served by a plugin tool; same shape |
| Remote agents over A2A HTTP with expiring tokens | **Deferred** (decision D3) |

### 6.3 Approvals and external posting

The three approval modes (`approve-all`, `orchestrator-only`, `everywhere`) and the communicator rules map to `agent.permission.before`: allow, deny or leave the prompt to the user, by the member's role and the charter. This replaces command-line flags and opencode permission rules built per launch (`src/agents/approval.ts`). opencode's own `ask` prompts surface in its pane and in Paseo.

### 6.4 Retire and resume

Paseo has archive and resume. The plugin keeps the policy: on a completed task with the worktree clean and pushed, archive the agent (its pane closes via 5.2), mark the charter member `retired` with the Paseo agent id as resume info. Resume = unarchive and reopen the pane.

## 7. Module mapping

From the file list; not every file has been read, so treat the last column as a first cut.

| Folder (lines) | Outcome | Notes |
| --- | --- | --- |
| `terminal/` (2.9k) | **Stays** | Drop `AgentPanes`, `opencodeScreen`, `paneState` (agent states from the screen: Paseo knows them) and `caller` (identity from Paseo) |
| `mcp/` (2.0k) | **Stays, slimmed** | Keep the `io`, `panes`, `sessions` handlers; drop `agents`, `projects`, `orchestratorPane`, `workerGuard`, task and token tools; rewrite `instructions.ts` |
| `agents/` (2.1k) | **Replaced by Paseo** | `AgentLauncher`, `commandLine`, `opencodeApi`, `opencodeCaller`, `ModelSwitcher`, `BriefWatcher`, `agentSessions`. `brief.ts` and `approval.ts` move, rewritten |
| `a2a/` (2.8k) | **Mostly replaced** | HTTP server, JSON-RPC, SSE, daemon, client, keychain go unless remote A2A stays (D3). `stopHook*` → `agent.turn.after` |
| `tasks/` (2.0k) | **Moves** | `TaskService`, `TaskStore`, `TaskWaiter`, `MailBox`, `views`. `WorkerMonitor`, `paneTasks` → Paseo status and hooks |
| `projects/` (1.3k) | **Moves** | `Member.sessionId` becomes `paseoAgentId` plus an optional `paneSessionId` |
| `teams/` (0.6k) | **Moves as is** | Pure code |
| `worktrees/` (0.6k) | **Moves, smaller** | `prepare` → Paseo worktrees; retire checks and `history` stay |
| `events/` (0.7k) | **Moves** | Push to the user via Paseo notifications |
| `auth/` (0.4k) | **Replaced** | Member tokens → Paseo agent identity |
| `protocol/` (0.4k) | **Moves** | Drop `itermMeta` |
| `eval/` (0.7k) | **Moves** | |
| `skills/` | `iterm-spawn` stays; `iterm-fanout`, `iterm-project-status`, `iterm-project-teardown` move, rewritten | |
| `templates/` | **Move** | |

About 3.5k lines stay in iterm-mcp, about 6k move, and about 6k are replaced by Paseo.

## 8. Spikes before building

| # | Question | Pass means |
| --- | --- | --- |
| S1 | Can the plugin learn the opencode server URL and session id of a Paseo agent? | A documented field, or a small upstream change to expose it |
| S2 | Two clients on one opencode session: when the user types in the pane, does Paseo's timeline show the turn and fire `agent.turn.after`? What happens if Paseo sends a prompt while the user's turn runs? | Turn visible; second prompt queued, not lost |
| S3 | Are plugin `tools` delivered to opencode agents (`request.capabilities.tools`)? Paseo's opencode provider has `supportsNativePaseoTools` through its bridge (`opencode-agent.ts:1440`) | Tool calls arrive in `execute` with the right `agent` |
| S4 | Does sending a prompt to a busy agent queue it? | Queued in order |
| S5 | Can `agent.permission.before` answer opencode permission requests? | Allow and deny both work |
| S6 | Can the plugin's server process run the iterm-mcp CLI (Paseo daemon on the Mac, as the user, with Automation permission for iTerm)? | Pane opens from a hook |

## 9. Phases

0. **Spikes** S1 to S6, on a throwaway plugin.
1. **iterm-mcp, additive:** `create_window`, `close_window`, pane groups, the CLI. Tag the last full release (`1.x`) before anything is removed.
2. **New repo, skeleton:** plugin with `teams/`, charter and TEAM.md ported; `team start`; the window-manager hooks. Proves: orchestrator plus manually created opencode workers, each with a live pane.
3. **Tasks:** port `tasks/` and `protocol/`; task tools via `defineAgentTool`; delivery and completion through Paseo.
4. **Approvals and external rules** via `agent.permission.before`.
5. **Retire and resume, worktrees.**
6. **iterm-mcp 2.0:** delete the moved and replaced code; slim the docs, skills and instructions.

## 10. Decisions for the user

| # | Decision | Recommendation |
| --- | --- | --- |
| D1 | Shape of the orchestration layer | A Paseo plugin in a new repo (name to choose), over a separate service using `@getpaseo/client`: hooks and agent tools come with identity and lifecycle built in |
| D2 | Who opens panes | Plugin hooks, deterministic (5.2); the orchestrator keeps the pane tools for ad-hoc layout |
| D3 | Remote A2A over HTTP (agents outside Paseo) | Defer; keep the A2A types so it can come back |
| D4 | Does iterm-mcp know about Paseo? | No: it stays a generic iTerm shim with a CLI |
| D5 | Claude workers | No pane until needed; then the stream pane (5.1) |
| D6 | Existing iterm-mcp users | Tag and freeze `1.x`; `2.0` is the shim |
