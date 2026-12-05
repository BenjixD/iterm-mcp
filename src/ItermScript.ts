/**
 * Helpers for building AppleScript that targets a specific iTerm2 session.
 *
 * Every session in iTerm2 has a unique `id` (a UUID). When a session id is
 * supplied, the generated script walks all windows/tabs/sessions to find it
 * (see findSessionLines for why that walk is careful);
 * otherwise it falls back to the current session of the current window, which
 * preserves the original behaviour of this MCP server.
 */

import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promisify } from 'node:util';

const execFilePromise = promisify(execFile);

/** Runs an AppleScript and returns what it printed. Replaceable in tests. */
export type RunAppleScript = (script: string) => Promise<string>;

export const defaultRunner: RunAppleScript = async (script: string) => {
  const { stdout } = await execFilePromise('/usr/bin/osascript', ['-e', script]);
  return stdout;
};

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const SESSION_ID_PATTERN = /^[A-Za-z0-9:\-]+$/;

export function validateSessionId(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`Invalid session id: ${sessionId}`);
  }
  return sessionId;
}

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

/**
 * AppleScript lines that find a session by id and store it in `sessionVar`
 * (and its window in `windowVar`), or leave them as `missing value`. Any
 * errors met along the way are collected in `lookupErrors`.
 *
 * `repeat with w in windows` iterates by position ("item 2 of windows"), and
 * iTerm orders windows front to back, so a focus change mid-script could make
 * the same position name a different window: reads and writes landed in the
 * wrong pane, or failed with "Invalid index" (-1719). So windows are
 * addressed by their unique id (`window id N`), read once up front. Tabs and
 * panes are then addressed by position inside that window, which only changes
 * if that window's own tabs or panes change. The pane ids of a tab are fetched
 * as one list, since each Apple event costs about 16 ms per pane walked.
 *
 * Never use `contents of` inside `tell application "iTerm2"`: iTerm defines
 * its own `contents` property (a pane's text), which takes over the word, so
 * `contents of <list item>` fails with -1700 instead of reading the item.
 * Read list items by index instead.
 */
export function findSessionLines(sessionId: string, sessionVar = 'targetSession', windowVar = 'targetWindow'): string[] {
  const id = validateSessionId(sessionId);
  return [
    `set ${sessionVar} to missing value`,
    `set ${windowVar} to missing value`,
    `set lookupErrors to ""`,
    `set winIds to (get id of windows)`,
    `repeat with wi from 1 to (count of winIds)`,
    `  set wid to item wi of winIds`,
    `  try`,
    `    set w to window id wid`,
    `    repeat with ti from 1 to (count of tabs of w)`,
    `      set paneIds to (get id of sessions of tab ti of w)`,
    `      repeat with si from 1 to (count of paneIds)`,
    `        if (item si of paneIds) is "${id}" then`,
    `          set ${sessionVar} to session si of tab ti of w`,
    `          set ${windowVar} to w`,
    `          exit repeat`,
    `        end if`,
    `      end repeat`,
    `      if ${sessionVar} is not missing value then exit repeat`,
    `    end repeat`,
    `  on error errMsg number errNum`,
    `    set lookupErrors to lookupErrors & "window " & wid & ": " & errMsg & " (" & errNum & "); "`,
    `  end try`,
    `  if ${sessionVar} is not missing value then exit repeat`,
    `end repeat`,
  ];
}

/** AppleScript that raises "session not found", with any lookup errors attached. */
export function notFoundLine(sessionId: string, sessionVar = 'targetSession'): string {
  const id = validateSessionId(sessionId);
  return `if ${sessionVar} is missing value then error "iTerm session not found: ${id}" & (my lookupDetail(lookupErrors))`;
}

/** Handler used by notFoundLine; must sit outside the `tell` block. */
export const LOOKUP_DETAIL_HANDLER = `on lookupDetail(errs)
  if errs is "" then return ""
  return " [lookup errors: " & errs & "]"
end lookupDetail`;

/**
 * Wraps an AppleScript body so it runs inside `tell <session>`.
 * The body may `return` a value.
 */
export function withSession(sessionId: string | undefined, body: string): string {
  if (!sessionId) {
    return `tell application "iTerm2"
  tell current session of current window
    ${body}
  end tell
end tell`;
  }

  const id = validateSessionId(sessionId);
  return `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
  ${findSessionLines(id).join('\n  ')}
  ${notFoundLine(id)}
  tell targetSession
    ${body}
  end tell
end tell`;
}

/**
 * AppleScript that types `textExpr` and then presses Return as a separate
 * keystroke. Claude Code treats text that arrives in one burst as a paste, and
 * a newline inside a paste is inserted rather than submitted — so sending the
 * text and its newline together (iTerm's default) sometimes leaves the
 * message sitting unsent in a Claude prompt. Pausing before Return avoids it.
 */
export function typeAndSubmitBody(textExpr: string | undefined, delayMs = submitDelayMs()): string {
  const enter = 'write text (ASCII character 13) newline NO';
  if (!textExpr) return enter;
  return `write text ${textExpr} newline NO
    delay ${(delayMs / 1000).toFixed(2)}
    ${enter}`;
}

function submitDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.ITERM_MCP_SUBMIT_DELAY_MS);
  return Number.isFinite(value) && value >= 0 ? value : 300;
}

/**
 * Errors that come from the window list shifting mid-script, worth a retry. A
 * pane that is not found is not: if panes only moved, the lookup errors
 * attached to the message include one of these codes.
 */
export function isTransientItermError(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error);
  return /-1719|-1728|Invalid index/i.test(message);
}

/**
 * An osascript failure's message holds the whole script. Keep only the part
 * after "execution error:", which is all the caller (and the model) needs.
 */
export function conciseError(error: unknown): string {
  const message = String((error as Error)?.message ?? error);
  const match = message.match(/execution error: ([\s\S]*?)(?:\s*\(-?\d+\))?\s*$/);
  return match ? match[1].trim() : message.length > 400 ? `${message.slice(0, 400)}…` : message;
}

/**
 * Runs an AppleScript call, retrying a couple of times on errors caused by
 * windows or panes moving while it ran. The lookup happens before any typing,
 * so a retried call does not type twice.
 */
export async function retryTransient<T>(fn: () => Promise<T>, attempts = 3, delayMs = 200): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!isTransientItermError(error) || i === attempts - 1) throw error;
      await sleep(delayMs * (i + 1));
    }
  }
  throw lastError;
}

/**
 * Escapes a value for use inside an AppleScript double-quoted string literal.
 */
export function escapeAppleScriptLiteral(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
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
 * absence) says nothing about who is calling; inside `fn`, ownSessionId()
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
  return SESSION_ID_PATTERN.test(id) ? id : undefined;
}

/**
 * The iTerm session this process is running in, if any.
 *
 * iTerm2 sets ITERM_SESSION_ID (e.g. "w0t1p0:9B3C...") in every shell it
 * starts, and child processes inherit it — so when Claude Code runs in an
 * iTerm pane, this MCP server sees that pane's id. The part after the colon
 * is the id AppleScript uses.
 */
export function ownSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const caller = callerContext.getStore();
  if (caller) return caller.pane;
  return paneFromItermSessionId(env.ITERM_SESSION_ID);
}
