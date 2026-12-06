# Client setup

Detailed setup for each MCP client, the bundled skills and permissions. Build the server first (see the [README](../README.md#installation)).

#### Claude Code

```bash
claude mcp add iterm-mcp --scope user -- node /absolute/path/to/iterm-mcp/build/index.js
```

* `--scope user` makes the server available in every project. `--scope project` writes it into a `.mcp.json` file you can commit and share.
* Check that it is connected with `claude mcp list`, or `/mcp` inside a session.
* To remove it: `claude mcp remove iterm-mcp --scope user`.

#### Skills

The `skills/` folder has Claude Code skills that use these tools:

| Skill | What it does |
| --- | --- |
| `iterm-fanout` | Reads a design doc, groups its action items into at most 6 parallel workers (or the number you give), shows you the plan, then creates a project, splits your current pane into a grid (your session stays top-left), and launches a Claude worker in each pane with a standalone brief.  It then assigns each worker its task with `task_send` and follows the tasks with `task_wait` (Claude Code) or event automations (opencode). |
| `iterm-spawn` | Splits your pane and starts a Claude session (or a shell) beside you for a single task, or opens a tab or window if you ask. |
| `iterm-project-status` | Reads the project's tasks and the panes' health and reports which workers are working, done, blocked, or waiting on you. When you ask, it gives workers new tasks and answers their questions with `task_reply`. When a worker's task is completed, it checks the repo for uncommitted or unpushed work and asks whether to close that worker's pane; it closes only the ones you approve. |
| `iterm-project-teardown` | Checks for busy workers and uncommitted or unpushed work, asks you, then closes panes and deletes the project. Claude may start it when every worker is done, but it never closes anything without your yes. |

Install them as symlinks in `~/.claude/skills`, so `git pull` keeps them current:

```bash
yarn install-skills
```

The skills refer to the tools as `mcp__iterm-mcp__<tool>`, so register the server under the name `iterm-mcp` as shown above. They pre-approve only the read-only and task tools. `create_session(s)`, `launch_agents`, `write_to_terminal`, `send_to_sessions` and `close_sessions` still ask for permission, unless you allow them in your Claude Code settings.

To keep the orchestrator from stopping for its own permission prompts during a long run, allow the tools it uses in a loop. For example, in `~/.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__iterm-mcp__wait_for_sessions",
      "mcp__iterm-mcp__read_terminal_output",
      "mcp__iterm-mcp__get_project",
      "mcp__iterm-mcp__task_send",
      "mcp__iterm-mcp__task_wait",
      "mcp__iterm-mcp__task_reply"
    ]
  }
}
```

Allowing the task tools lets the orchestrator assign work without asking. Leave `close_sessions`, `send_to_sessions` and `send_keys` on ask.

Workers start in your normal permission mode. They may stop at Claude Code's "trust this folder" prompt the first time they open a repo, which you answer in that pane.

#### opencode

```sh
opencode mcp add iterm-mcp --global -- node /absolute/path/to/iterm-mcp/build/index.js
opencode mcp list
```

opencode reads skills from `~/.claude/skills` too, so the `yarn install-skills` step covers both. By default opencode puts MCP tools behind Code Mode, so a model has to search for a tool before it can call it. The skills give the exact call (`tools["iterm-mcp"].<tool>(...)`) to skip that. To list the tools to the model directly instead, set `"codemode": false` on the server in `~/.config/opencode/opencode.json` (`mcp.servers["iterm-mcp"]`). The skills name tools as `mcp__iterm-mcp__<tool>` only in their Claude Code `allowed-tools` header, which opencode ignores.

opencode starts MCP servers from its background service and shares them between sessions, so `ITERM_SESSION_ID` doesn't tell the server which pane is calling. It works that out per call from the session id opencode sends:

* Agents it launched, in a project or not, are started with `opencode --session <id>` and recorded in `~/.iterm-mcp/projects.json`.
* An orchestrator confirms its pane by passing `orchestratorSessionId` (from `echo $ITERM_SESSION_ID`) to `create_project`; the skills do this. The server checks the pane runs opencode and isn't another agent's.
* Otherwise it looks for the one opencode pane titled `OC | <session title>`, and failing that guesses the focused pane. A guess is only kept for a few seconds and is never saved as the caller's pane.

Under Claude Code each session runs its own copy of the server inside its pane, so its environment decides and `orchestratorSessionId` can't override it. The same skills and tools work for either CLI, and for mixed teams.

#### Claude Desktop

Add the server to `~/Library/Application Support/Claude/claude_desktop_config.json`, then restart Claude Desktop:

```json
{
  "mcpServers": {
    "iterm-mcp": {
      "command": "node",
      "args": ["/absolute/path/to/iterm-mcp/build/index.js"]
    }
  }
}
```
