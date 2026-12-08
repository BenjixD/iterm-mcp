#!/usr/bin/env node
// The MCP server entry point: serves the tools over stdio, one server per connection, and traces calls.

import { Server, type CallToolRequest, type CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { EventHub, registerEvents } from "./events/EventHub.js";
import { withCaller } from "./terminal/caller.js";
import { opencodeSessionIdOf, resolveOpencodeCaller } from "./agents/opencodeCaller.js";
import { packageVersion } from "./projects/agentCard.js";
import { traceToolCall } from "./mcp/trace.js";
import { SpawnCounts, countSpawns } from "./shared/spawns.js";
import { SERVER_INSTRUCTIONS } from "./mcp/instructions.js";
import { listTools } from "./mcp/toolSchemas.js";
import { runTool } from "./mcp/handlers/index.js";
import { text, toolError } from "./mcp/handlers/shared.js";

/** Runs the call as its caller: under opencode, each call can come from a different session and pane. */
async function asCaller<T>(request: { params: { _meta?: unknown } }, fn: () => Promise<T>): Promise<T> {
  const agentSessionId = opencodeSessionIdOf(request.params._meta);
  if (!agentSessionId) return fn();
  const { pane: sessionId, source } = await resolveOpencodeCaller(agentSessionId);
  return withCaller({ sessionId, agentSessionId, source }, fn);
}

const callTool = async (request: CallToolRequest): Promise<CallToolResult> => {
  const started = Date.now();
  if (process.env.ITERM_MCP_DRY_RUN) {
    const result = text(`Dry run: ${request.params.name} was not executed. Stop here and say which tool you would have used and why.`);
    traceToolCall(request.params.name, request.params.arguments, started, result);
    return result;
  }
  const spawns: SpawnCounts = {};
  try {
    const result = await countSpawns(() => asCaller(request, () => runTool(request.params.name, request.params.arguments ?? {})), spawns);
    traceToolCall(request.params.name, request.params.arguments, started, result, undefined, spawns);
    return result;
  } catch (error) {
    traceToolCall(request.params.name, request.params.arguments, started, undefined, error, spawns);
    throw toolError(error);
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
    { name: "iterm-mcp", version: packageVersion() },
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
