/**
 * The AppleScript behind SessionManager, and the parsers for what it prints.
 * Pure text in, text out: nothing here runs a script.
 */

import { LOOKUP_DETAIL_HANDLER, escapeAppleScriptLiteral, findSessionLines, notFoundLine, textExpression, withSession } from './applescript.js';
import type { LayoutPlan } from './layout.js';

/** Pause after splitting, before reading the new panes' sizes: iTerm resizes them a moment later. */
const SPLIT_SETTLE_SECONDS = 0.2;

export type SessionLocation = 'current' | 'window' | 'tab';

/** Worker panes from script output lines of the form "id|strip|index|columnsxrows". */
export interface WorkerCell {
  sessionId: string;
  /** The row ("side", "window") or column ("bottom") the pane is in. */
  strip: number;
  index: number;
  /** "<columns>x<rows>" */
  size: string;
}

export function parseWorkerCells(cells: string[]): WorkerCell[] {
  return cells.map(cell => {
    const [sessionId, strip, index, size] = cell.split('|');
    return { sessionId, strip: Number(strip), index: Number(index), size };
  });
}

/** The non-empty, trimmed lines of a script's output. */
export function outputLines(stdout: string): string[] {
  return stdout.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

/** The AppleScript clause that picks the profile for a new window, tab or split. */
function profileClause(profile?: string): string {
  return profile && profile.trim() !== '' ? `with profile "${escapeAppleScriptLiteral(profile)}"` : 'with default profile';
}

/** The iTerm user variable that holds a pane's group (see PaneGroups). Survives an iterm-mcp restart, goes when the pane does. */
const GROUP_VARIABLE = 'user.itermMcpGroup';

/** Lines that leave the pane's group, "" when it has none, in `grp`. */
const readGroupLines = (pane: string) => [
  `set grp to ""`,
  `try`,
  `  tell ${pane} to set grp to (variable named "${GROUP_VARIABLE}")`,
  `end try`,
  `if grp is missing value then set grp to ""`,
];

/**
 * Lists every pane as "ROW<tab>window<tab>tab<tab>id<tab>name<tab>tty<tab>isCurrent" lines
 * (with `groups`, plus "<tab>group", empty for a pane in none; reading it costs one more Apple
 * event per pane), and every window, tab or pane it fails to read as an "ERR<tab>message" line,
 * so one broken window doesn't hide the rest. Windows are read by unique id, tabs and panes by
 * position inside each window (see findSessionLines).
 */
export function listSessionsScript(groups = false): string {
  const row = (id: string, name: string, tty: string) =>
    `set out to out & "ROW" & sep & wid & sep & ti & sep & ${id} & sep & ${name} & sep & ${tty} & sep & isCur${groups ? ' & sep & grp' : ''} & linefeed`;
  return `tell application "iTerm2"
  set sep to (ASCII character 9)
  set currentId to ""
  try
    set currentId to id of current session of current window
  end try
  set out to ""
  -- Windows by unique id, read once; tabs and panes by position inside each
  -- window (see findSessionLines). Errors are reported, not swallowed.
  set winIds to (get id of windows)
  repeat with wi from 1 to (count of winIds)
    set wid to item wi of winIds
    try
      set w to window id wid
      repeat with ti from 1 to (count of tabs of w)
        -- One Apple event per property and tab, not per pane; if that fails,
        -- fall back to reading the panes of this tab one at a time.
        set bulk to false
        try
          set sessionIds to (get id of sessions of tab ti of w)
          set paneNames to (get name of sessions of tab ti of w)
          set paneTtys to (get tty of sessions of tab ti of w)
          set bulk to ((count of paneNames) is (count of sessionIds)) and ((count of paneTtys) is (count of sessionIds))
        end try
        if bulk then
          repeat with si from 1 to (count of sessionIds)
            try
              set sid to item si of sessionIds
              set isCur to "false"
              if sid is currentId then set isCur to "true"
              ${groups ? readGroupLines('(session si of tab ti of w)').join('\n              ') : ''}
              ${row('sid', '(item si of paneNames)', '(item si of paneTtys)')}
            on error errMsg number errNum
              set out to out & "ERR" & sep & "window " & wid & " tab " & ti & " pane " & si & ": " & errMsg & " (" & errNum & ")" & linefeed
            end try
          end repeat
        else
          repeat with si from 1 to (count of sessions of tab ti of w)
            try
              set s to session si of tab ti of w
              set sid to id of s
              set isCur to "false"
              if sid is currentId then set isCur to "true"
              ${groups ? readGroupLines('s').join('\n              ') : ''}
              ${row('sid', '(name of s)', '(tty of s)')}
            on error errMsg number errNum
              set out to out & "ERR" & sep & "window " & wid & " tab " & ti & " pane " & si & ": " & errMsg & " (" & errNum & ")" & linefeed
            end try
          end repeat
        end if
      end repeat
    on error errMsg number errNum
      set out to out & "ERR" & sep & "window " & wid & ": " & errMsg & " (" & errNum & ")" & linefeed
    end try
  end repeat
  return out
end tell`;
}

/** Name of the AppleScript variable holding the pane at (row, column) of a grid. */
const gridPane = (row: number, column: number) => `s_${row}_${column}`;

/** Lines that leave the grid's top-left pane in `gridPane(0, 0)` and its window in `targetWindow`. */
function openFirstPaneLines(location: SessionLocation, withProfile: string, current: { sessionId?: string; strict?: boolean }): string[] {
  const first = gridPane(0, 0);
  if (location === 'window') {
    return [`set targetWindow to (create window ${withProfile})`, `set ${first} to current session of targetWindow`];
  }
  if (location === 'tab') {
    return [
      `if (count of windows) is 0 then`,
      `  set targetWindow to (create window ${withProfile})`,
      `  set ${first} to current session of targetWindow`,
      `else`,
      `  set targetWindow to current window`,
      `  tell targetWindow to set newTab to (create tab ${withProfile})`,
      `  set ${first} to current session of newTab`,
      `end if`,
    ];
  }
  // Split an existing session in place; it stays the top-left pane.
  const lines = [`set ${first} to missing value`, `set lookupErrors to ""`];
  if (current.sessionId) lines.push(...findSessionLines(current.sessionId, first, 'targetWindow'));
  if (current.sessionId && current.strict) {
    lines.push(notFoundLine(current.sessionId, first));
  } else {
    // Say so in the output when falling back, rather than silently splitting whichever pane has focus.
    lines.push(
      `if ${first} is missing value then`,
      `  if (count of windows) is 0 then error "No iTerm window is open to split"`,
      `  set fallbackNote to "fallback:" & lookupErrors`,
      `  set targetWindow to current window`,
      `  set ${first} to current session of targetWindow`,
      `end if`,
    );
  }
  return lines;
}

/**
 * iTerm halves a pane on every split. Bisecting recursively keeps the panes as
 * even as possible (exactly even for 1, 2 and 4; 1/4, 1/4, 1/2 for 3).
 */
function bisect(from: number, to: number, split: (source: number, destination: number) => void): void {
  if (to <= from) return;
  const middle = from + Math.ceil((to - from + 1) / 2);
  split(from, middle);
  bisect(from, middle - 1, split);
  bisect(middle, to, split);
}

/** Lines that split the top-left pane into `columns` across the top, then each column into `rows`. */
function splitGridLines(rows: number, columns: number, withProfile: string): string[] {
  const lines: string[] = [];
  bisect(0, columns - 1, (source, destination) => {
    lines.push(`tell ${gridPane(0, source)} to set ${gridPane(0, destination)} to (split vertically ${withProfile})`);
  });
  for (let column = 0; column < columns; column++) {
    bisect(0, rows - 1, (source, destination) => {
      lines.push(`tell ${gridPane(source, column)} to set ${gridPane(destination, column)} to (split horizontally ${withProfile})`);
    });
  }
  return lines;
}

/**
 * The AppleScript that creates a window or tab (or splits a pane) into a grid of panes.
 * Output: first line is "<window id>|<note>" (the note is "fallback:..." when
 * the pane to split wasn't found and the focused one was split; otherwise
 * empty), followed by one session id per line in row-major order.
 */
export function createGridScript(
  location: SessionLocation,
  rows: number,
  columns: number,
  profile?: string,
  current: { sessionId?: string; strict?: boolean } = {}
): string {
  const withProfile = profileClause(profile);
  const paneIds = ['((id of targetWindow) as string) & "|" & fallbackNote'];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) paneIds.push(`(id of ${gridPane(row, column)})`);
  }
  const lines = [
    ...openFirstPaneLines(location, withProfile, current),
    ...splitGridLines(rows, columns, withProfile),
    // Focus the top-left pane so un-targeted tools act on it.
    `tell ${gridPane(0, 0)} to select`,
    `return ${paneIds.join(' & linefeed & ')}`,
  ];
  return `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
  ${location === 'current' ? '' : 'activate'}
  set fallbackNote to ""
  ${lines.join('\n  ')}
end tell`;
}

/**
 * The AppleScript that splits `orchestratorId` (or, for a "window" plan, the new window's first
 * pane) into the plan's strips and cells. Prints "<window id>|<orchestrator id>", then one
 * "<id>|<strip>|<index>|<columns>x<rows>" line per worker pane.
 */
export function createWorkersScript(plan: LayoutPlan, orchestratorId: string, profile?: string): string {
  const withProfile = profileClause(profile);
  const byRows = plan.layout !== 'bottom';
  const stripSplit = byRows ? 'split horizontally' : 'split vertically';
  const cellSplit = byRows ? 'split vertically' : 'split horizontally';
  const lines: string[] = [];
  // In a "window" plan, orchestratorId is the new window's first pane (see createFromPlan): fill that window.
  const first = plan.layout === 'window' ? 'c_0_0' : 'orch';
  lines.push(`set lookupErrors to ""`);
  lines.push(...findSessionLines(orchestratorId, first, 'targetWindow'));
  lines.push(notFoundLine(orchestratorId, first));
  if (plan.layout !== 'window') {
    lines.push(`tell orch to set c_0_0 to (${plan.layout === 'side' ? 'split vertically' : 'split horizontally'} ${withProfile})`);
  }
  // Strips first, each split from the previous one so they stay in order;
  // then the cells within each strip.
  for (let s = 1; s < plan.strips.length; s++) {
    lines.push(`tell c_${s - 1}_0 to set c_${s}_0 to (${stripSplit} ${withProfile})`);
  }
  plan.strips.forEach((count, s) => {
    for (let i = 1; i < count; i++) lines.push(`tell c_${s}_${i - 1} to set c_${s}_${i} to (${cellSplit} ${withProfile})`);
  });
  if (plan.layout !== 'window') lines.push(`tell orch to select`);
  lines.push(`delay ${SPLIT_SETTLE_SECONDS}`);
  const out = [`((id of targetWindow) as string) & "|" & ${plan.layout === 'window' ? '""' : '(id of orch)'}`];
  plan.strips.forEach((count, s) => {
    for (let i = 0; i < count; i++) {
      out.push(`(id of c_${s}_${i}) & "|${s}|${i}|" & (columns of c_${s}_${i}) & "x" & (rows of c_${s}_${i})`);
    }
  });
  lines.push(`return ${out.join(' & linefeed & ')}`);
  return `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
${plan.layout === 'window' ? 'activate' : ''}
${lines.join('\n  ')}
end tell`;
}

/**
 * Prints "<id>|<columns>|<rows>" of the pane `sessionId`. Without one it uses
 * the focused pane; with `mustExist` a missing pane is an error instead.
 */
export function paneSizeScript(sessionId: string | undefined, mustExist: boolean): string {
  return `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
  set targetSession to missing value
  set lookupErrors to ""
  ${sessionId ? findSessionLines(sessionId).join('\n  ') : ''}
  ${sessionId && mustExist ? notFoundLine(sessionId) : ''}
  if targetSession is missing value then set targetSession to current session of current window
  return (id of targetSession) & "|" & (columns of targetSession) & "|" & (rows of targetSession)
end tell`;
}

/**
 * Opens a window and prints its first pane's id. With `likeSessionId` the
 * window gets the size of that pane's window instead of the profile's default
 * (best effort: if it can't be read or set, the default stays).
 */
export function newWindowScript(profile?: string, likeSessionId?: string): string {
  const read = likeSessionId
    ? `set likeBounds to missing value
  try
    ${findSessionLines(likeSessionId, 'likeSession', 'likeWindow').join('\n    ')}
    if likeWindow is not missing value then set likeBounds to bounds of likeWindow
  end try
  `
    : '';
  const apply = likeSessionId
    ? `
  try
    if likeBounds is not missing value then set bounds of w to likeBounds
  end try`
    : '';
  return `tell application "iTerm2"
  activate
  ${read}set w to (create window ${profileClause(profile)})${apply}
  return id of current session of w
end tell`;
}

/**
 * Splits pane `targetSessionId` repeatedly into `workers` more panes (stacked, or side by side),
 * and prints "<window id>|" then one "<id>|0|<n>|<columns>x<rows>" line per new pane.
 */
export function addWorkersScript(targetSessionId: string, workers: number, stacked: boolean, profile?: string): string {
  const split = stacked ? 'split horizontally' : 'split vertically';
  const lines = [`set lookupErrors to ""`, ...findSessionLines(targetSessionId, 'c_0', 'targetWindow'), notFoundLine(targetSessionId, 'c_0')];
  for (let i = 1; i <= workers; i++) lines.push(`tell c_${i - 1} to set c_${i} to (${split} ${profileClause(profile)})`);
  lines.push(`delay ${SPLIT_SETTLE_SECONDS}`);
  const output = [`((id of targetWindow) as string) & "|"`];
  for (let i = 1; i <= workers; i++) output.push(`(id of c_${i}) & "|0|${i}|" & (columns of c_${i}) & "x" & (rows of c_${i})`);
  lines.push(`return ${output.join(' & linefeed & ')}`);
  return `${LOOKUP_DETAIL_HANDLER}\ntell application "iTerm2"\n  ${lines.join('\n  ')}\nend tell`;
}

export function closePaneScript(sessionId: string): string {
  return `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
  ${findSessionLines(sessionId).join('\n  ')}
  ${notFoundLine(sessionId)}
  close targetSession
end tell`;
}


/**
 * Brings the window and the tab that hold the pane to the front and selects the pane: iTerm itself is activated, the window
 * raised, the tab selected, then the pane (the one that gets the keyboard if the tab is split).
 */
export function focusPaneScript(sessionId: string): string {
  return `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
  ${findSessionLines(sessionId, 'targetSession', 'targetWindow', 'targetTab').join('\n  ')}
  ${notFoundLine(sessionId)}
  activate
  select targetWindow
  select targetTab
  select targetSession
end tell`;
}

/**
 * Puts a new pane to use: sets its group variable, and its title (a shell has none until
 * a program sets one, so with a command the title goes in front of it as an escape
 * sequence), then types `commandLine` (one line for the pane's shell) and presses Return.
 */
export function startPaneScript(sessionId: string, options: { group?: string; title?: string; commandLine?: string }): string {
  const lines: string[] = [];
  if (options.group) lines.push(`set variable named "${GROUP_VARIABLE}" to "${escapeAppleScriptLiteral(options.group)}"`);
  if (options.title && !options.commandLine) lines.push(`set name to "${escapeAppleScriptLiteral(options.title)}"`);
  if (options.commandLine) lines.push(`write text ${textExpression(options.commandLine)}`);
  return withSession(sessionId, lines.join('\n    '));
}

/** Closes a window and every pane in it. `windowId` is the number list_sessions shows. */
export function closeWindowScript(windowId: string): string {
  if (!/^\d+$/.test(windowId)) throw new Error(`Invalid window id: ${windowId}`);
  return `tell application "iTerm2"
  close window id ${windowId}
end tell`;
}
