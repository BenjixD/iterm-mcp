/**
 * The AppleScript layer every iTerm module shares: running osascript, building
 * scripts that target a session by id (see findSessionLines for why the walk
 * over windows is careful), reading several panes in one spawn, retrying
 * errors caused by windows moving, and the caller's pane (ownSessionId).
 * Without a session id, scripts act on the current session of the current
 * window.
 */

import { execFile } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { promisify } from 'node:util';
import { recordSpawn } from './Spawns.js';

const execFilePromise = promisify(execFile);

/** Runs an AppleScript and returns what it printed. Replaceable in tests. */
export type RunAppleScript = (script: string) => Promise<string>;

export const defaultRunner: RunAppleScript = async (script: string) => {
  recordSpawn('osascript');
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
 * AppleScript handler that returns the last `n` lines of a pane's text (all of
 * it when it has fewer). Must sit outside the `tell` block. A pane's
 * `contents` includes its scrollback, which runs to hundreds of lines.
 */
const TAIL_HANDLER = `on tailText(txt, n)
  set lineList to paragraphs of txt
  if (count of lineList) <= n then return txt
  set oldDelims to AppleScript's text item delimiters
  set AppleScript's text item delimiters to linefeed
  set res to (items (-n) thru -1 of lineList) as text
  set AppleScript's text item delimiters to oldDelims
  return res
end tailText`;

/** The script for reading one pane: with a tail it needs TAIL_HANDLER in front. */
export function readContentsScript(sessionId: string, tailLines?: number): string {
  if (tailLines === undefined) return withSession(sessionId, 'return contents');
  return `${TAIL_HANDLER}\n${withSession(sessionId, `return my tailText(contents, ${tailCount(tailLines)})`)}`;
}

function tailCount(tailLines: number): number {
  if (!Number.isInteger(tailLines) || tailLines < 1) throw new Error(`tailLines must be a positive integer (got ${tailLines})`);
  return tailLines;
}

/** Separates the fields and the records of readPanesScript's output. Control characters never occur in pane text. */
const FIELD_SEP = '\u001f';
const RECORD_SEP = '\u001e';

type PaneProperty = 'contents' | 'tty';

/**
 * AppleScript that reads several panes in one walk of the windows: one
 * spawn, one pass, and it stops as soon as every pane is found. Prints one
 * record per pane found, "<id> US ok US <text>" or "<id> US error US <message>",
 * then a last "US lookup US <lookup errors>" record, each ended by RS. A pane
 * that can't be read, or isn't found, doesn't fail the others. With
 * `tailLines`, only the last that many lines of each pane come back. With
 * `property` "tty" the text is the pane's tty path instead of its screen.
 */
export function readPanesScript(sessionIds: string[], tailLines?: number, property: PaneProperty = 'contents'): string {
  const ids = [...new Set(sessionIds.map(validateSessionId))];
  const text = tailLines === undefined ? 'paneText' : `(my tailText(paneText, ${tailCount(tailLines)}))`;
  const done = `if (count of found) >= ${ids.length} then exit repeat`;
  return `${TAIL_HANDLER}
tell application "iTerm2"
  set wanted to {${ids.map(id => `"${id}"`).join(', ')}}
  set found to {}
  set lookupErrors to ""
  set out to ""
  set fs to (ASCII character 31)
  set rs to (ASCII character 30)
  set winIds to (get id of windows)
  repeat with wi from 1 to (count of winIds)
    set wid to item wi of winIds
    try
      set w to window id wid
      repeat with ti from 1 to (count of tabs of w)
        set paneIds to (get id of sessions of tab ti of w)
        repeat with si from 1 to (count of paneIds)
          set sid to item si of paneIds
          if wanted contains {sid} then
            set end of found to sid
            try
              set paneText to ""
              tell session si of tab ti of w to set paneText to ${property}
              set out to out & sid & fs & "ok" & fs & ${text} & rs
            on error errMsg number errNum
              set out to out & sid & fs & "error" & fs & errMsg & " (" & errNum & ")" & rs
            end try
          end if
          ${done}
        end repeat
        ${done}
      end repeat
    on error errMsg number errNum
      set lookupErrors to lookupErrors & "window " & wid & ": " & errMsg & " (" & errNum & "); "
    end try
    ${done}
  end repeat
  return out & fs & "lookup" & fs & lookupErrors & rs
end tell`;
}

/** What readPanes found for one pane. */
export type PaneRead = { contents: string } | { error: string };

/** Reads readPanesScript's output into one entry per requested pane id; ids it didn't find get a "not found" error. */
export function parsePaneReads(stdout: string, sessionIds: string[]): Map<string, PaneRead> {
  const reads = new Map<string, PaneRead>();
  let lookupErrors = '';
  for (const record of stdout.split(RECORD_SEP)) {
    const first = record.indexOf(FIELD_SEP);
    const second = record.indexOf(FIELD_SEP, first + 1);
    if (first === -1 || second === -1) continue;
    const id = record.slice(0, first);
    const status = record.slice(first + 1, second);
    const rest = record.slice(second + 1);
    if (status === 'lookup') lookupErrors = rest.trim();
    else reads.set(id, status === 'ok' ? { contents: rest } : { error: rest });
  }
  for (const id of sessionIds) {
    if (!reads.has(id)) reads.set(id, { error: `iTerm session not found: ${id}${lookupErrors ? ` [lookup errors: ${lookupErrors}]` : ''}` });
  }
  return reads;
}

/**
 * Reads several panes with one AppleScript (see readPanesScript). Rejects only
 * if the script itself fails; a pane that can't be read gets an error entry.
 */
export async function readPanes(run: RunAppleScript, sessionIds: string[], tailLines?: number, property: PaneProperty = 'contents'): Promise<Map<string, PaneRead>> {
  const ids = [...new Set(sessionIds.map(validateSessionId))];
  if (ids.length === 0) return new Map();
  const stdout = await retryTransient(() => run(readPanesScript(ids, tailLines, property)));
  return parsePaneReads(stdout, ids);
}

/**
 * Reads of single panes that happen close together share one AppleScript.
 * Several agents being started each poll their own pane every second or so;
 * the polls fall within `windowMs` of each other, so they cost one spawn
 * instead of one per agent. A lone read runs the plain single-pane script.
 */
export class PaneReadBatcher {
  private run: RunAppleScript;
  private windowMs: number;
  private groups = new Map<string, { tailLines?: number; waiters: Map<string, Array<{ resolve: (text: string) => void; reject: (error: Error) => void }>> }>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(run: RunAppleScript, windowMs = 30) {
    this.run = run;
    this.windowMs = windowMs;
  }

  read(sessionId: string, tailLines?: number): Promise<string> {
    const id = validateSessionId(sessionId);
    if (tailLines !== undefined) tailCount(tailLines);
    return new Promise((resolve, reject) => {
      const key = String(tailLines ?? '');
      let group = this.groups.get(key);
      if (!group) this.groups.set(key, group = { tailLines, waiters: new Map() });
      group.waiters.set(id, [...(group.waiters.get(id) ?? []), { resolve, reject }]);
      this.timer ??= setTimeout(() => this.flush(), this.windowMs);
    });
  }

  private flush(): void {
    const groups = [...this.groups.values()];
    this.groups.clear();
    this.timer = undefined;
    for (const { tailLines, waiters } of groups) void this.readGroup(tailLines, waiters);
  }

  private async readGroup(tailLines: number | undefined, waiters: Map<string, Array<{ resolve: (text: string) => void; reject: (error: Error) => void }>>): Promise<void> {
    const ids = [...waiters.keys()];
    const settle = (id: string, outcome: { text: string } | { error: Error }) => {
      for (const w of waiters.get(id) ?? []) 'text' in outcome ? w.resolve(outcome.text) : w.reject(outcome.error);
    };
    try {
      if (ids.length === 1) {
        settle(ids[0], { text: await retryTransient(() => this.run(readContentsScript(ids[0], tailLines))) });
        return;
      }
      for (const [id, read] of await readPanes(this.run, ids, tailLines)) {
        settle(id, 'contents' in read ? { text: read.contents } : { error: new Error(read.error) });
      }
    } catch (error) {
      for (const id of ids) settle(id, { error: error instanceof Error ? error : new Error(String(error)) });
    }
  }
}

/** The tty path of each pane (a PaneRead whose `contents` is the path), with one AppleScript. */
export function readPaneTtys(run: RunAppleScript, sessionIds: string[]): Promise<Map<string, PaneRead>> {
  return readPanes(run, sessionIds, undefined, 'tty');
}

/**
 * AppleScript that types `textExpr` and then presses Return as a separate
 * keystroke. Claude Code treats text that arrives in one burst as a paste, and
 * a newline inside a paste is inserted rather than submitted — so sending the
 * text and its newline together (iTerm's default) sometimes leaves the
 * message sitting unsent in a Claude prompt. Pausing before Return avoids it.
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
