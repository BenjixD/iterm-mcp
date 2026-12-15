// Maps tool names to their handlers and runs a tool call.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { readTerminalOutput, sendControlCharacter, sendKeys, sendToSessions, waitForSessions, writeToTerminal } from "./io.js";
import { closeSessions, closeWindow, createSession, createSessions, createWindow, listSessions } from "./sessions.js";
import { Args, Handler } from "./shared.js";

/**
 * Every tool, by name. The tool list the clients see is toolSchemas.ts; a
 * tool in one needs an entry in the other.
 */
export const handlers = new Map<string, Handler>([
  ["write_to_terminal", writeToTerminal],
  ["read_terminal_output", readTerminalOutput],
  ["send_control_character", sendControlCharacter],
  ["send_to_sessions", sendToSessions],
  ["send_keys", sendKeys],
  ["wait_for_sessions", waitForSessions],
  ["create_session", createSession],
  ["list_sessions", listSessions],
  ["create_sessions", createSessions],
  ["create_window", createWindow],
  ["close_window", closeWindow],
  ["close_sessions", closeSessions],
]);

/** Runs the tool `name`. Throws "Unknown tool" for a name nothing handles. */
export async function runTool(name: string, args: Args): Promise<CallToolResult> {
  const handler = handlers.get(name);
  if (!handler) throw new Error("Unknown tool");
  return handler(args);
}
