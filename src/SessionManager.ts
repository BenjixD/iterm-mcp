import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { escapeAppleScriptLiteral, ownSessionId, validateSessionId, withSession } from './ItermScript.js';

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
    const [windowId, ...ids] = lines;
    if (!windowId || ids.length !== rows * columns) {
      throw new Error(`Unexpected response from iTerm2 while creating sessions: ${stdout}`);
    }

    const sessions: GridSession[] = ids.map((sessionId, i) => ({
      row: Math.floor(i / columns),
      column: i % columns,
      sessionId,
      ...(location === 'current' && i === 0 ? { isOriginal: true } : {}),
    }));

    return { windowId, location, rows, columns, sessions };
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
      // `contents of` dereferences the loop item so the reference doesn't
      // drift to another pane once the tab's session list changes.
      lines.push(`set ${name(0, 0)} to missing value`);
      if (current.sessionId) {
        const id = validateSessionId(current.sessionId);
        lines.push(`repeat with w in windows`);
        lines.push(`  repeat with t in tabs of w`);
        lines.push(`    repeat with s in sessions of t`);
        lines.push(`      if (id of s) is "${id}" then`);
        lines.push(`        set targetWindow to contents of w`);
        lines.push(`        set ${name(0, 0)} to contents of s`);
        lines.push(`      end if`);
        lines.push(`    end repeat`);
        lines.push(`  end repeat`);
        lines.push(`end repeat`);
      }
      if (current.sessionId && current.strict) {
        lines.push(`if ${name(0, 0)} is missing value then error "iTerm session not found: ${current.sessionId}"`);
      } else {
        lines.push(`if ${name(0, 0)} is missing value then`);
        lines.push(`  if (count of windows) is 0 then error "No iTerm window is open to split"`);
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

    const outputParts = ['((id of targetWindow) as string)'];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < columns; c++) {
        outputParts.push(`(id of ${name(r, c)})`);
      }
    }
    lines.push(`return ${outputParts.join(' & linefeed & ')}`);

    return `tell application "iTerm2"
  ${location === 'current' ? '' : 'activate'}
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
  repeat with w in windows
    set wid to (id of w) as string
    set ti to 0
    repeat with t in tabs of w
      set ti to ti + 1
      repeat with s in sessions of t
        set sid to id of s
        set isCur to "false"
        if sid is currentId then set isCur to "true"
        set out to out & wid & sep & ti & sep & sid & sep & (name of s) & sep & (tty of s) & sep & isCur & linefeed
      end repeat
    end repeat
  end repeat
  return out
end tell`;

    const stdout = await this.run(script);
    return stdout
      .split(/\r?\n/)
      .filter(line => line.trim() !== '')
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
    const script = `tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if (id of s) is "${id}" then
          close s
          return
        end if
      end repeat
    end repeat
  end repeat
  error "iTerm session not found: ${id}"
end tell`;
    await this.run(script);
  }

  /** Sets the name shown in a pane's title bar / tab. */
  async setSessionName(sessionId: string, name: string): Promise<void> {
    await this.run(withSession(validateSessionId(sessionId), `set name to "${escapeAppleScriptLiteral(name)}"`));
  }
}
