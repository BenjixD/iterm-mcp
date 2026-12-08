// What every tool handler shares: the handler type, how replies are built, and how a failure is reported.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { conciseError } from "../../terminal/ItermScript.js";

/** The arguments of a tool call (`request.params.arguments`, or {}). */
export type Args = Record<string, any>;

/** One tool: its arguments in, its reply out. Errors are thrown; callTool wraps them. */
export type Handler = (args: Args) => Promise<CallToolResult>;

export const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });

/**
 * The error a tool call fails with. A failed osascript's message holds the
 * whole script (about 1.5 KB); the caller needs only the line that says what
 * went wrong. Other errors pass through untouched.
 */
export function toolError(error: unknown): unknown {
  const brief = conciseError(error);
  return brief === (error as Error)?.message ? error : new Error(brief);
}
