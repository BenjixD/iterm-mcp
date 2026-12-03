import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { LOOKUP_DETAIL_HANDLER, escapeAppleScriptLiteral, findSessionLines, notFoundLine, ownSessionId, retryTransient, validateSessionId, withSession } from './ItermScript.js';

const execFilePromise = promisify(execFile);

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

export interface GridSession {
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
   * server runs in; "focused" means that pane wasn't known or couldn't be
   * found, and the focused pane was split instead.
   */
  splitTarget?: 'own' | 'requested' | 'focused';
  /** Why the server's own pane couldn't be used, when splitTarget is "focused". */
  fallbackReason?: string;
}

export interface SessionInfo {
  windowId: string;
  tabIndex: number;
  sessionId: string;
  name: string;
  tty: string;
  isCurrent: boolean;
}

type RunAppleScript = (script: string) => Promise<string>;

const defaultRunner: RunAppleScript = async (script: string) => {
  const { stdout } = await execFilePromise('/usr/bin/osascript', ['-e', script]);
  return stdout;
};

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
      sessionId: explicitId ?? ownSessionId(),
      strict: Boolean(explicitId),
    });
    const stdout = await this.run(script);

    const lines = stdout.trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const [header, ...ids] = lines;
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
        result.fallbackReason = explicitId === undefined && !ownSessionId()
          ? 'This server is not running inside an iTerm pane (no ITERM_SESSION_ID), so the focused pane was split.'
          : `This server's own pane (${ownSessionId()}) was not found, so the focused pane was split instead.${note.slice('fallback:'.length) ? ` Lookup errors: ${note.slice('fallback:'.length)}` : ''}`;
      } else {
        result.splitTarget = explicitId ? 'requested' : 'own';
      }
    }
    return result;
  }

  /**
   * Builds the AppleScript that creates the window/tab and its split panes.
   * Output: first line is the window id, followed by one session id per line
   * in row-major order.
   */
  buildCreateScript(
    location: SessionLocation,
    rows: number,
    columns: number,
    profile?: string,
    current: { sessionId?: string; strict?: boolean } = {}
  ): string {
    const withProfile = profile && profile.trim() !== ''
      ? `with profile "${escapeAppleScriptLiteral(profile)}"`
      : 'with default profile';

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

  /** Lists every session in every iTerm2 window. */
  async listSessions(): Promise<SessionInfo[]> {
    const script = `tell application "iTerm2"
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
      end repeat
    on error errMsg number errNum
      set out to out & "ERR" & sep & "window " & wid & ": " & errMsg & " (" & errNum & ")" & linefeed
    end try
  end repeat
  return out
end tell`;

    const stdout = await retryTransient(() => this.run(script));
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
        results.push({ ok: false, error: (error as Error).message });
      }
    }
    return results;
  }

  /** Closes several sessions concurrently; each succeeds or fails on its own. */
  async closeSessions(sessionIds: string[]): Promise<Array<{ sessionId: string; ok: boolean; error?: string }>> {
    if (!Array.isArray(sessionIds) || sessionIds.length === 0) throw new Error('sessionIds must be a non-empty array');
    const unique = [...new Set(sessionIds.map(String))];
    return Promise.all(unique.map(async sessionId => {
      try {
        await this.closeSession(sessionId);
        return { sessionId, ok: true };
      } catch (error) {
        return { sessionId, ok: false, error: (error as Error).message };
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

  /** Sets the name shown in a pane's title bar / tab. */
  async setSessionName(sessionId: string, name: string): Promise<void> {
    await retryTransient(() => this.run(withSession(validateSessionId(sessionId), `set name to "${escapeAppleScriptLiteral(name)}"`)));
  }
}
