// The tool list (names, descriptions, input schemas) that clients see; the handlers are in handlers/.
import type { ListToolsResult } from "@modelcontextprotocol/server";
import { ROLE_KINDS } from '../projects/index.js';
import { MAX_COLUMNS, MAX_ROWS, MAX_WORKERS_PER_WINDOW } from '../terminal/index.js';
import { projectIdProperty, sessionIdProperty } from "./schemaProperties.js";
import { remoteToolSchemas, taskToolSchemas, tokenToolSchemas } from "./taskToolSchemas.js";

/**
 * The tools/list payload. Every client pays for it on every turn: keep
 * descriptions to what a model needs to choose and call a tool, and don't
 * restate what the schema already says (types, min/max). test/unit/mcp/toolSchemas.test.ts
 * enforces a byte budget.
 */
type Tools = ListToolsResult["tools"];

const roleKindProperty = { type: "string", enum: [...ROLE_KINDS], description: "Names its pane. Default: guessed." };

const launchAgentProperties = {
  sessionId: { type: "string", description: "Pane at a shell prompt. Omit for a new one." },
  workingDirectory: { type: "string", description: "Usually the repo root." },
  prompt: { type: "string", description: "Starting brief; {{label}} {{role}} {{teamFile}} {{sessionId}} {{projectId}} {{projectName}} {{workingDirectory}} are filled per agent." },
  promptFile: { type: "string", description: "Instead of prompt: a file." },
  label: { type: "string", description: "Short name." },
  role: { type: "string", description: "One line on what it owns." },
  roleKind: roleKindProperty,
  task: { type: "string", description: "Sent as a task once it is up (needs projectId)." },
  taskFile: { type: "string", description: "Instead of task: a file." },
  projectId: { type: "string", description: "Project to register it in." },
  member: { type: "string", description: "Team member id; fills role, model, agent." },
  worktree: { type: "boolean", description: "Own git worktree." },
  extraArgs: { type: "string", description: "Extra CLI flags." },
  model: { type: "string", description: "Default: claude-sonnet-5-5. opencode: 'provider/model'. 'default': the CLI's own." }
};

const workerPaneProperties = {
  workers: { type: "integer", minimum: 1, maximum: MAX_WORKERS_PER_WINDOW, description: "Open N grouped worker panes in your tab." },
  addTo: { type: "string", description: "With workers: join this pane's group; only if asked." },
  layout: { type: "string", enum: ["auto", "side", "bottom", "window"], description: "With workers; only if asked." }
};

const createSessionProperties = {
  location: { type: "string", enum: ["current", "window", "tab"], description: "Default \"current\": split a pane in place." },
  sessionId: { type: "string", description: "With \"current\": the pane to split. Default: yours." },
  rows: { type: "integer", maximum: MAX_ROWS, description: "Default 1." },
  columns: { type: "integer", maximum: MAX_COLUMNS, description: "Default 1." }
};

const groupProperty = { type: "string", description: "Group (a project's name) the new panes join." };

const layoutItemProperties = Object.fromEntries(Object.entries(createSessionProperties).map(([k, v]) => [k, (({ description: _d, ...rest }) => rest)(v)]));

/**
 * Tools that no skill uses and few sessions need. They are left out of
 * tools/list unless ITERM_MCP_ALL_TOOLS is set; the handlers accept them
 * either way.
 */
export const RARE_TOOLS: readonly string[] = ["watch_project", "send_control_character", "create_sessions", "add_remote_agent", "a2a_issue_token", "a2a_revoke_token", "a2a_list_tokens"];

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
    description: `Opens panes: workers: N for workers, else a grid split (max ${MAX_ROWS} x ${MAX_COLUMNS}); with location "current" the split pane stays top-left (isOriginal: true). Never launch an agent or type commands in your own pane.`,
    inputSchema: { type: "object", properties: { ...workerPaneProperties, ...createSessionProperties, group: groupProperty } }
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
    description: "Lists iTerm panes (isSelf marks yours; project panes have projectId and label). projectId or group: only that one's.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" }, group: { type: "string" } } }
  },
  {
    name: "send_to_sessions",
    description: "Types a message into several panes and presses Return, without waiting; flags panes where it may sit unsent.",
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
    description: "Presses keys in one pane, without Return: Enter, Escape, Tab, ShiftTab, Backspace, Space, arrows, Home, End, PageUp, PageDown, or one printable character. Never answer a permission or trust prompt for the user.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, keys: { type: "array", items: { type: "string" }, description: "e.g. [\"Down\", \"Enter\"]" } },
      required: ["sessionId", "keys"]
    }
  },
  {
    name: "wait_for_sessions",
    description: "Pane health check; returns when panes settle. Agent panes get a state (working, starting, idle, approval, unsent, model-unavailable, exited) and a reason. A permission or trust prompt ends the wait (needsApproval, approvalPrompt): tell the user which pane and what it asks, never answer it, then call again with waitThroughApprovals: true. Whether a worker finished: task_wait.",
    inputSchema: {
      type: "object",
      properties: {
        sessionIds: { type: "array", items: { type: "string" } },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Default 120." },
        outputLines: { type: "integer", minimum: 0, maximum: 200, description: "Text lines per pane. Default 0." },
        waitThroughApprovals: { type: "boolean", description: "Keep watching prompting panes; use after telling the user." },
        returnWhen: { type: "string", enum: ["all", "any"] }
      },
      required: ["sessionIds"]
    }
  },
  {
    name: "watch_project",
    description: "wait_for_sessions over every live agent pane of projects (plus extra panes); returns on the first news: new output, permission or trust prompt, model-unavailable, unsent, or exited. Health only: results come from task_wait.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        projectIds: { type: "array", items: { type: "string" }, description: "Instead of projectId." },
        sessionIds: { type: "array", items: { type: "string" }, description: "Extra panes." },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Default 60." },
        outputLines: { type: "integer", minimum: 1, maximum: 200, description: "Per agent with news. Default 15." },
        waitThroughApprovals: { type: "boolean", description: "Keep watching prompting agents; use after telling the user." },
        maxApprovalWaitSeconds: { type: "integer", minimum: 10, maximum: 3600, description: "Default 180." }
      }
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
    name: "launch_agents",
    description: "Starts agents concurrently, one per entry: your own CLI in workingDirectory with the prompt as brief, registered in projectId if given. No sessionId: a new pane. Entries succeed or fail alone. With a task, waits up to 60 s for the agent to come up, then task_sends it (taskId); one on a permission or trust prompt gets no task and has health.needsApproval.",
    inputSchema: {
      type: "object",
      properties: {
        agents: { type: "array", items: { type: "object", properties: launchAgentProperties, required: ["workingDirectory"] } },
        orchestratorSessionId: { type: "string", description: "Your pane (opencode: isSelf in list_sessions)." }
      },
      required: ["agents"]
    }
  },
  {
    name: "close_sessions",
    description: "Closes panes and what runs in them, and removes a clean pushed worktree. Only after the user confirmed.",
    inputSchema: {
      type: "object",
      properties: { sessionIds: { type: "array", items: { type: "string" } } },
      required: ["sessionIds"]
    }
  },
  {
    name: "create_project",
    description: "Creates a project; the calling pane is its orchestrator. Its team file (TEAM.md) holds context and roster; give agents {{teamFile}}.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The id is derived from it." },
        team: { type: "string", description: "Template name or draft path." },
        context: { type: "string", description: "Team file markdown: goal, decisions, conventions." },
        orchestratorSessionId: { type: "string", description: "Your pane ($ITERM_SESSION_ID); always pass it." }
      },
      required: ["name"]
    }
  },
  {
    name: "set_project_context",
    description: "Replaces the context in a project's team file. Tell running agents to re-read it after a big change.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, context: { type: "string", description: "Markdown. Empty string clears it." } },
      required: ["projectId", "context"]
    }
  },
  {
    name: "list_projects",
    description: "Lists projects with session counts.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "get_project",
    description: "Shows a project and each session (label, kind, directory, pane open or not), optionally recent output, and scheduledModelSwitches.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, outputLines: { type: "integer", minimum: 0, maximum: 200, description: "Text lines per open pane. Default 0." } },
      required: ["projectId"]
    }
  },
  {
    name: "add_session_to_project",
    description: "Adds an existing pane to a project (or updates its entry). One project per pane.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: projectIdProperty,
        sessionId: { type: "string" },
        label: { type: "string", description: "Short name." },
        kind: { type: "string", enum: ["agent", "shell"], description: "Default 'shell'." },
        role: { type: "string", description: "One line." },
        roleKind: { type: "string", description: "As launch_agents." },
      },
      required: ["projectId", "sessionId", "label"]
    }
  },
  {
    name: "remove_session_from_project",
    description: "Removes a session from a project without closing the pane.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, sessionId: { type: "string" } },
      required: ["projectId", "sessionId"]
    }
  },
  {
    name: "delete_project",
    description: "Deletes a project (folder archived). Panes stay open unless closeSessions is true; only after the user confirmed.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, closeSessions: { type: "boolean", description: "Also close its open panes." } },
      required: ["projectId"]
    }
  },
  {
    name: "relaunch_agent",
    description: "Restarts the agent in a pane from the same brief (conversation lost; project entry kept), optionally on another model: for an unavailable model, a brief that never went in, or a fresh start.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The agent's pane." },
        projectId: { type: "string", description: "Default: the pane's project." },
        model: { type: "string" },
        extraArgs: { type: "string" },
        workingDirectory: { type: "string", description: "Only outside a project." },
        promptFile: { type: "string", description: "Only outside a project." },
      },
      required: ["sessionId"]
    }
  },
  {
    name: "set_agent_model",
    description: "Switches a running worker to another model, keeping its conversation. \"after-task\": once its open task is done or waiting for input (lost if this server restarts); \"cancel\" drops it.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string" },
        model: { type: "string", description: "opencode: 'provider/model'." },
        when: { type: "string", enum: ["now", "after-task", "cancel"], description: "Default \"now\"." }
      },
      required: ["sessionId"]
    }
  },
  ...taskToolSchemas(),
  ...remoteToolSchemas(),
  ...tokenToolSchemas()
];
