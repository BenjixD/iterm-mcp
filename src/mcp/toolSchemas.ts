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

const skillsProperty = {
  type: "array",
  description: "Agent Card skills, each { id?, name, description, tags?, examples? }. Default: one made from label and role.",
  items: { type: "object" }
};

const roleKindProperty = { type: "string", enum: [...ROLE_KINDS], description: "Names its pane. Default: guessed." };

const launchAgentProperties = {
  sessionId: { type: "string", description: "Existing pane at a shell prompt. Omit to open a new worker pane." },
  workingDirectory: { type: "string", description: "Usually the repo root. Absolute or ~/ path." },
  prompt: { type: "string", description: "Starting brief; omit for an empty session. {{label}}, {{role}}, {{teamFile}}, {{sessionId}}, {{projectId}}, {{projectName}}, {{workingDirectory}} are filled in per agent. Longer than a few lines: use promptFile." },
  promptFile: { type: "string", description: "Instead of prompt: a file as the brief (shareable by several agents; placeholders filled per agent)." },
  label: { type: "string", description: "Short name, e.g. 'api-auth'." },
  role: { type: "string", description: "One line on what it owns; listed in the team file." },
  roleKind: roleKindProperty,
  task: { type: "string", description: "Sent as a task once it is up (needs projectId): what to do and what done looks like; may point at the brief." },
  taskFile: { type: "string", description: "Instead of task: a file with its text." },
  skills: skillsProperty,
  projectId: { type: "string", description: "Project to register it in." },
  extraArgs: { type: "string", description: "Extra CLI flags, e.g. '--permission-mode plan'." },
  model: { type: "string", description: "Default: $ITERM_MCP_WORKER_MODEL, else claude-sonnet-5-5. opencode: 'provider/model' (bare name = anthropic), checked against models allowed in workingDirectory; another allowed provider of the same model is used if needed. 'default': the CLI's own." },
  command: { type: "string", description: "Default: $ITERM_MCP_AGENT_COMMAND, else your own CLI." }
};

const workerPaneProperties = {
  workers: { type: "integer", minimum: 1, maximum: MAX_WORKERS_PER_WINDOW, description: "Open this many grouped worker panes in your tab (joining its worker group), instead of rows/columns." },
  addTo: { type: "string", description: "With workers: join this worker pane's group. Only if the user asked; the tab's group is joined by default." },
  layout: { type: "string", enum: ["auto", "side", "bottom", "window"], description: "With workers. Default \"auto\"; set only if the user asked." }
};

const createSessionProperties = {
  location: { type: "string", enum: ["current", "window", "tab"], description: "\"current\" (default): split a pane in place. Or a new \"window\" or \"tab\"." },
  sessionId: { type: "string", description: "With \"current\": the pane to split. Default: yours, then the focused one." },
  rows: { type: "integer", minimum: 1, maximum: MAX_ROWS, description: "Default 1." },
  columns: { type: "integer", minimum: 1, maximum: MAX_COLUMNS, description: "Default 1." },
  profile: { type: "string", description: "iTerm profile name." }
};

const layoutItemProperties = Object.fromEntries(Object.entries(createSessionProperties).map(([k, v]) => [k, (({ description: _d, ...rest }) => rest)(v)]));

/**
 * Tools that no skill uses and few sessions need. They are left out of
 * tools/list unless ITERM_MCP_ALL_TOOLS is set; the handlers accept them
 * either way.
 */
export const RARE_TOOLS: readonly string[] = ["watch_project", "add_remote_agent", "a2a_issue_token", "a2a_revoke_token", "a2a_list_tokens"];

export const listTools = async (): Promise<ListToolsResult> => {
  const all = allToolSchemas();
  return { tools: process.env.ITERM_MCP_ALL_TOOLS ? all : all.filter(t => !RARE_TOOLS.includes(t.name)) };
};

const allToolSchemas = (): Tools => [
  {
    name: "write_to_terminal",
    description: "Writes text to a pane, usually to run a command, and waits until it goes quiet (about two minutes at most, then says so; the command may still run). For several panes use send_to_sessions.",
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
    description: "Sends Control-<letter> to a pane: 'C' for Control-C, ']' for telnet escape.",
    inputSchema: {
      type: "object",
      properties: { letter: { type: "string" }, sessionId: sessionIdProperty },
      required: ["letter"]
    }
  },
  {
    name: "create_session",
    description: `Opens panes. For agent workers pass workers: N (grouped in your tab; a new window only if it would be too cluttered). Otherwise splits a pane into a grid of at most ${MAX_ROWS} rows x ${MAX_COLUMNS} columns; with location "current" the split pane stays top-left (isOriginal: true). Never launch an agent or type commands into your own pane. Returns every pane's session id.`,
    inputSchema: { type: "object", properties: { ...workerPaneProperties, ...createSessionProperties } }
  },
  {
    name: "list_sessions",
    description: "Lists every iTerm pane: id, name, tty, whether active; project panes also projectId and label; isSelf marks yours. projectId: only that project's panes.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" } } }
  },
  {
    name: "send_to_sessions",
    description: "Types a message into several panes and presses Return in each, without waiting for replies; flags panes where it may still sit unsent. Messages to project agents get a server-added sender marker, e.g. \"[from orchestrator]\". Collect replies with wait_for_sessions. Newlines become spaces unless collapseNewlines is false.",
    inputSchema: {
      type: "object",
      properties: {
        messages: {
          type: "array",
          minItems: 1,
          description: "One per pane; text may differ.",
          items: { type: "object", properties: { sessionId: { type: "string" }, text: { type: "string" } }, required: ["sessionId", "text"] }
        },
        collapseNewlines: { type: "boolean", description: "Default true. Set false only for shell panes that should receive several lines." }
      },
      required: ["messages"]
    }
  },
  {
    name: "send_keys",
    description: "Presses keys in one pane, in order, without Return: Enter, Escape, Tab, ShiftTab, Backspace, Space, Up, Down, Left, Right, Home, End, PageUp, PageDown, or one printable character. E.g. Enter to submit text left in a prompt, End to jump to the bottom of a scrolled view. Never answer a permission or trust prompt for the user.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, keys: { type: "array", minItems: 1, items: { type: "string" }, description: "e.g. [\"Down\", \"Enter\"]." } },
      required: ["sessionId", "keys"]
    }
  },
  {
    name: "wait_for_sessions",
    description: "Pane health check; returns when the panes settle (agents: stop working; others: settleSeconds without change). Each result has state for agent panes (working, starting, idle, approval, unsent, model-unavailable, exited) with a reason when not working or idle. Pane text only with outputLines > 0 (what was added since you last got the pane) or when the pane needs a person. returnWhen \"any\" returns on the first news, the others marked interrupted. A permission or trust prompt ends the wait (needsApproval, approvalPrompt): tell the user which pane and what it asks, never answer it yourself, then call again with waitThroughApprovals: true. Whether a worker finished is in its task: use task_wait.",
    inputSchema: {
      type: "object",
      properties: {
        sessionIds: { type: "array", minItems: 1, items: { type: "string" } },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Default 120." },
        settleSeconds: { type: "integer", minimum: 1, maximum: 60, description: "Default 3." },
        outputLines: { type: "integer", minimum: 0, maximum: 200, description: "Pane text lines per pane. Default 0: state only (text still comes for a pane that needs a person)." },
        returnOnApproval: { type: "boolean", description: "Default true." },
        waitThroughApprovals: { type: "boolean", description: "Keep watching prompting panes until answered; use after telling the user." },
        maxApprovalWaitSeconds: { type: "integer", minimum: 10, maximum: 3600, description: "Default 180." },
        returnWhen: { type: "string", enum: ["all", "any"] },
        newOnly: { type: "boolean", description: "Default true: only what was added since you last got the pane." }
      },
      required: ["sessionIds"]
    }
  },
  {
    name: "watch_project",
    description: "wait_for_sessions over every live agent pane of one or more projects (plus extra panes); returns on the first news: paused with new output, a permission or trust prompt, can't work (model-unavailable, unsent), or exited. Health only: results come from task_wait. Keep calls short (default 60 s). To keep watching a team in opencode, use event automations on worker.attention and task.updated instead of looping.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        projectIds: { type: "array", items: { type: "string" }, description: "Instead of projectId." },
        sessionIds: { type: "array", items: { type: "string" }, description: "Extra panes." },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Default 60. Keep it short." },
        outputLines: { type: "integer", minimum: 1, maximum: 200, description: "Per agent with news. Default 15." },
        waitThroughApprovals: { type: "boolean", description: "Keep watching prompting agents until the user answers. Default false; use after telling the user." },
        maxApprovalWaitSeconds: { type: "integer", minimum: 10, maximum: 3600, description: "Default 180." }
      }
    }
  },
  {
    name: "create_sessions",
    description: "Runs several create_session layouts in order (each can change which window is current). Returns each one's panes or error.",
    inputSchema: {
      type: "object",
      properties: { layouts: { type: "array", minItems: 1, items: { type: "object", properties: layoutItemProperties }, description: "Each entry takes the same fields as create_session, except workers/addTo/layout." } },
      required: ["layouts"]
    }
  },
  {
    name: "launch_agents",
    description: "Starts agents, one per entry, concurrently: runs your own CLI (claude or opencode) in workingDirectory with the prompt as its brief and registers it in projectId if given. An entry without sessionId gets a new worker pane (as create_session with workers). Entries succeed or fail alone; a duplicate sessionId or label is rejected. With a task on any entry it checks the agents came up (up to 60 s) and task_sends each healthy one its task (taskId); one on a permission or trust prompt is not sent it and has health.needsApproval. health is state and reason, never pane text. Without a task, opencode returns once it took its brief (up to about 45 s), Claude at once.",
    inputSchema: {
      type: "object",
      properties: {
        agents: { type: "array", minItems: 1, items: { type: "object", properties: launchAgentProperties, required: ["workingDirectory"] } },
        layout: { type: "string", enum: ["auto", "side", "bottom", "window"], description: "As create_session, for entries without sessionId." },
        addTo: { type: "string", description: "As create_session, for entries without sessionId." },
        orchestratorSessionId: { type: "string", description: "Your pane (opencode: isSelf in list_sessions); its size sets the layout." }
      },
      required: ["agents"]
    }
  },
  {
    name: "close_sessions",
    description: "Closes panes, ending whatever runs in them, including agents. Only after the user confirmed closing these sessions.",
    inputSchema: {
      type: "object",
      properties: { sessionIds: { type: "array", minItems: 1, items: { type: "string" } } },
      required: ["sessionIds"]
    }
  },
  {
    name: "create_project",
    description: "Creates a project: a named group of agents and shells working toward one goal. The calling pane becomes its orchestrator. Its team file (TEAM.md) holds the context and a roster kept current; give agents its path with {{teamFile}} in their brief.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The id is derived from it." },
        description: { type: "string" },
        designDoc: { type: "string", description: "Absolute path to the plan the tasks come from." },
        context: { type: "string", description: "Markdown for the team file: goal, decisions, conventions, contracts. Replace later with set_project_context." },
        orchestratorSessionId: { type: "string", description: "Your pane: $ITERM_SESSION_ID. Pass it whenever you can (opencode shares one server between sessions)." }
      },
      required: ["name"]
    }
  },
  {
    name: "set_project_context",
    description: "Replaces the context in a project's team file (roster and rules are kept automatically). Tell running agents to re-read it after a significant change.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, context: { type: "string", description: "Markdown. Empty string clears it." } },
      required: ["projectId", "context"]
    }
  },
  {
    name: "list_projects",
    description: "Lists all projects with their session counts.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "get_project",
    description: "Shows a project and each session: label, kind, working directory, brief file, whether the pane is open, optionally recent output. Pending set_agent_model switches: scheduledModelSwitches.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, outputLines: { type: "integer", minimum: 0, maximum: 200, description: "Pane text lines per open pane. Default 0." } },
      required: ["projectId"]
    }
  },
  {
    name: "add_session_to_project",
    description: "Adds an existing pane to a project (or updates its entry) and names it; for shells or agents you started yourself. One project per pane.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: projectIdProperty,
        sessionId: { type: "string" },
        label: { type: "string", description: "Short task name, e.g. 'api-auth'." },
        kind: { type: "string", enum: ["agent", "shell"], description: "Default 'shell'." },
        role: { type: "string", description: "One line; listed in the team file." },
        roleKind: { type: "string", description: "As launch_agents." },
        workingDirectory: { type: "string", description: "Recorded only; does not cd." },
        notes: { type: "string" }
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
    description: "Deletes a project, archiving its folder (tokens, tasks, events) under $ITERM_MCP_HOME/archive/. Panes stay open unless closeSessions is true; set that only after the user confirmed closing them.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, closeSessions: { type: "boolean", description: "Also close every open pane. Default false." } },
      required: ["projectId"]
    }
  },
  {
    name: "relaunch_agent",
    description: "Quits the agent in a pane and restarts it from the same brief (label, role, directory and project entry kept; the conversation is lost), optionally on another model or flags. For a worker whose model is unavailable, whose brief never went in, or that should start over. Returns what launch_agents does.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The agent's pane." },
        projectId: { type: "string", description: "Default: the project the pane is in." },
        model: { type: "string" },
        extraArgs: { type: "string" },
        command: { type: "string" },
        workingDirectory: { type: "string", description: "Only for a pane not in a project, or to change it." },
        promptFile: { type: "string", description: "Only for a pane outside a project, or another brief." },
        label: { type: "string", description: "Only to change it." },
        role: { type: "string", description: "Only to change it." },
        skills: { type: "array", items: { type: "object" } }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "set_agent_model",
    description: "Switches a running worker to another model, keeping its conversation (opencode's API; /model for Claude Code). opencode models are checked as at launch, with alternatives listed on failure. when \"after-task\": switches once the worker's open task is completed, failed, canceled, rejected or waiting for input (until this server restarts); \"cancel\" drops the pending switch; a newer \"after-task\" replaces it.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The worker's pane." },
        model: { type: "string", description: "e.g. 'claude-sonnet-5-5'; opencode: 'provider/model'." },
        when: { type: "string", enum: ["now", "after-task", "cancel"], description: "Default \"now\"." }
      },
      required: ["sessionId"]
    }
  },
  ...taskToolSchemas(),
  ...remoteToolSchemas(),
  ...tokenToolSchemas()
];
