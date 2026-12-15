/** Reading pane text: several panes in one AppleScript. */

import { RunAppleScript, retryTransient, validateSessionId } from './applescript.js';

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

function tailCount(tailLines: number): number {
  if (!Number.isInteger(tailLines) || tailLines < 1) throw new Error(`tailLines must be a positive integer (got ${tailLines})`);
  return tailLines;
}

/** Separates the fields and the records of readPanesScript's output. Control characters never occur in pane text. */
const FIELD_SEP = '\u001f';
const RECORD_SEP = '\u001e';

/**
 * AppleScript that reads several panes in one walk of the windows: one
 * spawn, one pass, and it stops as soon as every pane is found. Prints one
 * record per pane found, "<id> US ok US <text>" or "<id> US error US <message>",
 * then a last "US lookup US <lookup errors>" record, each ended by RS. A pane
 * that can't be read, or isn't found, doesn't fail the others. With
 * `tailLines`, only the last that many lines of each pane come back.
 */
export function readPanesScript(sessionIds: string[], tailLines?: number): string {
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
              tell session si of tab ti of w to set paneText to contents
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
export async function readPanes(run: RunAppleScript, sessionIds: string[], tailLines?: number): Promise<Map<string, PaneRead>> {
  const ids = [...new Set(sessionIds.map(validateSessionId))];
  if (ids.length === 0) return new Map();
  const stdout = await retryTransient(() => run(readPanesScript(ids, tailLines)));
  return parsePaneReads(stdout, ids);
}
