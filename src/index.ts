#!/usr/bin/env node

import { Server, type CallToolRequest, type CallToolResult, type ListToolsResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { EventHub, registerEvents } from "./Events.js";
import CommandExecutor from "./CommandExecutor.js";
import TtyOutputReader from "./TtyOutputReader.js";
import { writeToTerminalReply } from "./WriteResult.js";
import SendControlCharacter from "./SendControlCharacter.js";
import SessionManager, { MAX_ROWS, MAX_COLUMNS } from "./SessionManager.js";
import { MAX_WORKERS_PER_WINDOW, WorkerLayout } from "./Layout.js";
import { callerAgentSessionId, callerSource, normalizeSessionId, ownSessionId, paneFromItermSessionId, withCaller } from "./ItermScript.js";
import { checkClaimedPane, checkOpencodeTab, opencodeSessionIdOf, resolveOpencodeCaller } from "./OpencodeCaller.js";
import ProjectStore, { Project } from "./ProjectStore.js";
import AgentLauncher from "./AgentLauncher.js";
import { parseSkills } from "./AgentCard.js";
import ModelSwitcher from "./ModelSwitcher.js";
import { markMessage, senderMarkFor } from "./Sender.js";
import SessionIO, { WaitResult, looksScrolled } from "./SessionIO.js";
import { compactOutput } from "./PaneState.js";
import { traceToolCall } from "./Trace.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import TaskTools, { MAX_WAIT_SECONDS, UPDATE_STATES, isTaskTool, listedTaskTools } from "./TaskTools.js";
import { a2aHttpEnabled } from "./a2a/contracts.js";
import { dropMemberToken, ensureMemberToken } from "./a2a/members.js";
import { addRemoteAgent } from "./a2a/remote.js";
import { isTokenTool, runTokenTool } from "./a2a/tokens.js";

const projectIdProperty = {
  type: "string",
  description: "Project id (from create_project or list_projects)."
};

const optionalString = (value: unknown): string | undefined =>
  value === undefined || value === null || String(value).trim() === "" ? undefined : String(value);

/** Adds live status (and optionally recent output) to each session in a project. */
async function describeProject(project: Project, outputLines = 0) {
  const live = await new SessionManager().listSessions();
  const byId = new Map(live.map(s => [s.sessionId, s]));
  const sessions = await Promise.all(project.sessions.map(async s => {
    const info = byId.get(s.sessionId);
    let recentOutput: string | undefined;
    if (info && outputLines > 0) {
      try {
        recentOutput = await TtyOutputReader.call(outputLines, s.sessionId);
      } catch (error) {
        recentOutput = `(could not read output: ${(error as Error).message})`;
      }
    }
    return {
      ...s,
      alive: Boolean(info),
      windowId: info?.windowId,
      tabIndex: info?.tabIndex,
      paneName: info?.name,
      ...(recentOutput !== undefined ? { recentOutput } : {}),
      ...(recentOutput !== undefined && looksScrolled(recentOutput) ? { looksScrolled: true } : {}),
    };
  }));
  return { ...project, sessions };
}

/** Per pane, the STATUS line from a worker's previous task (retask_agent), which no longer counts. */
function retiredStatusMap(store = new ProjectStore()): Map<string, string> {
  const map = new Map<string, string>();
  for (const p of store.list()) for (const s of p.sessions) if (s.retiredStatus) map.set(s.sessionId, s.retiredStatus);
  return map;
}

/**
 * Flags opencode panes that show another session (tab) than the one their
 * agent was launched on, e.g. a stale tab from a failed launch: their screen
 * state is of the wrong session. Uses opencode's own view of the launched
 * session where it can.
 */
async function markOtherTabs(results: WaitResult[]): Promise<void> {
  const store = new ProjectStore();
  const launchedOn = new Map<string, string>();
  for (const a of store.agents()) launchedOn.set(a.sessionId, a.agentSessionId);
  for (const p of store.list()) for (const s of p.sessions) if (s.agentSessionId) launchedOn.set(s.sessionId, s.agentSessionId);
  const candidates = results.filter(r => r.ui === "opencode" && launchedOn.has(r.sessionId) && !r.error);
  if (candidates.length === 0) return;
  const names = new Map((await new SessionManager().listSessions().catch(() => [])).map(s => [s.sessionId, s.name]));
  await Promise.all(candidates.map(async r => {
    const name = names.get(r.sessionId);
    if (!name) return;
    const tab = await checkOpencodeTab(name, launchedOn.get(r.sessionId)!).catch(() => undefined);
    if (!tab) return;
    r.otherTab = tab;
    if (tab.running) r.state = "working";
    r.reason = `This pane shows another opencode session ("${tab.showing}"), not the one its agent was launched on ("${tab.launched}")${tab.running ? ", which is still working" : ""}, so the state and output here are of the wrong session. Ask the user to switch that pane back to the "${tab.launched}" tab.`;
  }));
}

/**
 * A wait result as text: one summary line, then one compact JSON line per
 * pane (no indentation, empty output left out), panes with news first.
 */
function formatWaitResults(results: WaitResult[], tool: string, labels?: Map<string, string>): string {
  const news = (r: WaitResult) => Boolean(r.needsApproval || r.error || (r.settled && !r.unchanged));
  const ordered = [...results].sort((a, b) => Number(news(b)) - Number(news(a)));
  // Only what the next step needs: who, state, status, flags that aren't the
  // usual case, and the new output without the agent UI's chrome.
  const lines = ordered.map(r => {
    const label = labels?.get(r.sessionId);
    const output = r.output && !r.unchanged ? compactOutput(r.output, r.status?.line) : "";
    return JSON.stringify({
      ...(label && label !== r.sessionId ? { label } : {}),
      sessionId: r.sessionId,
      ...(r.state ? { state: r.state } : {}),
      ...(r.status ? { status: r.status.line } : {}),
      ...(r.reason && (!r.unchanged || r.otherTab) ? { reason: r.reason } : {}),
      ...(r.confidence ? { confidence: r.confidence } : {}),
      ...(r.settled ? {} : { settled: false }),
      ...(r.unchanged ? { unchanged: true } : {}),
      ...(r.interrupted ? { interrupted: true } : {}),
      ...(r.needsApproval ? { needsApproval: true, approvalPrompt: r.approvalPrompt } : {}),
      ...(r.approvalPendingMs ? { approvalPendingMinutes: Math.round(r.approvalPendingMs / 6_000) / 10 } : {}),
      ...(r.approvalAnswered ? { approvalAnswered: true } : {}),
      ...(r.looksScrolled ? { looksScrolled: true } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(output ? { output } : {}),
    });
  });

  const count = (f: (r: WaitResult) => unknown) => results.filter(f).length;
  const parts = [`${count(r => r.settled)} of ${results.length} settled`];
  const withNews = count(r => r.settled && !r.unchanged);
  if (withNews) parts.push(`${withNews} with news`);
  if (count(r => r.unchanged)) parts.push(`${count(r => r.unchanged)} unchanged since you last looked`);
  if (count(r => r.interrupted)) parts.push(`${count(r => r.interrupted)} still being watched when another had news`);
  let summary = `${parts.join(", ")}.`;

  const approvals = results.filter(r => r.needsApproval).map(r => labels?.get(r.sessionId) ?? r.sessionId);
  if (approvals.length) {
    const stale = results.filter(r => r.approvalPendingMs).map(r => labels?.get(r.sessionId) ?? r.sessionId);
    summary += stale.length
      ? ` Still waiting on a permission or trust prompt after ${Math.round(Math.max(...results.map(r => r.approvalPendingMs ?? 0)) / 60_000)} minutes: ${stale.join(", ")}. Remind the user which pane and what it asks; don't answer it yourself.`
      : ` Waiting on a permission or trust prompt: ${approvals.join(", ")}. Tell the user which pane and what it asks (don't answer it yourself), then call ${tool} again with waitThroughApprovals: true to keep watching while they answer.`;
  }
  const stuck = results.filter(r => r.state === "model-unavailable" || r.state === "unsent").map(r => `${labels?.get(r.sessionId) ?? r.sessionId} (${r.state})`);
  if (stuck.length) {
    summary += ` Not able to work until you act: ${stuck.join(", ")}; see each one's reason.`;
  }
  const scrolled = results.filter(r => r.looksScrolled).map(r => r.sessionId);
  if (scrolled.length) {
    summary += ` ${scrolled.join(", ")} look scrolled up (a "Jump to bottom" hint is showing), so their output may be old: send_keys ["End"] and read again.`;
  }
  return `${summary}\n${lines.join("\n")}`;
}

const skillsProperty = {
  type: "array",
  description: "What this agent can do, for its A2A Agent Card and the team file's roster. Without skills the card has one skill made from the label and role.",
  items: {
    type: "object",
    properties: {
      id: { type: "string", description: "Skill id. Defaults to a slug of the name." },
      name: { type: "string", description: "Short skill name, shown in the roster." },
      description: { type: "string", description: "What the skill does." },
      tags: { type: "array", items: { type: "string" }, description: "Keywords. Defaults to [projectId, \"worker\"]." },
      examples: { type: "array", items: { type: "string" }, description: "Example requests." }
    },
    required: ["name", "description"]
  }
};

const launchAgentProperties = {
            sessionId: { type: "string", description: "The iTerm session to start the agent in (from create_session). It should be at a shell prompt." },
            workingDirectory: { type: "string", description: "Directory to start in, usually the repo root. Absolute or ~/ path." },
            prompt: { type: "string", description: "Starting context / brief for the agent. Omit to start an empty session. May contain {{label}}, {{role}}, {{teamFile}}, {{sessionId}}, {{projectId}}, {{projectName}} and {{workingDirectory}}, filled in for each agent." },
            promptFile: { type: "string", description: "Instead of prompt: an existing file to use as the brief. Use it to give several agents the same brief. If it contains {{label}} or the other placeholders, each agent gets its own filled-in copy (so a shared brief can tell each agent who it is); otherwise the file is used as is." },
            label: { type: "string", description: "Short task name, e.g. 'api-auth'. Also used for the brief file name." },
            role: { type: "string", description: "One line on what this agent is responsible for. Listed in the project's team file so other members know who owns what." },
            skills: skillsProperty,
            projectId: { type: "string", description: "Project to register this agent in." },
            extraArgs: { type: "string", description: "Extra CLI flags for the agent, e.g. '--permission-mode plan'." },
            model: { type: "string", description: "Model for the agent. Leave it out for the default: $ITERM_MCP_WORKER_MODEL if set, else Claude Sonnet 5.5 (claude-sonnet-5-5). Takes a model name such as 'claude-opus-5-5' or, for opencode, 'provider/model'. For opencode it is checked against the models allowed in workingDirectory first: a bare name is taken as anthropic's, and if that provider isn't allowed but the same model is available through another (e.g. openrouter), that one is used. 'default' leaves it to the agent CLI." },
            command: { type: "string", description: "Agent command. Leave it out to start the same agent CLI you are running in (claude or opencode). Defaults to $ITERM_MCP_AGENT_COMMAND if set." }
};

const workerPaneProperties = {
            workers: {
              type: "integer",
              minimum: 1,
              maximum: MAX_WORKERS_PER_WINDOW,
              description: "Open exactly this many panes for agent workers, grouped together and sized to stay readable, while your pane keeps the larger part. Use this for workers instead of rows/columns. Returns only the worker panes."
            },
            addTo: {
              type: "string",
              description: "With workers: add them to an existing group of worker panes by splitting this worker pane (e.g. the last one you opened), instead of splitting your own pane again."
            },
            layout: {
              type: "string",
              enum: ["auto", "side", "bottom", "window"],
              description: "With workers: \"auto\" (default) picks from your pane's size: beside your pane (side), below it (bottom), or a new window when they wouldn't be readable in this one. Set it only if the user asked for a placement."
            },
};

const createSessionProperties = {
            location: {
              type: "string",
              enum: ["current", "window", "tab"],
              description: "\"current\" (default): split an existing pane in place, keeping it top-left. \"window\": a new window. \"tab\": a new tab in the current window."
            },
            sessionId: {
              type: "string",
              description: "With location \"current\": the pane to split. Defaults to the pane this server runs in (the one Claude Code was started from), then to the focused pane."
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
};


const toCreateOptions = (a: any) => ({
  location: a?.location === undefined ? undefined : (String(a.location) as "current" | "window" | "tab"),
  rows: a?.rows === undefined ? undefined : Number(a.rows),
  columns: a?.columns === undefined ? undefined : Number(a.columns),
  profile: a?.profile === undefined ? undefined : String(a.profile),
  sessionId: normalizeSessionId(a?.sessionId),
});

const toLaunchOptions = (a: any) => ({
  sessionId: normalizeSessionId(a?.sessionId) ?? "",
  workingDirectory: String(a?.workingDirectory ?? ""),
  prompt: optionalString(a?.prompt),
  promptFile: optionalString(a?.promptFile),
  label: optionalString(a?.label),
  role: optionalString(a?.role),
  skills: parseSkills(a?.skills),
  projectId: optionalString(a?.projectId),
  extraArgs: optionalString(a?.extraArgs),
  model: optionalString(a?.model),
  command: optionalString(a?.command),
});

const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });

const sessionIdProperty = {
  type: "string",
  description: "Optional iTerm session id (from create_session or list_sessions). Defaults to the active session of the frontmost window."
};

const taskProjectIdProperty = {
  type: "string",
  description: "Project id. Leave it out: it is the project you are a member of (an error if none or several)."
};

/** Remote A2A agents as assignees (docs/a2a-phase2.md, section 4), only listed when a2aHttpEnabled(). */
const remoteToolSchemas = (): ListToolsResult["tools"] => a2aHttpEnabled() ? [
  {
    name: "add_remote_agent",
    description: "Orchestrator only. Adds a remote A2A agent (one that runs outside iTerm and speaks the A2A JSON-RPC protocol) to a project, so it can be given tasks with task_send like a pane worker. Fetches its Agent Card from cardUrl and checks that it offers a JSON-RPC interface (protocol 1.x), stores the card, and puts the credential, if any, in the macOS Keychain; the credential is never shown again. Its tasks appear as R-<n> and are followed for you: task_wait, task_get and task_list work as for panes. Re-run it with the same label to update the card or the credential.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: projectIdProperty,
        label: { type: "string", description: "Short member name, e.g. 'researcher'. Used as the task_send recipient." },
        cardUrl: { type: "string", description: "The agent's Agent Card URL, usually https://host/.well-known/agent-card.json." },
        role: { type: "string", description: "One line on what this agent is for. Listed in the team file." },
        credential: { type: "string", description: "Bearer token or API key the agent needs, as its card says. Stored in the Keychain." }
      },
      required: ["projectId", "label", "cardUrl"]
    }
  }
] : [];

/** The token tools for remote A2A callers (docs/a2a-phase2.md), only listed when a2aHttpEnabled(). */
const tokenToolSchemas = (): ListToolsResult["tools"] => [
  {
    name: "a2a_issue_token",
    description: "Orchestrator only. Lets a remote A2A agent (built on an A2A SDK, running outside iTerm) send tasks to this project's members over HTTP. Adds the remote member `label` to the project if it is not there, and returns a bearer token, once; only its hash is kept. Issuing again for the same label replaces the token. The token decides who the sender is: tasks from it come from `label`. Returns the token and URL templates for the members' Agent Cards.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: projectIdProperty,
        label: { type: "string", description: "The remote member's name, e.g. 'adk-reviewer'. Letters, digits, '.', '_', '-'. Not 'orchestrator'." },
        role: { type: "string", description: "One line on what this remote agent does. Listed in the team file." }
      },
      required: ["projectId", "label"]
    }
  },
  {
    name: "a2a_revoke_token",
    description: "Orchestrator only. Revokes the bearer token of a remote A2A member: its next request gets 401. The member stays on the roster and keeps its tasks.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: projectIdProperty,
        label: { type: "string", description: "The remote member's name." }
      },
      required: ["projectId", "label"]
    }
  }
];

/** The task_* tools (docs/a2a-design.md), only listed when ITERM_MCP_A2A=1. */
const taskToolSchemas = (): ListToolsResult["tools"] => [
  {
    name: "task_send",
    description: "Gives work to one or more project members as a task (state submitted) and types a short nudge into each agent's pane so it wakes up. The orchestrator is never nudged; it sees changes through task_wait. Use it instead of send_to_sessions for assignments, questions and requests between members. Returns [{ taskId?, to, nudged, error?, warning? }], one per recipient. A recipient that failed has an error and no taskId; warning says a nudge may be sitting unsent.",
    inputSchema: {
      type: "object",
      properties: {
        to: { description: "Member label, or a list of labels (may include \"orchestrator\"). Must be agent members of the project (or remote A2A agents), not yourself.", anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
        message: { type: "string", description: "The brief or question. Say what done looks like." },
        contextId: { type: "string", description: "Optional: group this task with earlier ones (use the contextId of a related task)." },
        projectId: taskProjectIdProperty
      },
      required: ["to", "message"]
    }
  },
  {
    name: "task_get",
    description: "Reads a task: state, message history and artifacts. Only the sender, the assignee and the orchestrator may read it.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id, e.g. T-7." },
        historyLength: { type: "integer", minimum: 0, description: "Only the last N messages (0 for none). Default: all." },
        projectId: taskProjectIdProperty
      },
      required: ["taskId"]
    }
  },
  {
    name: "task_list",
    description: "A2A ListTasks: lists tasks, newest update first, one page at a time. The orchestrator sees every task in the project; other members see the tasks they sent or were assigned. Result: { tasks: [{ id, contextId, from, to, state, stalled?, createdAt, updatedAt, history, artifacts? }], nextPageToken, pageSize, totalSize }. nextPageToken is \"\" on the last page; pass it as pageToken to get the next one. Artifacts are left out unless includeArtifacts is true.",
    inputSchema: {
      type: "object",
      properties: {
        contextId: { type: "string", description: "Only tasks in this context." },
        state: { type: "string", enum: ["submitted", "working", "input-required", "auth-required", "completed", "failed", "canceled", "rejected"], description: "Only tasks in this state." },
        from: { type: "string", description: "Only tasks sent by this member label." },
        to: { type: "string", description: "Only tasks assigned to this member label." },
        statusTimestampAfter: { type: "string", description: "Only tasks whose state changed at or after this ISO 8601 time, e.g. 2026-12-05T10:00:00Z." },
        pageSize: { type: "integer", minimum: 1, maximum: 100, description: "Tasks per page. Default 50." },
        pageToken: { type: "string", description: "The nextPageToken from the previous page." },
        historyLength: { type: "integer", minimum: 0, description: "Only the last N messages of each task (0 for none). Default: all." },
        includeArtifacts: { type: "boolean", description: "Include each task's artifacts. Default false." },
        projectId: taskProjectIdProperty
      }
    }
  },
  {
    name: "task_update",
    description: "Assignee only. Updates your task: set its state, add a message, attach artifacts. Set \"working\" when you start. input-required, auth-required, completed, failed and rejected need a message (the question, the one-sentence result, the reason); then end your turn. The sender is nudged if it is a worker. A finished task can't be updated.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id, e.g. T-7." },
        state: { type: "string", enum: [...UPDATE_STATES], description: "The new state." },
        message: { type: "string", description: "The question, the result or the reason, or a progress note." },
        artifacts: {
          type: "array",
          description: "Results to attach, e.g. a branch, a test summary, file paths.",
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
    description: "Sender or orchestrator. Adds a message to a task (an answer to a question, or new instructions). If the task was input-required or auth-required it goes back to working. Types a nudge into the assignee's pane. Fails on a finished task: send a new one.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id, e.g. T-7." },
        message: { type: "string", description: "The answer or instruction." },
        projectId: taskProjectIdProperty
      },
      required: ["taskId", "message"]
    }
  },
  {
    name: "task_cancel",
    description: "Sender or orchestrator. Cancels an open task and tells the assignee to stop.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Task id, e.g. T-7." },
        reason: { type: "string", description: "Why. Shown to the assignee." },
        projectId: taskProjectIdProperty
      },
      required: ["taskId"]
    }
  },
  {
    name: "task_wait",
    description: `Waits (up to ${MAX_WAIT_SECONDS} s) for news on tasks, polling the project's event log about once a second. Returns when a watched task changes, or (returnWhen "all") when every watched task is finished or needs input, or on timeout. Also returns early with \`attention\` when an assignee of a watched task needs someone (approval prompt, stalled, ...), since a stuck worker can't update its task. Watches by default every open task you sent or were assigned (orchestrator: every task in the project). Result: { changed: [{ id, from, to, state, stalled?, lastMessage, artifacts }], attention?, pending?, timedOut?, truncated?, message?, cursor }. truncated means some events were no longer in the log; message says there were no open tasks to wait for. Pass the cursor to the next call so nothing is missed. Use task_get for a task's full history.`,
    inputSchema: {
      type: "object",
      properties: {
        taskIds: { type: "array", items: { type: "string" }, description: "Only these tasks. Default: all your open tasks." },
        returnWhen: { type: "string", enum: ["any", "all"], description: "\"any\" (default): the first change. \"all\": when every watched task is finished or needs input." },
        timeoutSeconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, description: "Default 50, max 60." },
        cursor: { type: "string", description: "The cursor from the previous task_wait." },
        projectId: taskProjectIdProperty
      }
    }
  }
];

const listTools = async (): Promise<ListToolsResult> => {
  return {
    tools: [
      {
        name: "write_to_terminal",
        description: "Writes text to the active iTerm terminal - often used to run a command in the terminal. It waits until the pane goes quiet, so for a pane running a Claude agent it waits for the whole reply. If the command is still running after about two minutes it stops waiting and says so; the command may still be running then, so read the pane. To message several panes at once, use send_to_sessions and then wait_for_sessions.",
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
        description: "Reads the last N+1 lines of the terminal (the extra line is deliberate, so the final line isn't cut off), with blank runs collapsed.",
        inputSchema: {
          type: "object",
          properties: {
            linesOfOutput: {
              type: "integer",
              description: "Number of lines to read; N+1 are returned."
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
        description: `Opens panes. For agent workers, pass workers: N: the panes are grouped beside or below your pane (or in a new window) and sized to stay readable. Otherwise it divides an iTerm pane into a grid of split panes, at most ${MAX_ROWS} rows x ${MAX_COLUMNS} columns. By default (location "current") it splits the pane you are running in, in place: that original pane stays top-left (isOriginal: true) and the rest are new. When the original pane is your own, never launch an agent or type commands into it. Use location "window" or "tab" for a fresh window or tab instead. Returns the session id of every pane; pass a session id to the other tools to target that pane.`,
        inputSchema: {
          type: "object",
          properties: {
            ...workerPaneProperties,
            ...createSessionProperties
          }
        }
      },
      {
        name: "list_sessions",
        description: "Lists every iTerm session (pane) across all windows and tabs with its id, name, tty and whether it is the active session. Panes registered in a project also show projectId and label, and the pane this server runs in is marked isSelf. Pass projectId to list only that project's panes, which avoids picking up panes left over from earlier runs.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string", description: "Only list panes registered in this project." }
          }
        }
      },
      {
        name: "close_session",
        description: "Closes a single iTerm session (pane) by id. This ends whatever is running in it, including a Claude agent. Only call it after the user has confirmed closing this specific session.",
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
      },
      {
        name: "send_to_sessions",
        description: "Types a message into several iTerm sessions at once and presses Return in each. Messages to agents registered in a project start with a sender marker the server adds, e.g. \"[from orchestrator]\" (worked out from which pane you are, not chosen by you); text typed by the user has no marker. It presses Return (as a separate keystroke, so Claude prompts submit reliably), without waiting for any of them to respond. A moment later (about 0.6 s) it flags any pane where the message may still be sitting unsent. Use it to ask or tell several Claude agent panes something in parallel, then call wait_for_sessions to collect their replies. Newlines are turned into spaces by default, because a newline would submit a Claude prompt early.",
        inputSchema: {
          type: "object",
          properties: {
            messages: {
              type: "array",
              minItems: 1,
              description: "One entry per pane. Different panes can get different text.",
              items: {
                type: "object",
                properties: {
                  sessionId: { type: "string", description: "The iTerm session id." },
                  text: { type: "string", description: "The text to type and submit." }
                },
                required: ["sessionId", "text"]
              }
            },
            collapseNewlines: { type: "boolean", description: "Turn newlines into spaces (default true). Set false only for shell panes that should receive several lines." }
          },
          required: ["messages"]
        }
      },
      {
        name: "send_keys",
        description: "Presses keys in one pane, in order, without adding Return: Enter, Escape, Tab, ShiftTab, Backspace, Space, Up, Down, Left, Right, Home, End, PageUp, PageDown, or a single printable character. Use it to submit text left sitting in a prompt (Enter), to jump to the bottom of a scrolled view (End, or Escape), or to move through a menu. Pressing Enter on a permission or trust prompt answers it; never do that for the user.",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string", description: "The iTerm session id." },
            keys: { type: "array", minItems: 1, items: { type: "string" }, description: "Keys to press, e.g. [\"End\"] or [\"Down\", \"Enter\"]." }
          },
          required: ["sessionId", "keys"]
        }
      },
      {
        name: "wait_for_sessions",
        description: "Watches several iTerm sessions at the same time. Claude Code and opencode panes settle as soon as the agent stops working; other panes once they stop changing for settleSeconds. Each result has the pane's state for agent panes (working, starting, idle, done, blocked, needs-input, approval, unsent, model-unavailable; the last three, and starting, come with a reason), its last STATUS line, and only the output added since you last got this pane back (outputIsNew; unchanged: true if nothing was added). returnWhen \"all\" (default) waits for every pane, e.g. to collect replies after send_to_sessions; returnWhen \"any\" returns as soon as one pane has news, with the others marked interrupted, which suits watching workers. It recognises permission and trust prompts and by default returns as soon as any pane is waiting on one (needsApproval, with the prompt text). Tell the user which pane and what it asks, never answer it yourself, then call again with waitThroughApprovals: true to keep watching until they've answered it.",
        inputSchema: {
          type: "object",
          properties: {
            sessionIds: { type: "array", minItems: 1, items: { type: "string" }, description: "The sessions to watch." },
            timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Stop waiting after this long (default 120). Panes still changing are returned with settled: false." },
            settleSeconds: { type: "integer", minimum: 1, maximum: 60, description: "How long a pane must stay unchanged to count as done (default 3)." },
            outputLines: { type: "integer", minimum: 1, maximum: 200, description: "Lines of output to return per pane (default 40)." },
            returnOnApproval: { type: "boolean", description: "Stop watching all panes as soon as any pane waits on a permission or trust prompt (default true)." },
            waitThroughApprovals: { type: "boolean", description: "Keep watching panes that show a permission or trust prompt until the user answers it and the pane settles again (default false). Use after telling the user about the prompt." },
            maxApprovalWaitSeconds: { type: "integer", minimum: 10, maximum: 3600, description: "With waitThroughApprovals: return anyway once a prompt has gone unanswered this long, so you can remind the user (default 180)." },
            returnWhen: { type: "string", enum: ["all", "any"], description: "\"all\" (default): return when every pane has settled. \"any\": return as soon as one pane settles with something new or needs approval." },
            newOnly: { type: "boolean", description: "Return only output added since you last got each pane back (default true). Set false for the last outputLines lines regardless." },
            returnOn: { type: "string", enum: ["settled", "status"], description: "With returnWhen \"any\": \"settled\" (default) returns when a pane pauses with anything new; \"status\" only when an agent wrote a STATUS line, needs approval, can't work, or has stopped for 60 seconds." }
          },
          required: ["sessionIds"]
        }
      },
      {
        name: "watch_project",
        description: "Watches every live agent in one or more projects (plus any extra panes) and returns as soon as one of them needs you: it wrote a STATUS line, is waiting on a permission or trust prompt, can't work (model-unavailable, unsent), or has stopped working for stoppedSeconds without a STATUS line. Short pauses between an agent's steps don't end the wait. Agents still working come back with state working and a few lines. Keep each call short (the default 60 seconds): while it waits you can't answer the user. To keep watching a team, don't loop: in opencode, create event automations on this server's worker.attention and worker.done events (see tools.opencode.list_mcp_events) and end your turn.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string", description: "The project to watch." },
            projectIds: { type: "array", items: { type: "string" }, description: "Several projects to watch at once, instead of projectId." },
            sessionIds: { type: "array", items: { type: "string" }, description: "Extra panes to watch as well, e.g. agents outside any project." },
            timeoutSeconds: { type: "integer", minimum: 1, maximum: 600, description: "Stop waiting after this long (default 60). Keep it short; use event automations for longer watching." },
            outputLines: { type: "integer", minimum: 1, maximum: 200, description: "At most this many new lines per agent with news (default 30)." },
            returnOn: { type: "string", enum: ["status", "settled"], description: "\"status\" (default): return only for the cases above. \"settled\": return as soon as any agent pauses with something new." },
            stoppedSeconds: { type: "integer", minimum: 5, maximum: 3600, description: "With returnOn \"status\": an agent stopped this long without a STATUS line counts as news (default 60)." },
            waitThroughApprovals: { type: "boolean", description: "Keep watching agents that show a permission or trust prompt until it is answered (default false). Use after telling the user about the prompt." },
            maxApprovalWaitSeconds: { type: "integer", minimum: 10, maximum: 3600, description: "With waitThroughApprovals: return anyway once a prompt has gone unanswered this long (default 180)." }
          }
        }
      },
      {
        name: "create_sessions",
        description: "Runs several create_session layouts in one call, e.g. split your own pane and also open a second window. Layouts run in order (each can change which window is current). Returns each layout's panes, or its error.",
        inputSchema: {
          type: "object",
          properties: {
            layouts: {
              type: "array",
              minItems: 1,
              items: { type: "object", properties: createSessionProperties },
              description: "Each entry takes the same fields as create_session."
            }
          },
          required: ["layouts"]
        }
      },
      {
        name: "launch_agents",
        description: "Starts several agents (the same CLI you are running in: Claude Code or opencode) at once, one per pane, all concurrently. Each entry takes the same fields as launch_agent. Each succeeds or fails on its own; a sessionId used twice, or a label used twice in one project, is rejected. Use this instead of calling launch_agent once per worker.",
        inputSchema: {
          type: "object",
          properties: {
            agents: {
              type: "array",
              minItems: 1,
              items: { type: "object", properties: launchAgentProperties, required: ["sessionId", "workingDirectory"] },
              description: "One entry per agent."
            }
          },
          required: ["agents"]
        }
      },
      {
        name: "close_sessions",
        description: "Closes several iTerm sessions (panes) at once. This ends whatever is running in them, including Claude agents. Only call it after the user has confirmed closing these specific sessions.",
        inputSchema: {
          type: "object",
          properties: {
            sessionIds: { type: "array", minItems: 1, items: { type: "string" }, description: "The sessions to close." }
          },
          required: ["sessionIds"]
        }
      },
      {
        name: "create_project",
        description: "Creates a project: a named group of iTerm sessions (agents and shells) working toward one goal, possibly across several repos. Projects are saved on disk and survive restarts. The pane you call it from is recorded as the project's orchestrator. Each project has a shared team file (TEAM.md) with the general context and the team roster, kept up to date automatically; pass its path to agents with {{teamFile}} in their brief.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Human-readable project name. The id is derived from it." },
            description: { type: "string", description: "What the project is for." },
            designDoc: { type: "string", description: "Absolute path to the design doc / plan the project's tasks come from." },
            context: { type: "string", description: "General context for the whole team (markdown): goal, key decisions, conventions, shared contracts. Written to the project's team file; can be replaced later with set_project_context." },
            orchestratorSessionId: { type: "string", description: "Your own pane: the value of $ITERM_SESSION_ID in your shell (run `echo $ITERM_SESSION_ID`). Pass it whenever you can. Some agents (opencode) share one server between sessions, and this is how the server knows for certain which pane is yours." }
          },
          required: ["name"]
        }
      },
      {
        name: "set_project_context",
        description: "Replaces the general context in a project's shared team file (TEAM.md): the goal, key decisions, conventions and shared contracts every member should know. The team roster and message rules in that file are kept up to date automatically. Tell running agents to re-read the file after a significant change.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: projectIdProperty,
            context: { type: "string", description: "The context, as markdown. An empty string clears it." }
          },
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
        description: "Shows a project and each of its sessions: label, kind, working directory, brief file, whether the pane is still open, and optionally the last lines of output from each open pane.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: projectIdProperty,
            outputLines: { type: "integer", minimum: 0, maximum: 200, description: "If > 0, include this many recent lines of output from each open pane (default 0)." }
          },
          required: ["projectId"]
        }
      },
      {
        name: "add_session_to_project",
        description: "Adds an existing iTerm session to a project (or updates its entry) and names the pane. Use for plain shells, or for agents you started yourself. A session belongs to at most one project.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: projectIdProperty,
            sessionId: { type: "string", description: "The iTerm session id." },
            label: { type: "string", description: "Short task name for the pane, e.g. 'api-auth' or 'logs'." },
            kind: { type: "string", enum: ["agent", "shell"], description: "Default 'shell'." },
            role: { type: "string", description: "One line on what this session is for. Listed in the team file." },
            workingDirectory: { type: "string", description: "Repo or directory the session works in (recorded only; does not cd)." },
            notes: { type: "string", description: "Free-form notes, e.g. the action item this session owns." }
          },
          required: ["projectId", "sessionId", "label"]
        }
      },
      {
        name: "remove_session_from_project",
        description: "Removes a session from a project without closing the pane.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: projectIdProperty,
            sessionId: { type: "string", description: "The iTerm session id." }
          },
          required: ["projectId", "sessionId"]
        }
      },
      {
        name: "delete_project",
        description: "Deletes a project from the registry. Panes stay open unless closeSessions is true. Only set closeSessions after the user has confirmed closing the project's panes.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: projectIdProperty,
            closeSessions: { type: "boolean", description: "Also close every open pane in the project (default false)." }
          },
          required: ["projectId"]
        }
      },
      {
        name: "relaunch_agent",
        description: "Restarts the agent in a pane, keeping its label, role, brief, working directory and project entry: quits the running agent (Ctrl-C until it has exited), then starts it again with the same brief, optionally on another model or with other flags. Use it for a worker whose model is unavailable, whose brief never went in, or that should start over. An opencode session that never got a reply is deleted so it doesn't linger as a tab. The new agent starts from its brief; it does not keep the old conversation. Returns the same result as launch_agent.",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string", description: "The pane the agent runs in." },
            projectId: { type: "string", description: "Its project. Defaults to the project the pane is registered in." },
            model: launchAgentProperties.model,
            extraArgs: launchAgentProperties.extraArgs,
            command: launchAgentProperties.command,
            workingDirectory: { type: "string", description: "Only for a pane not registered in a project (or to change it)." },
            promptFile: { type: "string", description: "Only for a pane not registered in a project, or to start it on a different brief." },
            label: { type: "string", description: "Only to change the label." },
            role: { type: "string", description: "Only to change the role." },
            skills: { ...skillsProperty, description: "Only to change the skills (see launch_agent)." }
          },
          required: ["sessionId"]
        }
      },
      {
        name: "retask_agent",
        description: "Gives a running worker its next task (a new phase, e.g. plan -> implement) without restarting it: writes the new brief to the project's briefs folder, updates the worker's role and phase in the team file, retires its current STATUS line so wait_for_sessions, watch_project and worker events don't take the old result for the new task's, and types a short instruction into the worker (marked as from you) to read the new brief, that it replaces the old task, and to end with a new STATUS line. Update the project context first with set_project_context if the rules change for everyone.",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string", description: "The worker's pane." },
            prompt: { type: "string", description: "The new brief. May use {{label}}, {{role}}, {{teamFile}} and the other launch_agent placeholders." },
            promptFile: { type: "string", description: "Instead of prompt: an existing file to use as the new brief." },
            role: { type: "string", description: "A new one-line role for the team file, if it changes." },
            projectId: { type: "string", description: "Its project. Defaults to the project the pane is registered in." }
          },
          required: ["sessionId"]
        }
      },
      {
        name: "set_agent_model",
        description: "Switches a running worker to another model in place, keeping its conversation: through opencode's API for opencode workers, by typing /model for Claude Code. For opencode the model is first checked against the models allowed in the worker's directory, as at launch: the same model through another allowed provider is used instead, and a model that isn't allowed fails with alternatives. when \"after-status\" waits for the worker's next STATUS line (e.g. \"switch to Sonnet once the plan is done\") and switches then, so you don't have to watch for it; that lasts until this server restarts.",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string", description: "The worker's pane." },
            model: { type: "string", description: "The model, e.g. 'claude-sonnet-5-5' or, for opencode, 'provider/model'." },
            when: { type: "string", enum: ["now", "after-status"], description: "\"now\" (default), or \"after-status\": once the worker next writes a STATUS line." }
          },
          required: ["sessionId", "model"]
        }
      },
      {
        name: "launch_agent",
        description: "Starts a new agent in an existing iTerm session: cds into workingDirectory and runs the same agent CLI you are running in (`claude` or `opencode`) with the given prompt as its starting context (saved to a brief file first, so long multi-line prompts are safe). Names the pane and, if projectId is given, registers it in the project. With opencode it returns once opencode has taken its brief (up to about 45 s); with Claude it returns at once and types the brief when the input box is ready. Use read_terminal_output to watch it, and write_to_terminal to type into it.",
        inputSchema: {
          type: "object",
          properties: {
            ...launchAgentProperties
          },
          required: ["sessionId", "workingDirectory"]
        }
      },
      ...taskToolSchemas().filter(t => listedTaskTools().includes(t.name as never)),
      ...remoteToolSchemas(),
      ...(a2aHttpEnabled() ? tokenToolSchemas() : [])
    ]
  };
};

async function handleToolCall(request: CallToolRequest): Promise<CallToolResult> {
  if (isTaskTool(request.params.name)) {
    if (!listedTaskTools().includes(request.params.name)) throw new Error("Unknown tool");
    return text(JSON.stringify(await new TaskTools().call(request.params.name, request.params.arguments ?? {})));
  }
  if (request.params.name === "add_remote_agent") {
    if (!remoteToolSchemas().length) throw new Error("Unknown tool");
    const args = request.params.arguments ?? {};
    const projectId = String(args.projectId ?? "");
    const caller = new TaskTools().caller(projectId);
    if (caller.label !== "orchestrator") throw new Error(`Not allowed: only the orchestrator of project ${projectId} can add remote agents.`);
    const result = await addRemoteAgent({
      projectId,
      label: String(args.label ?? ""),
      cardUrl: String(args.cardUrl ?? ""),
      role: optionalString(args.role),
      credential: optionalString(args.credential)
    });
    return text(JSON.stringify(result));
  }
  if (isTokenTool(request.params.name)) {
    if (!a2aHttpEnabled()) throw new Error("Unknown tool");
    return text(JSON.stringify(await runTokenTool(request.params.name, request.params.arguments ?? {})));
  }
  switch (request.params.name) {
    case "write_to_terminal": {
      let executor = new CommandExecutor();
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      // Text for an agent in a project gets the same sender marker as send_to_sessions.
      const command = markMessage(
        String(request.params.arguments?.command),
        sessionId ? senderMarkFor(sessionId) : null
      );
      const beforeCommandBuffer = await TtyOutputReader.retrieveBuffer(sessionId);
      const afterCommandBuffer = await executor.executeCommand(command, sessionId);

      return {
        content: [{
          type: "text",
          text: writeToTerminalReply(beforeCommandBuffer, afterCommandBuffer)
        }]
      };
    }
    case "read_terminal_output": {
      const linesOfOutput = Number(request.params.arguments?.linesOfOutput) || 25
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      const raw = await TtyOutputReader.call(linesOfOutput, sessionId)
      const output = looksScrolled(raw)
        ? `${raw}\n\n[iterm-mcp: this pane shows a "Jump to bottom" hint, so its view is scrolled up and this output may be old. Try send_keys ["End"] and read again.]`
        : raw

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
      if (args.workers !== undefined) {
        const layout = optionalString(args.layout) as WorkerLayout | "auto" | undefined;
        if (layout && !["auto", "side", "bottom", "window"].includes(layout)) throw new Error('layout must be "auto", "side", "bottom" or "window"');
        const r = await manager.createWorkerPanes({ workers: Number(args.workers), layout, sessionId: normalizeSessionId(args.sessionId), addTo: normalizeSessionId(args.addTo), profile: optionalString(args.profile) });
        const where = r.addedTo
          ? `next to worker pane ${r.addedTo}, in the same group`
          : r.layout === "window"
          ? "in a new window"
          : `${r.layout === "side" ? "to the right of" : "below"} your pane (${r.orchestratorSessionId}), which keeps the larger part; never launch an agent or type into it`;
        return text(`Opened ${r.workers.length} worker pane(s) ${where}. Workers in order (size is columns x rows):${r.readable ? "" : " Warning: the panes are smaller than 80x12 and may be hard to read; consider fewer workers."}\n${JSON.stringify(r.workers.map(w => ({ sessionId: w.sessionId, size: w.size })))}`);
      }
      const result = await manager.createSession(toCreateOptions(args));
      const fallback = result.splitTarget === "focused" ? ` Note: ${result.fallbackReason}` : "";
      const where = result.location === "current"
        ? `Split the original pane (session ${result.sessions[0].sessionId}, kept at row 0, column 0) into a ${result.rows}x${result.columns} grid in window ${result.windowId}. The original pane is still active; if it is your own pane, do not launch agents or type into it.${fallback}`
        : `Created a new ${result.location} (window id ${result.windowId}) with a ${result.rows}x${result.columns} grid. The top-left pane is now active.`;

      return {
        content: [{
          type: "text",
          text: `${where} Pass a sessionId to write_to_terminal / read_terminal_output / send_control_character to target a specific pane.\n${JSON.stringify(result.sessions)}`
        }]
      };
    }
    case "list_sessions": {
      const args = request.params.arguments ?? {};
      const filter = optionalString(args.projectId);
      const store = new ProjectStore();
      if (filter) store.requireProject(filter);
      const owner = new Map<string, { projectId: string; label: string }>();
      for (const p of store.list()) {
        for (const s of p.sessions) owner.set(s.sessionId, { projectId: p.id, label: s.label });
      }
      const self = ownSessionId();
      const manager = new SessionManager();
      const sessions = (await manager.listSessions())
        .map(s => ({ ...s, ...(owner.get(s.sessionId) ?? {}), ...(s.sessionId === self ? { isSelf: true } : {}) }))
        .filter(s => !filter || (s as { projectId?: string }).projectId === filter);
      const warn = manager.lastListErrors.length
        ? `\nSome panes could not be read: ${manager.lastListErrors.join("; ")}`
        : "";
      return text(JSON.stringify(sessions) + warn);
    }
    case "close_session": {
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      if (!sessionId) {
        throw new Error("sessionId is required");
      }
      const manager = new SessionManager();
      await manager.closeSession(sessionId);
      new ProjectStore().forgetAgentPanes([sessionId]);
      dropTokensOfPanes(new ProjectStore(), [sessionId]);
      return {
        content: [{
          type: "text",
          text: `Closed session ${sessionId}`
        }]
      };
    }
    case "send_to_sessions": {
      const args = request.params.arguments ?? {};
      const messages = Array.isArray(args.messages) ? args.messages : [];
      const store = new ProjectStore();
      const marks = new Map<string, string>();
      const results = await new SessionIO().send(
        messages.map((m: any) => {
          const sessionId = String(m?.sessionId ?? "");
          const mark = senderMarkFor(sessionId, store);
          if (mark) marks.set(sessionId, mark.sender);
          return { sessionId, text: markMessage(String(m?.text ?? ""), mark) };
        }),
        { collapseNewlines: args.collapseNewlines !== false }
      );
      const sent = results.filter(r => r.ok).length;
      const unsent = results.filter(r => r.possiblyUnsent).map(r => r.sessionId);
      const warning = unsent.length
        ? ` Warning: in ${unsent.join(", ")} the message still shows at the bottom of the pane, so it may be sitting unsent in the prompt. Read those panes; if the text is in the input box, send_keys ["Enter"] there.`
        : "";
      const markedAs = [...new Set(marks.values())];
      const markNote = markedAs.length ? ` Messages to agents were marked "[from ${markedAs.join(", ")}]" so they know who sent them.` : "";
      return text(`Sent to ${sent} of ${results.length} session(s).${markNote} They are working in parallel; use wait_for_sessions to collect replies.${warning}\n${JSON.stringify(results)}`);
    }
    case "send_keys": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
      await new SessionIO().sendKeys(sessionId, keys);
      return text(`Pressed ${keys.join(", ")} in session ${sessionId}. Read the pane to see the result.`);
    }
    case "wait_for_sessions": {
      const args = request.params.arguments ?? {};
      const clamp = (v: unknown, def: number, min: number, max: number) =>
        Math.max(min, Math.min(max, Number(v) || def));
      const results = await new SessionIO().wait({
        sessionIds: Array.isArray(args.sessionIds) ? args.sessionIds.map(String) : [],
        timeoutMs: clamp(args.timeoutSeconds, 120, 1, 600) * 1000,
        settleMs: clamp(args.settleSeconds, 3, 1, 60) * 1000,
        outputLines: clamp(args.outputLines, 40, 1, 200),
        returnOnApproval: args.returnOnApproval !== false,
        waitThroughApprovals: args.waitThroughApprovals === true,
        maxApprovalWaitMs: clamp(args.maxApprovalWaitSeconds, 180, 10, 3600) * 1000,
        returnWhen: args.returnWhen === "any" ? "any" : "all",
        newOnly: args.newOnly !== false,
        returnOn: args.returnOn === "status" ? "status" : "settled",
        retiredStatus: retiredStatusMap(),
      });
      await markOtherTabs(results);
      return text(formatWaitResults(results, "wait_for_sessions"));
    }
    case "watch_project": {
      const args = request.params.arguments ?? {};
      const clamp = (v: unknown, def: number, min: number, max: number) =>
        Math.max(min, Math.min(max, Number(v) || def));
      const store = new ProjectStore();
      const ids = [
        ...(optionalString(args.projectId) ? [String(args.projectId)] : []),
        ...(Array.isArray(args.projectIds) ? args.projectIds.map(String) : []),
      ];
      const extra = Array.isArray(args.sessionIds) ? args.sessionIds.map((v: unknown) => normalizeSessionId(v)).filter((v: string | undefined): v is string => Boolean(v)) : [];
      if (ids.length === 0 && extra.length === 0) throw new Error("Pass projectId, projectIds or sessionIds");
      const projects = [...new Set(ids)].map(id => store.requireProject(id));
      const live = new Set((await new SessionManager().listSessions()).map(s => s.sessionId));
      const self = ownSessionId();
      const labels = new Map<string, string>();
      for (const p of projects) {
        for (const s of p.sessions) {
          if (s.kind === "agent" && live.has(s.sessionId) && s.sessionId !== self) labels.set(s.sessionId, projects.length > 1 ? `${p.id}/${s.label}` : s.label);
        }
      }
      for (const id of extra) if (!labels.has(id) && id !== self) labels.set(id, id);
      if (labels.size === 0) return text(`No live agent panes to watch in ${projects.map(p => p.id).join(", ") || "the given sessions"}.`);
      const results = await new SessionIO().wait({
        sessionIds: [...labels.keys()],
        timeoutMs: clamp(args.timeoutSeconds, 60, 1, 600) * 1000,
        outputLines: clamp(args.outputLines, 30, 1, 200),
        waitThroughApprovals: args.waitThroughApprovals === true,
        maxApprovalWaitMs: clamp(args.maxApprovalWaitSeconds, 180, 10, 3600) * 1000,
        returnWhen: "any",
        returnOn: args.returnOn === "settled" ? "settled" : "status",
        retiredStatus: retiredStatusMap(store),
        stoppedMs: clamp(args.stoppedSeconds, 60, 5, 3600) * 1000,
      });
      await markOtherTabs(results);
      return text(formatWaitResults(results, "watch_project", labels));
    }
    case "create_sessions": {
      const args = request.params.arguments ?? {};
      const layouts = Array.isArray(args.layouts) ? args.layouts.map(toCreateOptions) : [];
      const results = await new SessionManager().createSessions(layouts);
      const ok = results.filter(r => r.ok).length;
      return text(`Created ${ok} of ${results.length} layout(s). Panes marked isOriginal are pre-existing; if one is your own pane, don't launch agents or type into it.\n${JSON.stringify(results)}`);
    }
    case "launch_agents": {
      const args = request.params.arguments ?? {};
      const agents = Array.isArray(args.agents) ? args.agents.map(toLaunchOptions) : [];
      const results = await new AgentLauncher().launchMany(agents);
      const ok = results.filter(r => r.ok).length;
      const brief = results.map(r => r.ok
        ? { ok: true, label: r.result.label, sessionId: r.result.sessionId, ...(r.result.model ? { model: r.result.model } : {}), ...(r.result.warning ? { warning: r.result.warning } : {}) }
        : r);
      const stuck = results.filter(r => !r.ok && r.launched).length;
      const stuckNote = stuck
        ? ` ${stuck} started but can't work (see state and error): their pane runs the agent and they are registered, so fix them in place with relaunch_agent (e.g. a model from the error) rather than launch_agents.`
        : "";
      return text(`Started ${ok} of ${results.length} agent(s)${agents.some(a => a.projectId) ? ", registered in the project" : ""}.${stuckNote} Use wait_for_sessions on their session ids to check they came up (they may stop at a trust or permission prompt).\n${JSON.stringify(brief)}`);
    }
    case "close_sessions": {
      const args = request.params.arguments ?? {};
      const ids = Array.isArray(args.sessionIds) ? args.sessionIds.map((v: unknown) => normalizeSessionId(v) ?? "") : [];
      const results = await new SessionManager().closeSessions(ids);
      new ProjectStore().forgetAgentPanes(results.filter(r => r.ok).map(r => r.sessionId));
      dropTokensOfPanes(new ProjectStore(), results.filter(r => r.ok).map(r => r.sessionId));
      const ok = results.filter(r => r.ok).length;
      return text(`Closed ${ok} of ${results.length} session(s).\n${JSON.stringify(results)}`);
    }
    case "create_project": {
      const args = request.params.arguments ?? {};
      const orchestrator = await orchestratorFor(optionalString(args.orchestratorSessionId));
      const projects = new ProjectStore();
      const project = projects.create({
        name: String(args.name ?? ""),
        description: optionalString(args.description),
        designDoc: optionalString(args.designDoc),
        context: optionalString(args.context),
        orchestratorSessionId: orchestrator.pane,
        orchestratorAgentSessionId: orchestrator.agentSessionId,
      });
      ensureMemberToken(project.id, "orchestrator", projects.home);
      return text(`Created project "${project.name}" with id ${project.id}. Team file: ${new ProjectStore().teamFilePath(project.id)}.${orchestrator.note ? `\n${orchestrator.note}` : ""}\n${JSON.stringify(project)}`);
    }
    case "set_project_context": {
      const args = request.params.arguments ?? {};
      const store = new ProjectStore();
      const project = store.setContext(String(args.projectId ?? ""), String(args.context ?? ""));
      return text(`Updated the context for project ${project.id}. Team file: ${store.teamFilePath(project.id)}.`);
    }
    case "list_projects": {
      const projects = new ProjectStore().list().map(p => ({
        id: p.id,
        name: p.name,
        description: p.description,
        designDoc: p.designDoc,
        createdAt: p.createdAt,
        sessionCount: p.sessions.length,
      }));
      return text(projects.length ? JSON.stringify(projects) : "No projects yet. Use create_project to make one.");
    }
    case "get_project": {
      const args = request.params.arguments ?? {};
      const project = new ProjectStore().requireProject(String(args.projectId ?? ""));
      const outputLines = Math.max(0, Math.min(200, Number(args.outputLines) || 0));
      const described = await describeProject(project, outputLines);
      return text(JSON.stringify({ ...described, teamFile: new ProjectStore().teamFilePath(project.id) }));
    }
    case "add_session_to_project": {
      const args = request.params.arguments ?? {};
      const store = new ProjectStore();
      const project = store.requireProject(String(args.projectId ?? ""));
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const kind = optionalString(args.kind);
      if (kind !== undefined && kind !== "agent" && kind !== "shell") {
        throw new Error('kind must be "agent" or "shell"');
      }
      const before = project.sessions.find(s => s.sessionId === sessionId);
      const entry = store.addSession(project.id, {
        sessionId,
        label: String(args.label ?? ""),
        kind: kind as "agent" | "shell" | undefined,
        workingDirectory: optionalString(args.workingDirectory),
        role: optionalString(args.role),
        notes: optionalString(args.notes),
      });
      if (before?.kind === "agent" && (before.label !== entry.label || entry.kind !== "agent")) dropMemberToken(project.id, before.label, store.home);
      if (entry.kind === "agent") ensureMemberToken(project.id, entry.label, store.home);
      try {
        await new SessionManager().setSessionName(sessionId, `${project.name} · ${entry.label}`);
      } catch {
        // Naming the pane is cosmetic; keep the registration even if it fails.
      }
      return text(`Added session ${sessionId} to project ${project.id} as "${entry.label}".`);
    }
    case "remove_session_from_project": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const store = new ProjectStore();
      const projectId = String(args.projectId ?? "");
      const leaving = store.get(projectId)?.sessions.find(s => s.sessionId === sessionId);
      const removed = store.removeSession(projectId, sessionId);
      if (removed && leaving?.kind === "agent") dropMemberToken(projectId, leaving.label, store.home);
      return text(removed ? `Removed session ${sessionId} from project ${args.projectId}.` : `Session ${sessionId} was not in project ${args.projectId}.`);
    }
    case "delete_project": {
      const args = request.params.arguments ?? {};
      const store = new ProjectStore();
      const project = store.requireProject(String(args.projectId ?? ""));
      let closed = 0;
      if (args.closeSessions === true) {
        const manager = new SessionManager();
        const live = new Set((await manager.listSessions()).map(s => s.sessionId));
        const open = project.sessions.map(s => s.sessionId).filter(id => live.has(id));
        if (open.length) {
          const results = await manager.closeSessions(open);
          store.forgetAgentPanes(results.filter(r => r.ok).map(r => r.sessionId));
          const failed = results.filter(r => !r.ok);
          closed = results.length - failed.length;
          if (failed.length) {
            return text(`Closed ${closed} pane(s), but ${failed.length} could not be closed, so project ${project.id} was kept.\n${JSON.stringify(failed)}`);
          }
        }
      }
      store.delete(project.id);
      for (const label of ["orchestrator", ...project.sessions.filter(s => s.kind === "agent").map(s => s.label)]) dropMemberToken(project.id, label, store.home);
      return text(`Deleted project ${project.id}.${closed ? ` Closed ${closed} pane(s).` : ""}`);
    }
    case "relaunch_agent": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const result = await new AgentLauncher().relaunch({
        sessionId,
        projectId: optionalString(args.projectId),
        model: optionalString(args.model),
        extraArgs: optionalString(args.extraArgs),
        command: optionalString(args.command),
        workingDirectory: optionalString(args.workingDirectory),
        promptFile: optionalString(args.promptFile),
        label: optionalString(args.label),
        role: optionalString(args.role),
        skills: parseSkills(args.skills),
      });
      const head = `${result.quitPrevious ? "Quit the old agent and restarted" : "Started"} "${result.label}" in session ${sessionId}.${result.removedAgentSessionId ? ` Deleted its old opencode session ${result.removedAgentSessionId}, which never got a reply.` : ""}`;
      const details = `${result.model ? `\nModel: ${result.model}` : ""}${result.warning ? `\nWarning: ${result.warning}` : ""}${result.briefPath ? `\nBrief: ${result.briefPath}` : ""}`;
      if (result.problem) return text(`${head} But it can't work (${result.problem.state}): ${result.problem.reason}${details}`);
      return text(`${head}${details}${result.briefDelivery ? "\nThe brief is typed in once the agent's input box is ready." : ""} Watch it with wait_for_sessions or watch_project.`);
    }
    case "retask_agent": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const store = new ProjectStore();
      const r = await new AgentLauncher(store).retask({ sessionId, projectId: optionalString(args.projectId), prompt: optionalString(args.prompt), promptFile: optionalString(args.promptFile), role: optionalString(args.role) });
      const [sent] = await new SessionIO().send([{ sessionId, text: markMessage(r.message, senderMarkFor(sessionId, store)) }]);
      const delivery = !sent.ok
        ? `\nCould not type the message into the worker (${sent.error}); send it yourself: ${r.message}`
        : sent.possiblyUnsent ? "\nWarning: the message may be sitting unsent in its input box; read the pane." : "";
      return text(`Retasked "${r.label}" (phase ${r.phase}). Brief: ${r.briefPath}.${r.retiredStatus ? ` Its previous STATUS line no longer counts: "${r.retiredStatus}".` : ""}${delivery}`);
    }
    case "set_agent_model": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const when = optionalString(args.when);
      if (when !== undefined && when !== "now" && when !== "after-status") throw new Error('when must be "now" or "after-status"');
      const r = await new ModelSwitcher().setModel({ sessionId, model: String(args.model ?? ""), when: when as "now" | "after-status" | undefined });
      const who = r.label ? `"${r.label}" (${sessionId})` : sessionId;
      return text(`${r.scheduled ? `Will switch ${who} to ${r.model} after its next STATUS line.` : `Switched ${who} to ${r.model}${r.ui === "claude" ? " (typed /model; read the pane to confirm)" : ""}.`}${r.warning ? `\nWarning: ${r.warning}` : ""}`);
    }
    case "launch_agent": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const result = await new AgentLauncher().launch(toLaunchOptions(args));
      if (result.problem) {
        return text(`Agent "${result.label}" started in session ${sessionId} but can't work (${result.problem.state}): ${result.problem.reason}${result.briefPath ? `\nBrief: ${result.briefPath}` : ""}${result.projectSession ? `\nRegistered in project ${args.projectId}.` : ""}`);
      }
      return text(`Started agent "${result.label}" in session ${sessionId}.${result.model ? `\nModel: ${result.model}` : ""}${result.warning ? `\nWarning: ${result.warning}` : ""}${result.briefPath ? `\nBrief: ${result.briefPath}` : ""}${result.projectSession ? `\nRegistered in project ${args.projectId}.` : ""}\nIt may take a few seconds to start (and may stop at a trust or permission prompt).${result.briefDelivery ? " The brief is typed in automatically once the agent's input box is ready, i.e. after any trust or permission prompt is answered." : ""} Check it with read_terminal_output.`);
    }
    default:
      throw new Error("Unknown tool");
  }
}

/** Drops the tokens of the agent members whose panes were closed. */
function dropTokensOfPanes(store: ProjectStore, paneIds: string[]): void {
  const gone = new Set(paneIds);
  for (const project of store.list()) {
    for (const s of project.sessions) if (s.kind === "agent" && gone.has(s.sessionId)) dropMemberToken(project.id, s.label, store.home);
  }
}

/**
 * The orchestrator's pane for a new project. A server that runs inside the
 * caller's pane (Claude Code) knows it from its environment, and a claim
 * can't override that. A shared server (opencode) uses the pane the caller
 * passes, once checked, or its own lookup; only a certain answer is saved as
 * the caller's, so a wrong guess isn't kept.
 */
async function orchestratorFor(claimedRaw?: string): Promise<{ pane?: string; agentSessionId?: string; note?: string }> {
  const claimed = paneFromItermSessionId(claimedRaw);
  if (claimedRaw !== undefined && !claimed) throw new Error(`orchestratorSessionId is not a pane id: ${claimedRaw}`);
  const agentSessionId = callerAgentSessionId();
  const resolved = ownSessionId();

  if (!agentSessionId) {
    const ignored = claimed && resolved && claimed !== resolved
      ? `orchestratorSessionId ${claimed} was ignored: this server runs in pane ${resolved}, which is yours.`
      : undefined;
    return { pane: resolved, note: ignored };
  }

  if (claimed) {
    const problem = await checkClaimedPane(agentSessionId, claimed);
    if (problem) throw new Error(`Can't record ${claimed} as your pane: ${problem}. Check it with \`echo $ITERM_SESSION_ID\`.`);
    return { pane: claimed, agentSessionId };
  }
  const source = callerSource();
  if (resolved && (source === 'registry' || source === 'title')) return { pane: resolved, agentSessionId };
  return {
    pane: resolved,
    note: resolved
      ? `Your pane (${resolved}) was guessed from the focused pane and may be wrong. Pass orchestratorSessionId (run \`echo $ITERM_SESSION_ID\`) to be sure.`
      : `The server could not tell which pane is yours, so the project has no orchestrator pane. Pass orchestratorSessionId (run \`echo $ITERM_SESSION_ID\`).`,
  };
}

/** Runs the call as its caller: under opencode, each call can come from a different session and pane. */
async function asCaller<T>(request: { params: { _meta?: unknown } }, fn: () => Promise<T>): Promise<T> {
  const agentSessionId = opencodeSessionIdOf(request.params._meta);
  if (!agentSessionId) return fn();
  const { pane, source } = await resolveOpencodeCaller(agentSessionId);
  return withCaller({ pane, agentSessionId, source }, fn);
}

const callTool = async (request: CallToolRequest): Promise<CallToolResult> => {
  const started = Date.now();
  if (process.env.ITERM_MCP_DRY_RUN) {
    const result = text(`Dry run: ${request.params.name} was not executed. Stop here and say which tool you would have used and why.`);
    traceToolCall(request.params.name, request.params.arguments, started, result);
    return result;
  }
  try {
    const result = await asCaller(request, () => handleToolCall(request));
    traceToolCall(request.params.name, request.params.arguments, started, result);
    return result;
  } catch (error) {
    traceToolCall(request.params.name, request.params.arguments, started, undefined, error);
    throw error;
  }
};

/** Shared by every connection of this process: one monitor and one set of open streams. */
const eventHub = new EventHub();

/**
 * One server per connection. serveStdio picks the protocol era from the
 * client's opening: Claude Code opens with initialize (2025 era), opencode
 * with server/discover (2026-07-28), which it needs for MCP events. All
 * connections share the one eventHub.
 */
function createServer(): Server {
  const server = new Server(
    { name: "iterm-mcp", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      ...(process.env.ITERM_MCP_NO_INSTRUCTIONS ? {} : { instructions: SERVER_INSTRUCTIONS }),
    }
  );
  server.setRequestHandler("tools/list", listTools);
  server.setRequestHandler("tools/call", callTool);
  registerEvents(server, eventHub);
  return server;
}

serveStdio(createServer, { onerror: (error) => console.error("iterm-mcp:", error.message) });
