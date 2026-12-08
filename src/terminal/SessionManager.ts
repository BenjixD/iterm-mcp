/**
 * Creates, lists, names and closes iTerm windows, tabs and panes, including
 * the grids of worker panes (sized by layout.ts). Not responsible for typing
 * into or reading panes.
 */

import { LOOKUP_DETAIL_HANDLER, RunAppleScript, conciseError, defaultRunner, escapeAppleScriptLiteral, findSessionLines, notFoundLine, retryTransient, sleep, validateSessionId, withSession } from './applescript.js';
import { callerSessionId } from './caller.js';

import { LayoutPlan, MIN_WORKER_COLUMNS, MIN_WORKER_ROWS, WorkerLayout, planLayout } from './layout.js';

/** Pause after splitting, before reading the new panes' sizes: iTerm resizes them a moment later. */
const SPLIT_SETTLE_SECONDS = 0.2;
/** How often a new window's size is read before giving up on it settling. */
const MAX_WINDOW_SIZE_CHECKS = 8;

export const MAX_ROWS = 3;
export const MAX_COLUMNS = 4;

export type SessionLocation = 'current' | 'window' | 'tab';

export interface CreateSessionOptions {
  location?: SessionLocation;
  rows?: number;
  columns?: number;
  profile?: string;
  /**
   * With location "current": the session to split. Defaults to the session
   * this server runs in (ITERM_SESSION_ID), then to the focused session.
   */
  sessionId?: string;
}

interface GridSession {
  row: number;
  column: number;
  sessionId: string;
  /** True for the pre-existing session that was split (location "current"). */
  isOriginal?: boolean;
}

export interface CreateSessionResult {
  windowId: string;
  location: SessionLocation;
  rows: number;
  columns: number;
  sessions: GridSession[];
  /**
   * With location "current": which pane was split. "own" is the pane this
   * server runs in; "requested" is the pane named by sessionId; "focused"
   * means the pane wasn't known or couldn't be found, and the focused pane
   * was split instead.
   */
  splitTarget?: 'own' | 'requested' | 'focused';
  /** Why the server's own pane couldn't be used, when splitTarget is "focused". */
  fallbackReason?: string;
}

export interface WorkerPanesResult {
  windowId: string;
  layout: WorkerLayout;
  /** The pane that was split ("side" and "bottom"): the orchestrator's own. */
  orchestratorSessionId?: string;
  /** In order. `strip` is the row ("side", "window") or column ("bottom"); `size` is columns x rows. */
  workers: Array<{ sessionId: string; strip: number; index: number; size: string }>;
  /** With addTo: the worker pane that was split to make room. */
  addedTo?: string;
  /** False when even the best layout leaves workers smaller than MIN_WORKER_COLUMNS x MIN_WORKER_ROWS. */
  readable: boolean;
}

export interface SessionInfo {
  windowId: string;
  tabIndex: number;
  sessionId: string;
  name: string;
  tty: string;
  isCurrent: boolean;
}

/** Worker panes from script output lines of the form "id|strip|index|columnsxrows". */
function parseWorkerCells(cells: string[]): WorkerPanesResult['workers'] {
  return cells.map(cell => {
    const [sessionId, strip, index, size] = cell.split('|');
    return { sessionId, strip: Number(strip), index: Number(index), size };
  });
}

/** The AppleScript clause that picks the profile for a new window, tab or split. */
function profileClause(profile?: string): string {
  return profile && profile.trim() !== '' ? `with profile "${escapeAppleScriptLiteral(profile)}"` : 'with default profile';
}

/** The non-empty, trimmed lines of a script's output. */
function outputLines(stdout: string): string[] {
  return stdout.trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
}

/**
 * Lists every pane as "ROW<tab>window<tab>tab<tab>id<tab>name<tab>tty<tab>isCurrent" lines, and
 * every window, tab or pane it fails to read as an "ERR<tab>message" line, so one broken window
 * doesn't hide the rest. Windows are read by unique id, tabs and panes by position inside each
 * window (see findSessionLines).
 */
const LIST_SESSIONS_SCRIPT = `tell application "iTerm2"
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
              set out to out & "ROW" & sep & wid & sep & ti & sep & sid & sep & (item si of paneNames) & sep & (item si of paneTtys) & sep & isCur & linefeed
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
              set out to out & "ROW" & sep & wid & sep & ti & sep & sid & sep & (name of s) & sep & (tty of s) & sep & isCur & linefeed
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

function validateDimension(name: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max} (got ${value})`);
  }
  return value;
}

/**
 * Creates, lists and closes iTerm2 sessions (windows, tabs and split panes).
 */
export default class SessionManager {
  private run: RunAppleScript;
  /** Errors from panes that couldn't be read by the last listSessions call. */
  lastListErrors: string[] = [];
  /** Delay between size checks while a new window settles (tests set it to 0). */
  settlePollMs = 250;

  constructor(runner?: RunAppleScript) {
    this.run = runner || defaultRunner;
  }

  /**
   * Creates a new window (or tab in the current window) and divides it into a
   * grid of `rows` x `columns` panes (max 3 x 4).
   */
  async createSession(options: CreateSessionOptions = {}): Promise<CreateSessionResult> {
    const location: SessionLocation = options.location ?? 'current';
    if (location !== 'current' && location !== 'window' && location !== 'tab') {
      throw new Error(`location must be "current", "window" or "tab" (got ${location})`);
    }
    const explicitId = options.sessionId ? validateSessionId(options.sessionId) : undefined;
    if (explicitId && location !== 'current') {
      throw new Error('sessionId can only be used with location "current"');
    }
    const rows = validateDimension('rows', options.rows ?? 1, MAX_ROWS);
    const columns = validateDimension('columns', options.columns ?? 1, MAX_COLUMNS);

    const script = this.buildCreateScript(location, rows, columns, options.profile, {
      sessionId: explicitId ?? callerSessionId(),
      strict: Boolean(explicitId),
    });
    const stdout = await this.run(script);

    const [header, ...ids] = outputLines(stdout);
    const [windowId, note = ''] = (header ?? '').split('|');
    if (!windowId || ids.length !== rows * columns) {
      throw new Error(`Unexpected response from iTerm2 while creating sessions: ${stdout}`);
    }

    const sessions: GridSession[] = ids.map((sessionId, i) => ({
      row: Math.floor(i / columns),
      column: i % columns,
      sessionId,
      ...(location === 'current' && i === 0 ? { isOriginal: true } : {}),
    }));

    const result: CreateSessionResult = { windowId, location, rows, columns, sessions };
    if (location === 'current') {
      if (note.startsWith('fallback')) {
        result.splitTarget = 'focused';
        result.fallbackReason = explicitId === undefined && !callerSessionId()
          ? 'This server is not running inside an iTerm pane (no ITERM_SESSION_ID), so the focused pane was split.'
          : `This server's own pane (${callerSessionId()}) was not found, so the focused pane was split instead.${note.slice('fallback:'.length) ? ` Lookup errors: ${note.slice('fallback:'.length)}` : ''}`;
      } else {
        result.splitTarget = explicitId ? 'requested' : 'own';
      }
    }
    return result;
  }

  /**
   * Builds the AppleScript that creates the window/tab and its split panes.
   * Output: first line is "<window id>|<note>" (the note is "fallback:..." when
   * the pane to split wasn't found and the focused one was split; otherwise
   * empty), followed by one session id per line in row-major order.
   */
  buildCreateScript(
    location: SessionLocation,
    rows: number,
    columns: number,
    profile?: string,
    current: { sessionId?: string; strict?: boolean } = {}
  ): string {
    const withProfile = profileClause(profile);

    const name = (r: number, c: number) => `s_${r}_${c}`;
    const lines: string[] = [];

    if (location === 'current') {
      // Split an existing session in place; it stays the top-left pane.
      lines.push(`set ${name(0, 0)} to missing value`);
      lines.push(`set lookupErrors to ""`);
      if (current.sessionId) {
        lines.push(...findSessionLines(current.sessionId, name(0, 0), 'targetWindow'));
      }
      if (current.sessionId && current.strict) {
        lines.push(notFoundLine(current.sessionId, name(0, 0)));
      } else {
        // Say so in the output when falling back, rather than silently
        // splitting whichever pane has focus.
        lines.push(`if ${name(0, 0)} is missing value then`);
        lines.push(`  if (count of windows) is 0 then error "No iTerm window is open to split"`);
        lines.push(`  set fallbackNote to "fallback:" & lookupErrors`);
        lines.push(`  set targetWindow to current window`);
        lines.push(`  set ${name(0, 0)} to current session of targetWindow`);
        lines.push(`end if`);
      }
    } else if (location === 'window') {
      lines.push(`set targetWindow to (create window ${withProfile})`);
      lines.push(`set ${name(0, 0)} to current session of targetWindow`);
    } else {
      lines.push(`if (count of windows) is 0 then`);
      lines.push(`  set targetWindow to (create window ${withProfile})`);
      lines.push(`  set ${name(0, 0)} to current session of targetWindow`);
      lines.push(`else`);
      lines.push(`  set targetWindow to current window`);
      lines.push(`  tell targetWindow to set newTab to (create tab ${withProfile})`);
      lines.push(`  set ${name(0, 0)} to current session of newTab`);
      lines.push(`end if`);
    }

    // iTerm halves a pane on every split. Bisecting recursively keeps the panes
    // as even as possible (exactly even for 1, 2 and 4; 1/4,1/4,1/2 for 3).
    const bisect = (from: number, to: number, split: (src: number, dst: number) => void) => {
      if (to <= from) return;
      const mid = from + Math.ceil((to - from + 1) / 2);
      split(from, mid);
      bisect(from, mid - 1, split);
      bisect(mid, to, split);
    };

    // 1. Columns across the top row (vertical dividers).
    bisect(0, columns - 1, (src, dst) => {
      lines.push(`tell ${name(0, src)} to set ${name(0, dst)} to (split vertically ${withProfile})`);
    });

    // 2. Rows within each column (horizontal dividers).
    for (let c = 0; c < columns; c++) {
      bisect(0, rows - 1, (src, dst) => {
        lines.push(`tell ${name(src, c)} to set ${name(dst, c)} to (split horizontally ${withProfile})`);
      });
    }

    // Focus the top-left pane so un-targeted tools act on it.
    lines.push(`tell ${name(0, 0)} to select`);

    const outputParts = ['((id of targetWindow) as string) & "|" & fallbackNote'];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < columns; c++) {
        outputParts.push(`(id of ${name(r, c)})`);
      }
    }
    lines.push(`return ${outputParts.join(' & linefeed & ')}`);

    return `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
  ${location === 'current' ? '' : 'activate'}
  set fallbackNote to ""
  ${lines.join('\n  ')}
end tell`;
  }

  /** A pane's size in characters: the given one, else this server's own, else the focused one. */
  async paneSize(sessionId?: string): Promise<{ sessionId: string; columns: number; rows: number }> {
    const id = sessionId ? validateSessionId(sessionId) : callerSessionId();
    const script = `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
  set targetSession to missing value
  set lookupErrors to ""
  ${id ? findSessionLines(id).join('\n  ') : ''}
  ${id && sessionId ? notFoundLine(id) : ''}
  if targetSession is missing value then set targetSession to current session of current window
  return (id of targetSession) & "|" & (columns of targetSession) & "|" & (rows of targetSession)
end tell`;
    const [sid, columns, rows] = (await retryTransient(() => this.run(script))).trim().split('|');
    return { sessionId: sid, columns: Number(columns), rows: Number(rows) };
  }

  /**
   * Opens `workers` panes for agent workers, grouped together, sized from the
   * orchestrator pane (see planLayout). "side" and "bottom" split the
   * orchestrator's pane once and keep it as the larger part; "window" opens
   * a new window.
   */
  async createWorkerPanes(options: { workers: number; layout?: WorkerLayout | 'auto'; sessionId?: string; addTo?: string; profile?: string }): Promise<WorkerPanesResult> {
    if (options.addTo) return this.addWorkerPanes(options.addTo, options.workers, options.profile);
    const target = await this.paneSize(options.sessionId);
    const prefer = options.layout && options.layout !== 'auto' ? options.layout : undefined;
    const plan = planLayout(options.workers, target.columns, target.rows, prefer);
    return this.createFromPlan(plan, target.sessionId, options.profile);
  }

  /**
   * Adds workers to an existing group by splitting one of its panes, so the
   * orchestrator's pane isn't split again. iTerm shares space equally among
   * siblings, so the group rebalances. Stacks when the panes stay tall
   * enough, else goes side by side, else opens a new window.
   */
  private async addWorkerPanes(addTo: string, workers: number, profile?: string): Promise<WorkerPanesResult> {
    const target = await this.paneSize(addTo);
    const n = workers + 1;
    const stack = Math.floor((target.rows - workers) / n) >= MIN_WORKER_ROWS;
    const beside = Math.floor((target.columns - workers) / n) >= MIN_WORKER_COLUMNS;
    if (!stack && !beside) {
      const plan = planLayout(workers, target.columns, target.rows, 'window');
      return this.createFromPlan(plan, target.sessionId, profile);
    }
    const layout: WorkerLayout = stack ? 'side' : 'bottom';
    const withProfile = profileClause(profile);
    const split = stack ? 'split horizontally' : 'split vertically';
    const lines = [`set lookupErrors to ""`, ...findSessionLines(validateSessionId(target.sessionId), 'c_0', 'targetWindow'), notFoundLine(target.sessionId, 'c_0')];
    for (let i = 1; i <= workers; i++) lines.push(`tell c_${i - 1} to set c_${i} to (${split} ${withProfile})`);
    lines.push(`delay ${SPLIT_SETTLE_SECONDS}`);
    const out = [`((id of targetWindow) as string) & "|"`];
    for (let i = 1; i <= workers; i++) out.push(`(id of c_${i}) & "|0|${i}|" & (columns of c_${i}) & "x" & (rows of c_${i})`);
    lines.push(`return ${out.join(' & linefeed & ')}`);
    const stdout = await this.run(`${LOOKUP_DETAIL_HANDLER}\ntell application "iTerm2"\n  ${lines.join('\n  ')}\nend tell`);
    const [header, ...cells] = outputLines(stdout);
    return { windowId: (header ?? '').split('|')[0], layout, workers: parseWorkerCells(cells), readable: true, addedTo: target.sessionId };
  }

  /**
   * Opens a new window and returns its pane once its size has settled: a new
   * window reports a default size for a moment before iTerm sizes it.
   */
  private async openWindow(profile?: string): Promise<{ sessionId: string; columns: number; rows: number }> {
    const sessionId = (await this.run(`tell application "iTerm2"\n  activate\n  set w to (create window ${profileClause(profile)})\n  return id of current session of w\nend tell`)).trim();
    let last = await this.paneSize(sessionId);
    for (let check = 0; check < MAX_WINDOW_SIZE_CHECKS; check++) {
      await sleep(this.settlePollMs);
      const now = await this.paneSize(sessionId);
      if (now.columns === last.columns && now.rows === last.rows && check > 0) return now;
      last = now;
    }
    return last;
  }

  private async createFromPlan(plan: LayoutPlan, orchestratorId: string, profile?: string): Promise<WorkerPanesResult> {
    if (plan.layout === 'window') {
      // Plan inside the real window, which may be much bigger than the pane we came from.
      const count = plan.strips.reduce((a, b) => a + b, 0);
      const win = await this.openWindow(profile);
      plan = planLayout(count, win.columns, win.rows, 'window');
      orchestratorId = win.sessionId;
    }
    const stdout = await this.run(this.buildWorkerScript(plan, orchestratorId, profile));
    const [header, ...cells] = outputLines(stdout);
    const [windowId, orchestrator] = (header ?? '').split('|');
    const count = plan.strips.reduce((a, b) => a + b, 0);
    if (!windowId || cells.length !== count) {
      throw new Error(`Unexpected response from iTerm2 while creating worker panes: ${stdout}`);
    }
    return {
      windowId,
      layout: plan.layout,
      ...(plan.layout !== 'window' ? { orchestratorSessionId: orchestrator } : {}),
      workers: parseWorkerCells(cells),
      readable: plan.readable,
    };
  }

  private buildWorkerScript(plan: LayoutPlan, orchestratorId: string, profile?: string): string {
    const withProfile = profileClause(profile);
    const byRows = plan.layout !== 'bottom';
    const stripSplit = byRows ? 'split horizontally' : 'split vertically';
    const cellSplit = byRows ? 'split vertically' : 'split horizontally';
    const lines: string[] = [];
    // In a "window" plan, orchestratorId is the new window's first pane (see createFromPlan): fill that window.
    const first = plan.layout === 'window' ? 'c_0_0' : 'orch';
    lines.push(`set lookupErrors to ""`);
    lines.push(...findSessionLines(validateSessionId(orchestratorId), first, 'targetWindow'));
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

  /** Lists every session in every iTerm2 window. */
  async listSessions(): Promise<SessionInfo[]> {
    const stdout = await retryTransient(() => this.run(LIST_SESSIONS_SCRIPT));
    const all = stdout.split(/\r?\n/).filter(line => line.trim() !== '');
    const errors = all.filter(l => l.startsWith('ERR\t')).map(l => l.slice(4));
    const rows = all.filter(l => l.startsWith('ROW\t')).map(l => l.slice(4));
    // An empty list with errors is a failure, not "no sessions".
    if (rows.length === 0 && errors.length > 0) {
      throw new Error(`Could not list iTerm sessions: ${errors.join('; ')}`);
    }
    this.lastListErrors = errors;
    return rows
      .map(line => {
        const [windowId, tabIndex, sessionId, name, tty, isCurrent] = line.split('\t');
        return {
          windowId,
          tabIndex: Number(tabIndex),
          sessionId,
          name: name ?? '',
          tty: tty ?? '',
          isCurrent: isCurrent?.trim() === 'true',
        };
      });
  }

  /**
   * Creates several grids in one call. They run one after another, because
   * "tab" and "current" depend on which window is current, and creating a
   * window changes that.
   */
  async createSessions(layouts: CreateSessionOptions[]): Promise<Array<{ ok: true; result: CreateSessionResult } | { ok: false; error: string }>> {
    if (!Array.isArray(layouts) || layouts.length === 0) throw new Error('layouts must be a non-empty array');
    const results: Array<{ ok: true; result: CreateSessionResult } | { ok: false; error: string }> = [];
    for (const layout of layouts) {
      try {
        results.push({ ok: true, result: await this.createSession(layout) });
      } catch (error) {
        results.push({ ok: false, error: conciseError(error) });
      }
    }
    return results;
  }

  /** Closes several sessions concurrently; each succeeds or fails on its own. */
  async closeSessions(sessionIds: string[]): Promise<Array<{ sessionId: string; ok: boolean; alreadyClosed?: boolean; error?: string }>> {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) throw new Error('sessionIds must be a non-empty array');
    const unique = [...new Set(sessionIds.map(String))];
    return Promise.all(unique.map(async sessionId => {
      try {
        await this.closeSession(sessionId);
        return { sessionId, ok: true };
      } catch (error) {
        // Already gone (the agent exited, or the user closed it): that is what the caller wanted.
        if (/iTerm session not found/.test(String((error as Error)?.message))) return { sessionId, ok: true, alreadyClosed: true };
        return { sessionId, ok: false, error: conciseError(error) };
      }
    }));
  }

  /** Closes a single session (pane) by id. */
  async closeSession(sessionId: string): Promise<void> {
    const id = validateSessionId(sessionId);
    const script = `${LOOKUP_DETAIL_HANDLER}
tell application "iTerm2"
  ${findSessionLines(id).join('\n  ')}
  ${notFoundLine(id)}
  close targetSession
end tell`;
    await retryTransient(() => this.run(script));
  }

  /** Sets the title shown in a pane's title bar and tab. */
  async renamePane(sessionId: string, title: string): Promise<void> {
    await retryTransient(() => this.run(withSession(validateSessionId(sessionId), `set name to "${escapeAppleScriptLiteral(title)}"`)));
  }
}
