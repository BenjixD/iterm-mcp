#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import CommandExecutor from "./CommandExecutor.js";
import TtyOutputReader from "./TtyOutputReader.js";
import SendControlCharacter from "./SendControlCharacter.js";
import SessionManager, { MAX_ROWS, MAX_COLUMNS } from "./SessionManager.js";
import { normalizeSessionId } from "./ItermScript.js";

const sessionIdProperty = {
  type: "string",
  description: "Optional iTerm session id (from create_session or list_sessions). Defaults to the active session of the frontmost window."
};

const server = new Server(
  {
    name: "iterm-mcp",
    version: "0.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "write_to_terminal",
        description: "Writes text to the active iTerm terminal - often used to run a command in the terminal",
        inputSchema: {
          type: "object",
          properties: {
            command: {
              type: "string",
              description: "The command to run or text to write to the terminal"
            },
            sessionId: sessionIdProperty,
          },
          required: ["command"]
        }
      },
      {
        name: "read_terminal_output",
        description: "Reads the output from the active iTerm terminal",
        inputSchema: {
          type: "object",
          properties: {
            linesOfOutput: {
              type: "integer",
              description: "The number of lines of output to read."
            },
            sessionId: sessionIdProperty,
          },
          required: ["linesOfOutput"]
        }
      },
      {
        name: "send_control_character",
        description: "Sends a control character to the active iTerm terminal (e.g., Control-C, or special sequences like ']' for telnet escape)",
        inputSchema: {
          type: "object",
          properties: {
            letter: {
              type: "string",
              description: "The letter corresponding to the control character (e.g., 'C' for Control-C, ']' for telnet escape)"
            },
            sessionId: sessionIdProperty,
          },
          required: ["letter"]
        }
      },
      {
        name: "create_session",
        description: `Creates a new iTerm window (or a new tab in the current window) and optionally divides it into a grid of split panes, at most ${MAX_ROWS} rows x ${MAX_COLUMNS} columns. Returns the session id of every pane; pass a session id to the other tools to target that pane.`,
        inputSchema: {
          type: "object",
          properties: {
            location: {
              type: "string",
              enum: ["window", "tab"],
              description: "Create a new window (default) or a new tab in the current window."
            },
            rows: {
              type: "integer",
              minimum: 1,
              maximum: MAX_ROWS,
              description: `Number of pane rows (1-${MAX_ROWS}, default 1).`
            },
            columns: {
              type: "integer",
              minimum: 1,
              maximum: MAX_COLUMNS,
              description: `Number of pane columns (1-${MAX_COLUMNS}, default 1).`
            },
            profile: {
              type: "string",
              description: "Optional iTerm profile name. Uses the default profile when omitted."
            }
          }
        }
      },
      {
        name: "list_sessions",
        description: "Lists every iTerm session (pane) across all windows and tabs with its id, name, tty and whether it is the active session.",
        inputSchema: {
          type: "object",
          properties: {}
        }
      },
      {
        name: "close_session",
        description: "Closes a single iTerm session (pane) by id.",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: {
              type: "string",
              description: "The id of the session to close."
            }
          },
          required: ["sessionId"]
        }
      }
    ]
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  switch (request.params.name) {
    case "write_to_terminal": {
      let executor = new CommandExecutor();
      const command = String(request.params.arguments?.command);
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      const beforeCommandBuffer = await TtyOutputReader.retrieveBuffer(sessionId);
      const beforeCommandBufferLines = beforeCommandBuffer.split("\n").length;
      
      await executor.executeCommand(command, sessionId);
      
      const afterCommandBuffer = await TtyOutputReader.retrieveBuffer(sessionId);
      const afterCommandBufferLines = afterCommandBuffer.split("\n").length;
      const outputLines = afterCommandBufferLines - beforeCommandBufferLines

      return {
        content: [{
          type: "text",
          text: `${outputLines} lines were output after sending the command to the terminal. Read the last ${outputLines} lines of terminal contents to orient yourself. Never assume that the command was executed or that it was successful.`
        }]
      };
    }
    case "read_terminal_output": {
      const linesOfOutput = Number(request.params.arguments?.linesOfOutput) || 25
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      const output = await TtyOutputReader.call(linesOfOutput, sessionId)

      return {
        content: [{
          type: "text",
          text: output
        }]
      };
    }
    case "send_control_character": {
      const ttyControl = new SendControlCharacter();
      const letter = String(request.params.arguments?.letter);
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      await ttyControl.send(letter, sessionId);
      
      return {
        content: [{
          type: "text",
          text: `Sent control character: Control-${letter.toUpperCase()}`
        }]
      };
    }
    case "create_session": {
      const args = request.params.arguments ?? {};
      const manager = new SessionManager();
      const result = await manager.createSession({
        location: args.location === undefined ? undefined : (String(args.location) as "window" | "tab"),
        rows: args.rows === undefined ? undefined : Number(args.rows),
        columns: args.columns === undefined ? undefined : Number(args.columns),
        profile: args.profile === undefined ? undefined : String(args.profile),
      });

      return {
        content: [{
          type: "text",
          text: `Created a new ${result.location} (window id ${result.windowId}) with a ${result.rows}x${result.columns} grid. The top-left pane is now active. Pass a sessionId to write_to_terminal / read_terminal_output / send_control_character to target a specific pane.\n${JSON.stringify(result.sessions, null, 2)}`
        }]
      };
    }
    case "list_sessions": {
      const manager = new SessionManager();
      const sessions = await manager.listSessions();
      return {
        content: [{
          type: "text",
          text: JSON.stringify(sessions, null, 2)
        }]
      };
    }
    case "close_session": {
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      if (!sessionId) {
        throw new Error("sessionId is required");
      }
      const manager = new SessionManager();
      await manager.closeSession(sessionId);
      return {
        content: [{
          type: "text",
          text: `Closed session ${sessionId}`
        }]
      };
    }
    default:
      throw new Error("Unknown tool");
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((error) => {
  console.error("Server error:", error);
  process.exit(1);
});
