// Maps tool names to their handlers and runs a tool call.
import type { CallToolResult } from "@modelcontextprotocol/server";
import TaskTools, { isTaskTool } from "../TaskTools.js";
import { isTokenTool, runTokenTool } from "../tokenTools.js";
import { addRemoteAgentTool, launchAgent, launchAgents, relaunchAgent, setAgentModel } from "./agents.js";
import { readTerminalOutput, sendControlCharacter, sendKeys, sendToSessions, waitForSessions, watchProject, writeToTerminal } from "./io.js";
import { addMemberToProject, createProject, deleteProject, getProject, listProjects, removeMemberFromProject, setProjectContext } from "./projects.js";
import { closeSession, closeSessions, closeWindow, createSession, createSessions, createWindow, listSessions } from "./sessions.js";
import { Args, Handler, text } from "./shared.js";
import { refuseWorker } from "./workerGuard.js";

/**
 * Every tool but the task_* and a2a_*_token ones (dispatched by name below),
 * by tool name. The tool list the clients see is toolSchemas.ts; a tool in
 * one needs an entry in the other.
 */
export const handlers = new Map<string, Handler>([
  ["write_to_terminal", writeToTerminal],
  ["read_terminal_output", readTerminalOutput],
  ["send_control_character", sendControlCharacter],
  ["send_to_sessions", sendToSessions],
  ["send_keys", sendKeys],
  ["wait_for_sessions", waitForSessions],
  ["watch_project", watchProject],
  ["create_session", createSession],
  ["list_sessions", listSessions],
  ["close_session", closeSession],
  ["create_sessions", createSessions],
  ["create_window", createWindow],
  ["close_window", closeWindow],
  ["close_sessions", closeSessions],
  ["create_project", createProject],
  ["set_project_context", setProjectContext],
  ["list_projects", listProjects],
  ["get_project", getProject],
  ["add_session_to_project", addMemberToProject],
  ["remove_session_from_project", removeMemberFromProject],
  ["delete_project", deleteProject],
  ["launch_agents", launchAgents],
  ["launch_agent", launchAgent],
  ["relaunch_agent", relaunchAgent],
  ["set_agent_model", setAgentModel],
  ["add_remote_agent", addRemoteAgentTool],
]);

/** Runs the tool `name`. Throws "Unknown tool" for a name nothing handles, and refuses a worker the tools that orchestrate (workerGuard.ts). */
export async function runTool(name: string, args: Args): Promise<CallToolResult> {
  refuseWorker(name, args);
  if (isTaskTool(name)) return text(JSON.stringify(await new TaskTools().call(name, args)));
  if (isTokenTool(name)) return text(JSON.stringify(await runTokenTool(name, args)));
  const handler = handlers.get(name);
  if (!handler) throw new Error("Unknown tool");
  return handler(args);
}
