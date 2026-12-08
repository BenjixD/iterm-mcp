// The tool list (names, descriptions, input schemas) that clients see; the handlers are in handlers/.
import type { ListToolsResult } from "@modelcontextprotocol/server";
import { MAX_ROWS, MAX_COLUMNS } from "../terminal/SessionManager.js";
import { MAX_WORKERS_PER_WINDOW } from "../terminal/layout.js";
import { MAX_WAIT_SECONDS, UPDATE_STATES } from "./TaskTools.js";

/**
 * The tools/list payload. Every client pays for it on every turn: keep
 * descriptions to what a model needs to choose and call a tool, and don't
 * restate what the schema already says (types, min/max). test/unit/ToolSchemas
 * enforces a byte budget.
 */
type Tools = ListToolsResult["tools"];

const projectIdProperty = { type: "string", description: "Project id." };
const sessionIdProperty = { type: "string", description: "iTerm session id (from create_session or list_sessions). Default: the frontmost window's active session." };
const taskProjectIdProperty = { type: "string", description: "Default: the project you belong to." };
const taskIdProperty = { type: "string", description: "e.g. T-7." };
const memberProperty = { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] as { type: string; items?: { type: string } }[] };

const skillsProperty = {
  type: "array",
  description: "For the A2A Agent Card and the roster. Default: one skill made from label and role.",
  items: {
    type: "object",
    properties: {
      id: { type: "string", description: "Default: slug of name." },
      name: { type: "string" },
      description: { type: "string" },
      tags: { type: "array", items: { type: "string" }, description: "Default [projectId, \"worker\"]." },
      examples: { type: "array", items: { type: "string" } }
    },
    required: ["name", "description"]
  }
};

const launchAgentProperties = {
  sessionId: { type: "string", description: "Existing pane at a shell prompt. Omit to open a new worker pane." },
  workingDirectory: { type: "string", description: "Usually the repo root. Absolute or ~/ path." },
  prompt: { type: "string", description: "Starting brief. Omit for an empty session. {{label}}, {{role}}, {{teamFile}}, {{sessionId}}, {{projectId}}, {{projectName}} and {{workingDirectory}} are filled in per agent." },
  promptFile: { type: "string", description: "Instead of prompt: an existing file as the brief (e.g. one brief for several agents). Placeholders in it are filled in per agent." },
  label: { type: "string", description: "Short task name, e.g. 'api-auth'; also names the brief file." },
  role: { type: "string", description: "One line on what it owns; listed in the team file." },
  task: { type: "string", description: "Sent as a task once it is up (needs projectId). Say what done looks like; it can just point at the brief." },
  skills: skillsProperty,
  projectId: { type: "string", description: "Project to register it in." },
  extraArgs: { type: "string", description: "Extra CLI flags, e.g. '--permission-mode plan'." },
  model: { type: "string", description: "Default: $ITERM_MCP_WORKER_MODEL, else claude-sonnet-5-5. A name like 'claude-opus-5-5', or for opencode 'provider/model' (checked against the models allowed in workingDirectory; a bare name is anthropic's; if that provider isn't allowed, the same model via another allowed one is used). 'default' leaves it to the CLI." },
  command: { type: "string", description: "Default: $ITERM_MCP_AGENT_COMMAND, else the CLI you run in (claude or opencode)." }
};

const workerPaneProperties = {
  workers: { type: "integer", minimum: 1, maximum: MAX_WORKERS_PER_WINDOW, description: "Open this many worker panes, grouped and readable, while your pane keeps the larger part. Use instead of rows/columns. Returns only the worker panes." },
  addTo: { type: "string", description: "With workers: add to an existing worker group by splitting this worker pane." },
  layout: { type: "string", enum: ["auto", "side", "bottom", "window"], description: "With workers. \"auto\" (default) picks side, bottom or a new window from your pane's size. Set it only if the user asked for a placement." }
};

const createSessionProperties = {
  location: { type: "string", enum: ["current", "window", "tab"], description: "\"current\" (default): split a pane in place, keeping it top-left. \"window\": new window. \"tab\": new tab." },
  sessionId: { type: "string", description: "With \"current\": the pane to split. Default: your own pane, then the focused one." },
  rows: { type: "integer", minimum: 1, maximum: MAX_ROWS, description: "Default 1." },
  columns: { type: "integer", minimum: 1, maximum: MAX_COLUMNS, description: "Default 1." },
  profile: { type: "string", description: "iTerm profile name (default profile if omitted)." }
};

const layoutItemProperties = Object.fromEntries(Object.entries(createSessionProperties).map(([k, v]) => [k, (({ description: _d, ...rest }) => rest)(v)]));

const taskToolSchemas = (): Tools => [
  {
    name: "task_send",
    description: "Gives work to members as tasks and nudges their panes; use it for all assignments and questions between members. Same text: `to` and `message`. Different text per member: `messages`. Returns [{ taskId?, to, nudged, error?, warning?, reason?, exited?, delivered?, note? }] per recipient; a failure has error and no taskId. The orchestrator's pane is never typed into: a task to it has nudged: false, delivered: \"events\" and a note; it is stored and not a failure (the orchestrator learns through task_wait and task.updated events). A worker whose pane shows a shell (agent not running) is not typed into: the task is kept and the result has nudged: false, exited: true and a reason; relaunch_agent it.",
    inputSchema: {
      type: "object",
      properties: {
        to: { ...memberProperty, description: "Member label or list of labels (may include \"orchestrator\"); not yourself." },
        message: { type: "string", description: "The brief or question. Say what done looks like." },
        messages: {
          type: "array",
          description: "Instead of to and message: one { to, message } per recipient.",
          items: { type: "object", properties: { to: memberProperty, message: { type: "string" } }, required: ["to", "message"] }
        },
        contextId: { type: "string", description: "contextId of a related earlier task, to group them." },
        projectId: taskProjectIdProperty
      }
    }
  },
  {
    name: "task_get",
    description: "Reads a task: state, history and artifacts. Sender, assignee and orchestrator only.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdProperty,
        historyLength: { type: "integer", minimum: 0, description: "Last N messages only (0 for none). Default: all." },
        projectId: taskProjectIdProperty
      },
      required: ["taskId"]
    }
  },
  {
    name: "task_list",
    description: "Lists tasks, newest update first. The orchestrator sees all; others what they sent or were assigned. Returns { tasks, nextPageToken, pageSize, totalSize }; pass a non-empty nextPageToken as pageToken for the next page.",
    inputSchema: {
      type: "object",
      properties: {
        contextId: { type: "string" },
        state: { type: "string", enum: ["submitted", "working", "input-required", "auth-required", "completed", "failed", "canceled", "rejected"] },
        from: { type: "string", description: "Sent by this member." },
        to: { type: "string", description: "Assigned to this member." },
        statusTimestampAfter: { type: "string", description: "ISO 8601: changed at or after." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Default 50." },
        pageToken: { type: "string" },
        historyLength: { type: "integer", minimum: 0, description: "Last N messages per task. Default: last message only." },
        includeArtifacts: { type: "boolean", description: "Default false." },
        projectId: taskProjectIdProperty
      }
    }
  },
  {
    name: "task_update",
    description: "Assignee only. Sets your task's state, adds a message or attaches artifacts. Set \"working\" when you start. input-required, auth-required, completed, failed and rejected need a message (the question, the one-sentence result, the reason); then end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdProperty,
        state: { type: "string", enum: [...UPDATE_STATES] },
        message: { type: "string", description: "Question, result, reason or progress note." },
        artifacts: {
          type: "array",
          description: "Results to attach, e.g. a branch or file paths.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              description: { type: "string" },
              text: { type: "string" },
              url: { type: "string" },
              data: { description: "Any JSON value." }
            },
            required: ["name"]
          }
        },
        projectId: taskProjectIdProperty
      },
      required: ["taskId"]
    }
  },
  {
    name: "task_reply",
    description: "Sender or orchestrator. Adds a message to an open task (an answer or new instructions) and nudges the assignee. A task waiting for input goes back to working.",
    inputSchema: {
      type: "object",
      properties: { taskId: taskIdProperty, message: { type: "string" }, projectId: taskProjectIdProperty },
      required: ["taskId", "message"]
    }
  },
  {
    name: "task_cancel",
    description: "Sender or orchestrator. Cancels an open task and tells the assignee to stop.",
    inputSchema: {
      type: "object",
      properties: { taskId: taskIdProperty, reason: { type: "string", description: "Shown to the assignee." }, projectId: taskProjectIdProperty },
      required: ["taskId"]
    }
  },
  {
    name: "task_wait",
    description: `Waits up to ${MAX_WAIT_SECONDS} s for news on your open tasks (orchestrator: all): returns when one changes, with returnWhen "all" when all are finished or need input, or on timeout; early with \`attention\` when an assignee needs someone (approval prompt, stalled). Returns { changed: [{ id, from, to, state, lastMessage, artifacts }], attention?, pending?, timedOut?, cursor }; pass the cursor to the next call. task_get has the full history.`,
    inputSchema: {
      type: "object",
      properties: {
        taskIds: { type: "array", items: { type: "string" }, description: "Default: all your open tasks." },
        returnWhen: { type: "string", enum: ["any", "all"], description: "\"any\" (default): the first change. \"all\": every task finished or needs input." },
        timeoutSeconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, description: "Default 50." },
        cursor: { type: "string", description: "From the previous task_wait." },
        projectId: taskProjectIdProperty
      }
    }
  }
];

const remoteToolSchemas = (): Tools => [
  {
    name: "add_remote_agent",
    description: "Orchestrator only. Adds a remote A2A agent (outside iTerm, JSON-RPC protocol 1.x) to a project so task_send works for it like for a pane worker. Fetches and stores its Agent Card from cardUrl; a credential goes into the macOS Keychain and is never shown again. Its tasks appear as R-<n>; task_wait, task_get and task_list follow them. Re-run with the same label to update the card or credential.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: projectIdProperty,
        label: { type: "string", description: "Member name, e.g. 'researcher'; the task_send recipient." },
        cardUrl: { type: "string", description: "Agent Card URL, usually https://host/.well-known/agent-card.json." },
        role: { type: "string", description: "One line; listed in the team file." },
        credential: { type: "string", description: "Bearer token or API key, as its card says." }
      },
      required: ["projectId", "label", "cardUrl"]
    }
  }
];

const tokenToolSchemas = (): Tools => [
  {
    name: "a2a_issue_token",
    description: "Orchestrator only. Lets a remote A2A agent (outside iTerm) send tasks to this project's members over HTTP. Adds remote member `label` if missing and returns a bearer token once, with expiresAt (only its hash is kept), plus URL templates for Agent Cards. Issuing again for the label rotates it: the old token works for graceMinutes, then is dropped. Expired tokens get 401. Tasks sent with the token come from `label`.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: projectIdProperty,
        label: { type: "string", description: "e.g. 'adk-reviewer'. Letters, digits, '.', '_', '-'; not 'orchestrator'." },
        role: { type: "string", description: "One line; listed in the team file." },
        ttlDays: { type: "number", description: "Default 30, max 365." },
        graceMinutes: { type: "number", description: "When rotating: default 15, max 1440; 0 revokes the old token at once." }
      },
      required: ["projectId", "label"]
    }
  },
  {
    name: "a2a_revoke_token",
    description: "Orchestrator only. Revokes a remote member's bearer token (also one in a grace window): its next request gets 401. The member stays on the roster with its tasks.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, label: { type: "string" } },
      required: ["projectId", "label"]
    }
  },
  {
    name: "a2a_list_tokens",
    description: "Orchestrator only. Lists the project's tokens by label: kind, createdAt, expiresAt, whether a grace window is open. Never shows tokens or hashes.",
    inputSchema: { type: "object", properties: { projectId: projectIdProperty }, required: ["projectId"] }
  }
];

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
    description: "Writes text to a terminal pane, usually to run a command. Waits until the pane goes quiet (for a Claude agent pane: its whole reply); after about two minutes it stops waiting and says so, and the command may still be running. To message several panes use send_to_sessions, then wait_for_sessions.",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string", description: "Command or text to write." }, sessionId: sessionIdProperty },
      required: ["command"]
    }
  },
  {
    name: "read_terminal_output",
    description: "Reads the last N+1 lines of a pane (the extra line keeps the final line from being cut off), blank runs collapsed.",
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
    description: `Opens panes. For agent workers pass workers: N: they are grouped beside or below your pane (or in a new window) and sized to stay readable. Otherwise it splits a pane into a grid of at most ${MAX_ROWS} rows x ${MAX_COLUMNS} columns. With location "current" (default) it splits the pane you run in, in place: that pane stays top-left (isOriginal: true) and the rest are new; never launch an agent or type commands into your own pane. Returns the session id of every pane.`,
    inputSchema: { type: "object", properties: { ...workerPaneProperties, ...createSessionProperties } }
  },
  {
    name: "list_sessions",
    description: "Lists every iTerm pane across all windows and tabs: id, name, tty, whether active. Project panes also show projectId and label; isSelf marks the pane this server runs in. Pass projectId to list only that project's panes (avoids leftovers from earlier runs).",
    inputSchema: { type: "object", properties: { projectId: { type: "string" } } }
  },
  {
    name: "send_to_sessions",
    description: "Types a message into several panes and presses Return in each (a separate keystroke, so Claude prompts submit reliably) without waiting for replies; about 0.6 s later it flags panes where the message may still sit unsent. Messages to project agents get a sender marker added by the server, e.g. \"[from orchestrator]\"; text typed by the user has none. Then call wait_for_sessions to collect replies. Newlines become spaces unless collapseNewlines is false.",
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
    description: "Presses keys in one pane, in order, without adding Return: Enter, Escape, Tab, ShiftTab, Backspace, Space, Up, Down, Left, Right, Home, End, PageUp, PageDown, or one printable character. Use it to submit text left in a prompt (Enter), jump to the bottom of a scrolled view (End), or move through a menu. Enter on a permission or trust prompt answers it: never do that for the user.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" }, keys: { type: "array", minItems: 1, items: { type: "string" }, description: "e.g. [\"Down\", \"Enter\"]." } },
      required: ["sessionId", "keys"]
    }
  },
  {
    name: "wait_for_sessions",
    description: "Watches several panes at once. Claude Code and opencode panes settle when the agent stops working; others after settleSeconds without change. Each result has the pane's health for agent panes (working, starting, idle, approval, unsent, model-unavailable, exited; starting and the last three come with a reason) and only the output added since you last got this pane (outputIsNew; unchanged: true if none). returnWhen \"all\" (default) waits for every pane, e.g. to collect replies after send_to_sessions; \"any\" returns when one pane has news, the others marked interrupted. A permission or trust prompt ends the wait by default (needsApproval, with the prompt text): tell the user which pane and what it asks, never answer it yourself, then call again with waitThroughApprovals: true. This is pane health only; whether a worker finished or needs input is in its tasks: use task_wait.",
    inputSchema: {
      type: "object",
      properties: {
        sessionIds: { type: "array", minItems: 1, items: { type: "string" } },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Default 120. Panes still changing come back with settled: false." },
        settleSeconds: { type: "integer", minimum: 1, maximum: 60, description: "Default 3." },
        outputLines: { type: "integer", minimum: 1, maximum: 200, description: "Per pane. Default 25." },
        returnOnApproval: { type: "boolean", description: "Stop as soon as any pane waits on a prompt. Default true." },
        waitThroughApprovals: { type: "boolean", description: "Keep watching prompting panes until the user answers. Default false; use after telling the user." },
        maxApprovalWaitSeconds: { type: "integer", minimum: 10, maximum: 3600, description: "With waitThroughApprovals: return anyway after a prompt sits this long. Default 180." },
        returnWhen: { type: "string", enum: ["all", "any"] },
        newOnly: { type: "boolean", description: "Only output added since you last got the pane. Default true; false: the last outputLines lines." }
      },
      required: ["sessionIds"]
    }
  },
  {
    name: "watch_project",
    description: "Watches the panes of every live agent in one or more projects (plus extra panes) and returns when one has news: paused with new output, waiting on a permission or trust prompt, can't work (model-unavailable, unsent), or exited. Pane health only; what workers achieved, and whether one is blocked or needs input, comes from task_wait. Agents still working come back as working with a few lines. Keep calls short (default 60 s): you can't answer the user while it waits. To keep watching a team don't loop: in opencode create event automations on this server's worker.attention and task.updated events (see tools.opencode.list_mcp_events) and end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        projectIds: { type: "array", items: { type: "string" }, description: "Several projects, instead of projectId." },
        sessionIds: { type: "array", items: { type: "string" }, description: "Extra panes, e.g. agents outside any project." },
        timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Default 60. Keep it short." },
        outputLines: { type: "integer", minimum: 1, maximum: 200, description: "Per agent with news. Default 15." },
        waitThroughApprovals: { type: "boolean", description: "Keep watching prompting agents until the user answers. Default false; use after telling the user." },
        maxApprovalWaitSeconds: { type: "integer", minimum: 10, maximum: 3600, description: "With waitThroughApprovals: return anyway after a prompt sits this long. Default 180." }
      }
    }
  },
  {
    name: "create_sessions",
    description: "Runs several create_session layouts in order in one call (each can change which window is current). Returns each layout's panes or error.",
    inputSchema: {
      type: "object",
      properties: { layouts: { type: "array", minItems: 1, items: { type: "object", properties: layoutItemProperties }, description: "Each entry takes the same fields as create_session, except workers/addTo/layout." } },
      required: ["layouts"]
    }
  },
  {
    name: "launch_agents",
    description: "Starts agents, one per entry (one entry for a single agent), all concurrently: cds into workingDirectory and runs the CLI you run in (claude or opencode) with the prompt as its brief (saved to a file first, so long prompts are safe). Names each pane and registers it in projectId if given. An entry without sessionId gets a new worker pane (as create_session with workers), so no separate create_session call is needed. Each succeeds or fails alone; a sessionId or a label (in one project) used twice is rejected. With a `task` on any entry it also checks the agents came up (like wait_for_sessions, up to 60 s) and task_sends each healthy one its task, returning taskId; an agent on a permission or trust prompt is not sent it and comes back with health.needsApproval. Without `task`: opencode returns once it has taken its brief (up to about 45 s), Claude at once.",
    inputSchema: {
      type: "object",
      properties: {
        agents: { type: "array", minItems: 1, items: { type: "object", properties: launchAgentProperties, required: ["workingDirectory"] } },
        layout: { type: "string", enum: ["auto", "side", "bottom", "window"], description: "For entries without sessionId, as create_session." },
        addTo: { type: "string", description: "For entries without sessionId: add to this worker pane's group, as create_session." },
        orchestratorSessionId: { type: "string", description: "Your own pane ($ITERM_SESSION_ID), whose size decides the layout for new panes." }
      },
      required: ["agents"]
    }
  },
  {
    name: "close_sessions",
    description: "Closes panes. Ends whatever runs in them, including agents. Only call it after the user has confirmed closing these specific sessions.",
    inputSchema: {
      type: "object",
      properties: { sessionIds: { type: "array", minItems: 1, items: { type: "string" } } },
      required: ["sessionIds"]
    }
  },
  {
    name: "create_project",
    description: "Creates a project: a named group of sessions (agents and shells) working toward one goal, possibly across repos. Saved on disk. The pane you call it from becomes its orchestrator. Its shared team file (TEAM.md) holds the context and roster, kept up to date automatically; pass its path to agents with {{teamFile}} in their brief.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The id is derived from it." },
        description: { type: "string" },
        designDoc: { type: "string", description: "Absolute path to the plan the tasks come from." },
        context: { type: "string", description: "Markdown for the whole team: goal, decisions, conventions, contracts. Written to the team file; replace later with set_project_context." },
        orchestratorSessionId: { type: "string", description: "Your own pane: $ITERM_SESSION_ID (`echo $ITERM_SESSION_ID`). Pass it whenever you can: opencode shares one server between sessions, so this is how the server knows your pane." }
      },
      required: ["name"]
    }
  },
  {
    name: "set_project_context",
    description: "Replaces the general context in a project's team file (goal, decisions, conventions, contracts). The roster and message rules are kept up to date automatically. Tell running agents to re-read the file after a significant change.",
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
    description: "Shows a project and each session: label, kind, working directory, brief file, whether the pane is open, optionally recent output. Pending set_agent_model switches are listed as scheduledModelSwitches.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, outputLines: { type: "integer", minimum: 0, maximum: 200, description: "Recent lines per open pane. Default 0." } },
      required: ["projectId"]
    }
  },
  {
    name: "add_session_to_project",
    description: "Adds an existing session to a project (or updates its entry) and names the pane. For plain shells or agents you started yourself. A session belongs to at most one project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: projectIdProperty,
        sessionId: { type: "string" },
        label: { type: "string", description: "Short task name, e.g. 'api-auth'." },
        kind: { type: "string", enum: ["agent", "shell"], description: "Default 'shell'." },
        role: { type: "string", description: "One line; listed in the team file." },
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
    description: "Deletes a project and moves its folder (tokens, tasks, events) to $ITERM_MCP_HOME/archive/, so its tokens stop working. Panes stay open unless closeSessions is true; set that only after the user confirmed closing them.",
    inputSchema: {
      type: "object",
      properties: { projectId: projectIdProperty, closeSessions: { type: "boolean", description: "Also close every open pane. Default false." } },
      required: ["projectId"]
    }
  },
  {
    name: "relaunch_agent",
    description: "Restarts the agent in a pane, keeping its label, role, brief, working directory and project entry: quits it (Ctrl-C until exited) and starts it again from the same brief, optionally on another model or with other flags. For a worker whose model is unavailable, whose brief never went in, or that should start over; it does not keep the old conversation. Returns what launch_agents returns per agent.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The agent's pane." },
        projectId: { type: "string", description: "Default: the project the pane is in." },
        model: { type: "string", description: "As a launch_agents entry." },
        extraArgs: { type: "string", description: "As a launch_agents entry." },
        command: { type: "string", description: "As a launch_agents entry." },
        workingDirectory: { type: "string", description: "Only for a pane not in a project, or to change it." },
        promptFile: { type: "string", description: "Only for a pane not in a project, or for a different brief." },
        label: { type: "string", description: "Only to change it." },
        role: { type: "string", description: "Only to change it." },
        skills: { type: "array", items: { type: "object" }, description: "Only to change them; as a launch_agents entry." }
      },
      required: ["sessionId"]
    }
  },
  {
    name: "set_agent_model",
    description: "Switches a running worker to another model in place, keeping its conversation (opencode's API; /model for Claude Code). For opencode the model is checked against those allowed in the worker's directory, as at launch: another allowed provider of the same model is used instead; otherwise it fails with alternatives. when \"after-task\" switches once the worker's open task is completed, failed, canceled, rejected or waiting for input (lasts until this server restarts); \"cancel\" drops the pane's pending switch (get_project lists them as scheduledModelSwitches). A newer \"after-task\" for the pane replaces the pending one.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "The worker's pane." },
        model: { type: "string", description: "e.g. 'claude-sonnet-5-5'; for opencode 'provider/model'. Not needed for \"cancel\"." },
        when: { type: "string", enum: ["now", "after-task", "cancel"], description: "Default \"now\"." }
      },
      required: ["sessionId"]
    }
  },
  ...taskToolSchemas(),
  ...remoteToolSchemas(),
  ...tokenToolSchemas()
];
