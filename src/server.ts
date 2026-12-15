// The MCP server: serves the tools over stdio, one server per connection, and traces calls.

import { Server, type CallToolRequest, type CallToolResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { listTools, runTool, SERVER_INSTRUCTIONS, text, toolError, traceToolCall } from './mcp/index.js';
import { countSpawns, packageVersion, SpawnCounts } from './shared/index.js';

const callTool = async (request: CallToolRequest): Promise<CallToolResult> => {
  const started = Date.now();
  if (process.env.ITERM_MCP_DRY_RUN) {
    const result = text(`Dry run: ${request.params.name} was not executed. Stop here and say which tool you would have used and why.`);
    traceToolCall(request.params.name, request.params.arguments, started, result);
    return result;
  }
  const spawns: SpawnCounts = {};
  try {
    const result = await countSpawns(() => runTool(request.params.name, request.params.arguments ?? {}), spawns);
    traceToolCall(request.params.name, request.params.arguments, started, result, undefined, spawns);
    return result;
  } catch (error) {
    traceToolCall(request.params.name, request.params.arguments, started, undefined, error, spawns);
    throw toolError(error);
  }
};

/**
 * One server per connection. serveStdio picks the protocol era from the
 * client's opening (initialize, or server/discover).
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
  return server;
}

serveStdio(createServer, { onerror: (error) => console.error("iterm-mcp:", error.message) });
