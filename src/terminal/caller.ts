/**
 * Which iTerm pane is making the current call. Claude Code runs its own copy
 * of this server, so ITERM_SESSION_ID names its pane; opencode runs one copy
 * for many sessions, so each call carries its caller (see withCaller).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { isValidSessionId, validateSessionId } from './applescript.js';

/**
 * Normalizes an optional session id argument coming from a tool call.
 * Empty / missing values mean "use the current session".
 */
export function normalizeSessionId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  // Accept $ITERM_SESSION_ID as is: "w0t1p0:9B3C..." names pane "9B3C...".
  const str = String(value).trim().replace(/^w\d+t\d+p\d+:/, '');
  if (str === '') return undefined;
  return validateSessionId(str);
}

export interface CallerContext {
  /** The caller's iTerm pane, if known. */
  pane: string | undefined;
  /** The caller's opencode session id. */
  agentSessionId?: string;
  /** How `pane` was found: "registry", "title", "focus" or "none" (see OpencodeCaller). */
  source?: string;
}

const callerContext = new AsyncLocalStorage<CallerContext>();

/**
 * Runs `fn` on behalf of a caller whose pane was worked out per call. opencode
 * runs one copy of this server for many sessions, so ITERM_SESSION_ID (or its
 * absence) says nothing about who is calling; inside `fn`, callerSessionId()
 * returns the caller's pane instead.
 */
export function withCaller<T>(caller: CallerContext, fn: () => T): T {
  return callerContext.run(caller, fn);
}

/** The opencode session making the current call, if any. */
export function callerAgentSessionId(): string | undefined {
  return callerContext.getStore()?.agentSessionId;
}

/** How the current caller's pane was found, when it was worked out per call. */
export function callerSource(): string | undefined {
  return callerContext.getStore()?.source;
}

/** The pane id in an ITERM_SESSION_ID value ("w0t1p0:9B3C..." → "9B3C..."). */
export function paneFromItermSessionId(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const id = value.includes(':') ? value.slice(value.indexOf(':') + 1) : value;
  return isValidSessionId(id) ? id : undefined;
}

/**
 * The iTerm session this process is running in, if any.
 *
 * iTerm2 sets ITERM_SESSION_ID (e.g. "w0t1p0:9B3C...") in every shell it
 * starts, and child processes inherit it — so when Claude Code runs in an
 * iTerm pane, this MCP server sees that pane's id. The part after the colon
 * is the id AppleScript uses.
 */
export function callerSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const caller = callerContext.getStore();
  if (caller) return caller.pane;
  return paneFromItermSessionId(env.ITERM_SESSION_ID);
}

