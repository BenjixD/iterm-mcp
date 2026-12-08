/** Reading pane text (and ttys): several panes in one AppleScript, and single reads that arrive close together batched. */

import { RunAppleScript, retryTransient, validateSessionId, withSession } from './applescript.js';

/**
 * AppleScript handler returning the last `n` lines of a pane's text. Must sit
 * outside the `tell` block. A pane's `contents` includes hundreds of lines of scrollback.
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
        set sessionIds to (get id of sessions of tab ti of w)
        repeat with si from 1 to (count of sessionIds)
          set sid to item si of sessionIds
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

/** How long a read waits for others to join its batch. */
const DEFAULT_BATCH_WINDOW_MS = 30;

/** Who is waiting for each pane's text. */
type Waiters = Map<string, Array<{ resolve: (text: string) => void; reject: (error: Error) => void }>>;

/**
 * Reads of single panes that happen close together share one AppleScript.
 * Several agents being started each poll their own pane every second or so;
 * the polls fall within `windowMs` of each other, so they cost one spawn
 * instead of one per agent. A lone read runs the plain single-pane script.
 */
export class PaneReadBatcher {
  private run: RunAppleScript;
  private windowMs: number;
  private groups = new Map<string, { tailLines?: number; waiters: Waiters }>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(run: RunAppleScript, windowMs = DEFAULT_BATCH_WINDOW_MS) {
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

  private async readGroup(tailLines: number | undefined, waiters: Waiters): Promise<void> {
    const ids = [...waiters.keys()];
    const settle = (id: string, outcome: { text: string } | { error: Error }) => {
      for (const waiter of waiters.get(id) ?? []) {
        if ('text' in outcome) waiter.resolve(outcome.text);
        else waiter.reject(outcome.error);
      }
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
