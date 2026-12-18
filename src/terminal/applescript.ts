/**
 * Running AppleScript for iTerm2 and building its common parts: finding a pane
 * by id, text to type, retrying when windows move mid-script. Without a
 * session id, scripts act on the current pane.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { recordSpawn, sleep } from '../shared/index.js';

const execFilePromise = promisify(execFile);

/** Runs an AppleScript and returns what it printed. Replaceable in tests. */
export type RunAppleScript = (script: string) => Promise<string>;

/** Runs the script with osascript. */
export const defaultRunner: RunAppleScript = async (script: string) => {
  recordSpawn('osascript');
  const { stdout } = await execFilePromise('/usr/bin/osascript', ['-e', script]);
  return stdout;
};

const SESSION_ID_PATTERN = /^[A-Za-z0-9:\-]+$/;

export const isValidSessionId = (sessionId: string): boolean => SESSION_ID_PATTERN.test(sessionId);

/** Throws unless the id is safe to put in a script; ids are interpolated into AppleScript, so this is an injection guard. */
export function validateSessionId(sessionId: string): string {
  if (!isValidSessionId(sessionId)) throw new Error(`Invalid session id: ${sessionId}`);
  return sessionId;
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
export function findSessionLines(sessionId: string, sessionVar = 'targetSession', windowVar = 'targetWindow', tabVar?: string): string[] {
  const id = validateSessionId(sessionId);
  return [
    `set ${sessionVar} to missing value`,
    `set ${windowVar} to missing value`,
    ...(tabVar ? [`set ${tabVar} to missing value`] : []),
    `set lookupErrors to ""`,
    `set winIds to (get id of windows)`,
    `repeat with wi from 1 to (count of winIds)`,
    `  set wid to item wi of winIds`,
    `  try`,
    `    set w to window id wid`,
    `    repeat with ti from 1 to (count of tabs of w)`,
    `      set sessionIds to (get id of sessions of tab ti of w)`,
    `      repeat with si from 1 to (count of sessionIds)`,
    `        if (item si of sessionIds) is "${id}" then`,
    `          set ${sessionVar} to session si of tab ti of w`,
    `          set ${windowVar} to w`,
    ...(tabVar ? [`          set ${tabVar} to tab ti of w`] : []),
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

/** Default pause between typing text and pressing Return (override with ITERM_MCP_SUBMIT_DELAY_MS). */
const DEFAULT_SUBMIT_DELAY_MS = 300;

/**
 * AppleScript that types `textExpr`, pauses, then presses Return. Claude Code
 * treats text that arrives in one burst as a paste, and a newline inside a
 * paste is inserted rather than submitted, so typing the text and its newline
 * together would leave the message unsent in the prompt.
 */
export function typeAndSubmitBody(textExpr: string | undefined): string {
  const enter = 'write text (ASCII character 13) newline NO';
  if (!textExpr) return enter;
  return `write text ${textExpr} newline NO
    delay ${(submitDelayMs() / 1000).toFixed(2)}
    ${enter}`;
}

function submitDelayMs(): number {
  const value = Number(process.env.ITERM_MCP_SUBMIT_DELAY_MS);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_SUBMIT_DELAY_MS;
}

/**
 * Errors from the window list shifting mid-script are worth a retry. "Pane not
 * found" is not, unless the attached lookup errors include one of these codes.
 */
export function isTransientItermError(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error);
  return !isItermNotRunning(message) && /-1719|-1728|Invalid index/i.test(message);
}

export const ITERM_NOT_RUNNING = 'iTerm is not running: open iTerm and try again';

/**
 * Whether a failed osascript failed because iTerm is not running. AppleScript finds "iTerm2" only while the app runs (a copy
 * named iTerm.app is not found by that name when closed), so the script fails to resolve it: with `Can't get application
 * "iTerm2" (-1728)`, or, when the whole script cannot compile without iTerm's terminology, a `syntax error (-2741)`.
 */
export function isItermNotRunning(error: unknown): boolean {
  const message = String((error as Error)?.message ?? error);
  return /Can.t get application "iTerm2"/.test(message) || (/syntax error:[^\n]*\(-2741\)/.test(message) && message.includes('tell application "iTerm2"'));
}

const MAX_ERROR_LENGTH = 400;

/** An osascript failure's message holds the whole script; keep only what follows "execution error:". */
export function conciseError(error: unknown): string {
  const message = String((error as Error)?.message ?? error);
  if (isItermNotRunning(message)) return ITERM_NOT_RUNNING;
  const match = message.match(/execution error: ([\s\S]*?)(?:\s*\(-?\d+\))?\s*$/);
  if (match) return match[1].trim();
  return message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH)}…` : message;
}

/**
 * Runs `fn`, retrying on errors caused by windows or panes moving while it
 * ran. Safe for typing: the pane lookup fails before anything is typed.
 */
export async function retryTransient<T>(fn: () => Promise<T>, attempts = 3, delayMs = 200): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isTransientItermError(error) || attempt === attempts) throw error;
      await sleep(delayMs * attempt);
    }
  }
}

/** Escapes a value for use inside an AppleScript double-quoted string literal. */
export function escapeAppleScriptLiteral(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * An AppleScript expression for text to type: one quoted literal per line,
 * joined with `& return &`. AppleScript has no `\u` escapes, so a tab becomes
 * `\t`, other control characters (CR, ESC, DEL...) become
 * `(ASCII character N)` pieces, and a NUL, which cannot be typed, is dropped.
 * A result with several pieces is parenthesised, so it can follow `write text`.
 */
export function textExpression(text: string): string {
  let pieces = 0;
  const lines = text.split(/\r?\n/).map(line => {
    const literal = escapeAppleScriptLiteral(line)
      .replace(/\t/g, '\\t')
      .replace(/\x00/g, '')
      .replace(/[\x01-\x08\x0B-\x1F\x7F]/g, char => {
        pieces++;
        return `" & (ASCII character ${char.charCodeAt(0)}) & "`;
      });
    return `"${literal}"`;
  });
  const expression = lines.join(' & return & ');
  return lines.length > 1 || pieces > 0 ? `(${expression})` : expression;
}
