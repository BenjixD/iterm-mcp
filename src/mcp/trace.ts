// Optional tool-call trace (ITERM_MCP_TRACE), written as JSON lines for the eval grader; secrets are redacted.
import { appendFileSync } from 'node:fs';
import { callerSessionId } from '../terminal/caller.js';
import type { SpawnCounts } from '../shared/spawns.js';

/**
 * Opt-in tool-call trace, used by the eval suite.
 *
 * When ITERM_MCP_TRACE is set to a file path, every tool call is appended to
 * it as one JSON line. The orchestrator and every worker write to the same
 * file, whether each runs its own copy of this server (Claude Code) or they
 * share one (opencode); `self` (the pane the call came from) tells them apart.
 */

export interface TraceEntry {
  ts: string;
  self?: string;
  tool: string;
  args: unknown;
  ok: boolean;
  ms: number;
  /** Processes the call started: osascript, ps, opencode. Absent when it started none. */
  spawns?: SpawnCounts;
  result?: string;
  error?: string;
}

const MAX_TEXT = 4000;

const truncate = (value: string) =>
  value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}… (${value.length - MAX_TEXT} more chars)` : value;

const REDACTED = '[redacted]';

/** Tools whose result holds a secret, and the JSON field to hide. */
const SECRET_RESULT_FIELDS: Record<string, string> = { a2a_issue_token: 'token' };

/** The result text with the tool's secret field replaced; the whole text if it is not the JSON we expect. */
function redactResult(tool: string, text: string): string {
  const field = SECRET_RESULT_FIELDS[tool];
  if (!field) return text;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && field in parsed) return JSON.stringify({ ...parsed, [field]: REDACTED });
    return JSON.stringify(parsed);
  } catch {
    return REDACTED;
  }
}

function resultText(tool: string, result: unknown): string | undefined {
  const content = (result as { content?: Array<{ type: string; text?: string }> } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  return truncate(redactResult(tool, content.map(c => c.text ?? '').join('\n')));
}

/** Secrets passed as tool arguments (add_remote_agent's credential) never go into the trace. */
function redactArgs(args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args) || !('credential' in args)) return args ?? {};
  return { ...args, credential: REDACTED };
}

export function buildTraceEntry(
  tool: string,
  args: unknown,
  startedAt: number,
  result?: unknown,
  error?: unknown,
  now: number = Date.now(),
  self: string | undefined = callerSessionId(),
  spawns?: SpawnCounts
): TraceEntry {
  return {
    ts: new Date(now).toISOString(),
    self,
    tool,
    args: redactArgs(args),
    ok: error === undefined,
    ms: now - startedAt,
    ...(spawns && Object.keys(spawns).length > 0 ? { spawns } : {}),
    ...(error === undefined
      ? { result: resultText(tool, result) }
      : { error: truncate(error instanceof Error ? error.message : String(error)) }),
  };
}

export function traceToolCall(tool: string, args: unknown, startedAt: number, result?: unknown, error?: unknown, spawns?: SpawnCounts): void {
  const path = process.env.ITERM_MCP_TRACE;
  if (!path) return;
  try {
    appendFileSync(path, JSON.stringify(buildTraceEntry(tool, args, startedAt, result, error, Date.now(), callerSessionId(), spawns)) + '\n');
  } catch {
    // Tracing must never break a tool call.
  }
}
