// Schemas of the task_*, add_remote_agent and a2a_*_token tools.
import type { ListToolsResult } from "@modelcontextprotocol/server";
import { MAX_WAIT_SECONDS, TASK_GET_HISTORY, UPDATE_STATES } from "./TaskTools.js";
import { projectIdProperty } from "./schemaProperties.js";

type Tools = ListToolsResult["tools"];

const taskProjectIdProperty = { type: "string" };
const taskIdProperty = { type: "string" };
const memberProperty = { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] as { type: string; items?: { type: string } }[] };

export const taskToolSchemas = (): Tools => [
  {
    name: "task_send",
    description: "Gives work to members as tasks (projectId defaults to yours); use it for all assignments and questions between members. Same text for all: `to` and `message` (or messageFile); else `messages`. Returns { taskId, to, nudged, queued, error, ... } per recipient (failures: error, no taskId). A worker is pointed at its task once its pane is idle. The orchestrator's pane is never typed into: its task is stored (delivered: \"events\"). A worker pane showing a shell gets nothing (exited: true; task kept): relaunch_agent it.",
    inputSchema: {
      type: "object",
      properties: {
        to: { ...memberProperty, description: "Label(s), may include \"orchestrator\"; not yourself." },
        message: { type: "string", description: "Say what done looks like." },
        messageFile: { type: "string", description: "Instead of message; for more than a few lines." },
        messages: {
          type: "array",
          description: "One { to, message } per recipient.",
          items: { type: "object", properties: { to: memberProperty, message: { type: "string" } }, required: ["to"] }
        },
        projectId: taskProjectIdProperty
      }
    }
  },
  {
    name: "task_get",
    description: "Reads a task: state, history, artifacts.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdProperty,
        historyLength: { type: "integer", minimum: 0, description: `Last N messages. Default ${TASK_GET_HISTORY}.` },
        projectId: taskProjectIdProperty
      },
      required: ["taskId"]
    }
  },
  {
    name: "task_list",
    description: "Lists tasks, newest first (orchestrator: all; others: theirs). Returns { tasks, nextPageToken }; pass it as pageToken.",
    inputSchema: {
      type: "object",
      properties: {
        state: { type: "string", description: "e.g. working, completed." },
        from: { type: "string", description: "Sent by this member." },
        to: { type: "string", description: "Assigned to this member." },
        pageToken: { type: "string" },
        projectId: taskProjectIdProperty
      }
    }
  },
  {
    name: "task_update",
    description: "Assignee only. Sets your task's state, message or artifacts; \"working\" when you start. input-required, auth-required, completed, failed and rejected need a message (question, one-sentence result or reason); then end your turn.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: taskIdProperty,
        state: { type: "string", enum: [...UPDATE_STATES] },
        message: { type: "string", description: "Question, result or reason." },
        artifacts: {
          type: "array",
          description: "e.g. a branch or file paths.",
          items: { type: "object", properties: { name: { type: "string" }, text: { type: "string" }, url: { type: "string" } }, required: ["name"] }
        },
        projectId: taskProjectIdProperty
      },
      required: ["taskId"]
    }
  },
  {
    name: "task_reply",
    description: "Sender or orchestrator. Adds a message (answer or new instructions) to an open task.",
    inputSchema: {
      type: "object",
      properties: { taskId: taskIdProperty, message: { type: "string" }, projectId: taskProjectIdProperty },
      required: ["taskId", "message"]
    }
  },
  {
    name: "task_cancel",
    description: "Sender or orchestrator. Cancels an open task.",
    inputSchema: {
      type: "object",
      properties: { taskId: taskIdProperty, reason: { type: "string", description: "Told to the assignee." }, projectId: taskProjectIdProperty },
      required: ["taskId"]
    }
  },
  {
    name: "task_wait",
    description: `Waits up to ${MAX_WAIT_SECONDS} s for news on your open tasks (orchestrator: all); returns when one changes, on timeout, or early with \`attention\` when an assignee needs someone (approval prompt, stalled). Returns { changed: [{ id, from, to, state, lastMessage, artifacts }], attention?, timedOut?, cursor }; pass the cursor to the next call.`,
    inputSchema: {
      type: "object",
      properties: {
        taskIds: { type: "array", items: { type: "string" }, description: "Default: all open." },
        returnWhen: { type: "string", enum: ["any", "all"], description: "Default \"any\": first change; \"all\": every task finished or needs input." },
        timeoutSeconds: { type: "number", minimum: 0, maximum: MAX_WAIT_SECONDS, description: "Default 50." },
        cursor: { type: "string", description: "From the last call." },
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
