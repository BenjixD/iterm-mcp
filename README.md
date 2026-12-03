# iterm-mcp
A Model Context Protocol server that gives the model access to your iTerm sessions: it can run commands, read output, and open new windows, tabs and split-pane grids.

> **This is a fork.** It adds window, tab and pane management (`create_session`, `list_sessions`, `close_session`) and per-pane targeting to the original [iterm-mcp](https://github.com/ferrislucas/iterm-mcp). The npm package and Smithery listing install the original, so build this fork from source to get these features (see [Installation](#installation)).

![Main Image](.github/images/demo.gif)

### Features

**Efficient Token Use:** iterm-mcp gives the model the ability to inspect only the output that the model is interested in. The model typically only wants to see the last few lines of output even for long running commands.

**Natural Integration:** You share iTerm with the model. You can ask questions about what's on the screen, or delegate a task to the model and watch as it performs each step.

**Full Terminal Control and REPL support:** The model can start and interact with REPL's as well as send control characters like ctrl-c, ctrl-z, etc.

**Multiple Sessions and Split Panes:** The model can open a new window or tab, split it into a grid of up to 3 rows x 4 columns, and run commands in, read from, or close any pane by its session id.

**Easy on the Dependencies:** iterm-mcp is built with minimal dependencies. It's designed to be easy to add to Claude Code, Claude Desktop and other MCP clients.


## Safety Considerations

* The user is responsible for using the tool safely.
* No built-in restrictions: iterm-mcp makes no attempt to evaluate the safety of commands that are executed.
* Models can behave in unexpected ways. The user is expected to monitor activity and abort when appropriate.
* For multi-step tasks, you may need to interrupt the model if it goes off track. Start with smaller, focused tasks until you're familiar with how the model behaves.

## Tools

### Terminal I/O
| Tool | Parameters | What it does |
| --- | --- | --- |
| `write_to_terminal` | `command`, `sessionId?` | Writes text to a session, usually to run a command. Returns the number of lines of output the command produced. |
| `read_terminal_output` | `linesOfOutput`, `sessionId?` | Reads the last N lines from a session. |
| `send_control_character` | `letter`, `sessionId?` | Sends a control character (e.g. `C` for Ctrl-C, `]` for the telnet escape, `ESC`). |

If `sessionId` is left out, these act on the active session of the frontmost window, as in the original server.

### Session management
| Tool | Parameters | What it does |
| --- | --- | --- |
| `create_session` | `location?` (`"window"` or `"tab"`, default `"window"`), `rows?` (1-3, default 1), `columns?` (1-4, default 1), `profile?` | Opens a new window, or a tab in the current window, and splits it into a `rows` x `columns` grid. Returns each pane's `row`, `column` and `sessionId`, and leaves the top-left pane active. |
| `list_sessions` | none | Lists every pane in every window and tab, with its `windowId`, `tabIndex`, `sessionId`, `name`, `tty` and `isCurrent`. |
| `close_session` | `sessionId` | Closes one pane. |

Example `create_session` result for `rows: 1, columns: 2`:

```json
[
  { "row": 0, "column": 0, "sessionId": "8F1C4E2A-..." },
  { "row": 0, "column": 1, "sessionId": "0B7D93C5-..." }
]
```

> **Pane sizes:** iTerm halves a pane on every split. Grids with 1, 2 or 4 columns and 1 or 2 rows come out even; 3 columns or 3 rows come out 1/4, 1/4, 1/2. Use iTerm's *Window → Arrange Split Panes Evenly* to even them out.

### Example prompts
* "Open a 2x2 iTerm grid. Start the dev server in the top-left, run the tests in watch mode top-right, and tail the logs along the bottom."
* "List my iTerm sessions and tell me which one is running `vim`."
* "Close the panes you opened."

## Requirements

* macOS with iTerm2 running
* Node version 18 or greater
* The first time the server drives iTerm, macOS asks whether the app running your MCP client (your terminal, or Claude Desktop) may control iTerm. Allow it. To change it later, go to System Settings → Privacy & Security → Automation.


## Installation

Build the fork:

```bash
git clone https://github.com/BenjixD/iterm-mcp.git
cd iterm-mcp
yarn install
yarn run build
```

This produces `build/index.js`. The steps below need its absolute path. Run `yarn run build` again after any change to the source, then restart your MCP client.

### Claude Code

```bash
claude mcp add iterm-mcp --scope user -- node /absolute/path/to/iterm-mcp/build/index.js
```

* `--scope user` makes the server available in every project. `--scope project` writes it into a `.mcp.json` file you can commit and share.
* Check that it is connected with `claude mcp list`, or `/mcp` inside a session.
* To remove it: `claude mcp remove iterm-mcp --scope user`.

### Claude Desktop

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

### Original package (without the fork's features)

The original server is on npm and can be run with `npx -y iterm-mcp`. It does not have the session management tools or `sessionId` support.

#### Installing via Smithery

To install the original package for Claude Desktop automatically via [Smithery](https://smithery.ai/server/iterm-mcp):

```bash
npx -y @smithery/cli install iterm-mcp --client claude
```
[![smithery badge](https://smithery.ai/badge/iterm-mcp)](https://smithery.ai/server/iterm-mcp)

## Development

Install dependencies:
```bash
yarn install
```

Build the server:
```bash
yarn run build
```

For development with auto-rebuild:
```bash
yarn run watch
```

Run the unit tests:
```bash
yarn test
```

### Debugging

Since MCP servers communicate over stdio, debugging can be challenging. We recommend using the [MCP Inspector](https://github.com/modelcontextprotocol/inspector), which is available as a package script:

```bash
yarn run inspector
yarn debug <command>
```

The Inspector will provide a URL to access debugging tools in your browser.
