// Optional tool-call trace (ITERM_MCP_TRACE), written as JSON lines.
import { appendFileSync } from 'node:fs';
import { ownPaneId } from '../terminal/index.js';
import type { SpawnCounts } from '../shared/index.js';

/**
 * Opt-in tool-call trace.
 *
 * When ITERM_MCP_TRACE is set to a file path, every tool call is appended to
 * it as one JSON line; `self` is the pane the server runs in.
 */

export interface TraceEntry {
  ts: string;
  self?: string;
  tool: string;
  args: unknown;
  ok: boolean;
  ms: number;
  /** Processes the call started: osascript, ps. Absent when it started none. */
  spawns?: SpawnCounts;
  result?: string;
  error?: string;
}

const MAX_TEXT = 4000;

const truncate = (value: string) =>
  value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}… (${value.length - MAX_TEXT} more chars)` : value;

function resultText(result: unknown): string | undefined {
  const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  return truncate(content.map(c => c.text ?? '').join('\n'));
}

export function buildTraceEntry(
  tool: string,
  args: unknown,
  startedAt: number,
  result?: unknown,
  error?: unknown,
  now: number = Date.now(),
  self: string | undefined = ownPaneId(),
  spawns?: SpawnCounts
): TraceEntry {
  return {
    ts: new Date(now).toISOString(),
    self,
    tool,
    args: args ?? {},
    ok: error === undefined,
    ms: now - startedAt,
    ...(spawns && Object.keys(spawns).length > 0 ? { spawns } : {}),
    ...(error === undefined
      ? { result: resultText(result) }
      : { error: truncate(error instanceof Error ? error.message : String(error)) }),
  };
}

export function traceToolCall(tool: string, args: unknown, startedAt: number, result?: unknown, error?: unknown, spawns?: SpawnCounts): void {
  const path = process.env.ITERM_MCP_TRACE;
  if (!path) return;
  try {
    appendFileSync(path, JSON.stringify(buildTraceEntry(tool, args, startedAt, result, error, Date.now(), ownPaneId(), spawns)) + '\n');
  } catch {
    // Tracing must never break a tool call.
  }
}
