// The tool list (names, descriptions, input schemas) that clients see; the handlers are in handlers/.
import type { ListToolsResult } from "@modelcontextprotocol/server";
import { MAX_COLUMNS, MAX_ROWS, MAX_WORKERS_PER_WINDOW } from '../terminal/index.js';
import { sessionIdProperty } from "./schemaProperties.js";

/**
 * The tools/list payload. Every client pays for it on every turn: keep
 * descriptions to what a model needs to choose and call a tool, and don't
 * restate what the schema already says (types, min/max). test/unit/mcp/toolSchemas.test.ts
 * enforces a byte budget.
 */
type Tools = ListToolsResult["tools"];

const gridProperties = {
  workers: { type: "integer", minimum: 1, maximum: MAX_WORKERS_PER_WINDOW, description: "Open N panes sized to fit, splitting the pane (sessionId, default yours) once." },
  addTo: { type: "string", description: "With workers: add to this pane's tab instead; only if asked." },
  layout: { type: "string", enum: ["auto", "side", "bottom", "window"], description: "With workers; only if asked." }
};

const createSessionProperties = {
  location: { type: "string", enum: ["current", "window", "tab"], description: "Default \"current\": split a pane in place." },
  sessionId: { type: "string", description: "With \"current\": the pane to split. Default: yours." },
  rows: { type: "integer", maximum: MAX_ROWS, description: "Default 1." },
  columns: { type: "integer", maximum: MAX_COLUMNS, description: "Default 1." }
};

const groupProperty = { type: "string", description: "Group the new panes join (a project's name, say)." };

const layoutItemProperties = Object.fromEntries(Object.entries(createSessionProperties).map(([k, v]) => [k, (({ description: _d, ...rest }) => rest)(v)]));

/**
 * Tools few sessions need (create_sessions). They are left out of
 * tools/list unless ITERM_MCP_ALL_TOOLS is set; the handlers accept them
 * either way.
 */
export const RARE_TOOLS: readonly string[] = ["create_sessions"];

export const listTools = async (): Promise<ListToolsResult> => {
  const all = allToolSchemas();
  return { tools: process.env.ITERM_MCP_ALL_TOOLS ? all : all.filter(t => !RARE_TOOLS.includes(t.name)) };
};

const allToolSchemas = (): Tools => [
  {
    name: "write_to_terminal",
    description: "Writes text to a pane (usually a command) and waits until it goes quiet (~2 min max; the command may still run). Several panes: send_to_sessions.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string", description: "Command or text to write." }, sessionId: sessionIdProperty },
      required: ["command"]
    }
  },
  {
    name: "read_terminal_output",
    description: "Reads the last N+1 lines of a pane, blank runs collapsed.",
    inputSchema: {
      type: "object",
      properties: { linesOfOutput: { type: "integer", description: "N." }, sessionId: sessionIdProperty },
      required: ["linesOfOutput"]
    }
  },
  {
    name: "send_control_character",
    description: "Sends Control-<letter> to a pane, e.g. 'C'.",
    inputSchema: {
      type: "object",
      properties: { letter: { type: "string" }, sessionId: sessionIdProperty },
      required: ["letter"]
    }
  },
  {
    name: "create_session",
    description: `Opens panes: workers: N for N panes, else a grid split (max ${MAX_ROWS} x ${MAX_COLUMNS}); with location "current" the split pane stays top-left (isOriginal: true).`,
    inputSchema: { type: "object", properties: { ...gridProperties, ...createSessionProperties, group: groupProperty } }
  },
  {
    name: "create_window",
    description: "Opens a window with one pane; returns windowId and sessionId.",
    inputSchema: { type: "object", properties: { group: groupProperty } }
  },
  {
    name: "close_window",
    description: "Closes a window and its panes, or a group's panes (the window too, if only they are in it). Only after the user confirmed.",
    inputSchema: {
      type: "object",
      properties: { windowId: { type: "string", description: "From list_sessions." }, group: { type: "string" } }
    }
  },
  {
    name: "list_sessions",
    description: "Lists iTerm panes (isSelf marks yours). group: only that group's.",
    inputSchema: { type: "object", properties: { group: { type: "string" } } }
  },
  {
    name: "send_to_sessions",
    description: "Types a message into several panes and presses Return, without waiting.",
    inputSchema: {
      type: "object",
      properties: {
        messages: {
          type: "array",
          description: "One per pane.",
          items: { type: "object", properties: { sessionId: { type: "string" }, text: { type: "string" } }, required: ["sessionId", "text"] }
        },
        collapseNewlines: { type: "boolean", description: "Default true (newlines become spaces); false for shell panes taking several lines." }
      },
      required: ["messages"]
    }
  },
  {
    name: "send_keys",
    description: "Presses keys in one pane, without Return: Enter, Escape, Tab, ShiftTab, Backspace, Space, arrows, Home, End, PageUp, PageDown, or one printable character.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, keys: { type: "array", items: { type: "string" }, description: "e.g. [\"Down\", \"Enter\"]" } },
      required: ["sessionId", "keys"]
    }
  },
  {
    name: "wait_for_sessions",
    description: "Returns when panes stop changing (settle), or at the timeout. Not whether a command finished.",
    inputSchema: {
      type: "object",
      properties: {
        sessionIds: { type: "array", items: { type: "string" } },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Default 120." },
        outputLines: { type: "integer", minimum: 0, maximum: 200, description: "Text lines per pane. Default 0." },
        returnWhen: { type: "string", enum: ["all", "any"] }
      },
      required: ["sessionIds"]
    }
  },
  {
    name: "create_sessions",
    description: "Runs several create_session layouts in order. Returns each one's panes or error.",
    inputSchema: {
      type: "object",
      properties: { layouts: { type: "array", items: { type: "object", properties: layoutItemProperties }, description: "Fields as create_session, except workers/addTo/layout." } },
      required: ["layouts"]
    }
  },
  {
    name: "close_sessions",
    description: "Closes panes and what runs in them. Only after the user confirmed.",
    inputSchema: {
      type: "object",
      properties: { sessionIds: { type: "array", items: { type: "string" } } },
      required: ["sessionIds"]
    }
  }
];
