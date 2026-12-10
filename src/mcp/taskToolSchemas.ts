// Schemas of the task_*, add_remote_agent and a2a_*_token tools.
import type { ListToolsResult } from "@modelcontextprotocol/server";
import { MAX_WAIT_SECONDS, TASK_GET_HISTORY, UPDATE_STATES } from "./TaskTools.js";
import { projectIdProperty } from "./schemaProperties.js";

type Tools = ListToolsResult["tools"];

const taskProjectIdProperty = { type: "string", description: "Default: the project you belong to." };
const taskIdProperty = { type: "string", description: "e.g. T-7." };
const memberProperty = { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] as { type: string; items?: { type: string } }[] };

export const taskToolSchemas = (): Tools => [
  {
    name: "task_send",
    description: "Gives work to members as tasks and nudges their panes; use it for all assignments and questions between members. Same text: `to` and `message`. Different text per member: `messages`. Returns [{ taskId?, to, nudged, error?, warning?, reason?, exited?, delivered?, note? }] per recipient; a failure has error and no taskId. The orchestrator's pane is never typed into: a task to it has nudged: false, delivered: \"events\" and a note; it is stored and not a failure (the orchestrator learns through task_wait and task.updated events). A worker whose pane shows a shell (agent not running) is not typed into: the task is kept and the result has nudged: false, exited: true and a reason; relaunch_agent it.",
    inputSchema: {
      type: "object",
      properties: {
        to: { ...memberProperty, description: "Member label or list of labels (may include \"orchestrator\"); not yourself." },
        message: { type: "string", description: "The brief or question. Say what done looks like." },
        messageFile: { type: "string", description: "Instead of message: a file with its text. Write long briefs there, not inline." },
        messages: {
          type: "array",
          description: "Instead of to and message: one { to, message or messageFile } per recipient.",
          items: { type: "object", properties: { to: memberProperty, message: { type: "string" }, messageFile: { type: "string" } }, required: ["to"] }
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
        historyLength: { type: "integer", minimum: 0, description: `Last N messages (0 for none). Default ${TASK_GET_HISTORY}; a large N for all.` },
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

export const remoteToolSchemas = (): Tools => [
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

export const tokenToolSchemas = (): Tools => [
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
