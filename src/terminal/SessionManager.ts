/**
 * Creates, lists and closes iTerm windows, tabs and panes. Grids of worker panes
 * are opened by WorkerPanes.ts. Runs the scripts of sessionScripts.ts.
 */

import { RunAppleScript, conciseError, defaultRunner, retryTransient, validateSessionId } from './applescript.js';
import { sleep } from '../shared/index.js';
import { ownPaneId } from './ownPane.js';
import WorkerPanes, { WorkerPanesOptions, WorkerPanesResult, forgetWorkerPane } from './WorkerPanes.js';
import {
  SessionLocation, closePaneScript, closeWindowScript, focusPaneScript, createGridScript, listSessionsScript, outputLines, paneSizeScript, startPaneScript,
} from './sessionScripts.js';

/** How often a close is checked, and for how long (`closeCheckMs`) before the panes still listed are reported. */
const CLOSE_CHECK_POLL_MS = 200;

export const MAX_ROWS = 3;
export const MAX_COLUMNS = 4;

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

export interface SessionInfo {
  windowId: string;
  tabIndex: number;
  sessionId: string;
  name: string;
  tty: string;
  isCurrent: boolean;
  /** Only when listed `groups: true`, and only for a pane in a group (see PaneGroups). */
  group?: string;
}

/** Which pane a "current" grid split, from the script's note ("fallback:<lookup errors>" when it split the focused pane instead). */
function splitTargetOf(note: string, requestedId: string | undefined): Pick<CreateSessionResult, 'splitTarget' | 'fallbackReason'> {
  if (!note.startsWith('fallback')) return { splitTarget: requestedId ? 'requested' : 'own' };
  const lookupErrors = note.slice('fallback:'.length);
  const ownId = ownPaneId();
  const fallbackReason = requestedId === undefined && !ownId
    ? 'This server is not running inside an iTerm pane (no ITERM_SESSION_ID), so the focused pane was split.'
    : `This server's own pane (${ownId}) was not found, so the focused pane was split instead.${lookupErrors ? ` Lookup errors: ${lookupErrors}` : ''}`;
  return { splitTarget: 'focused', fallbackReason };
}

function validateDimension(name: string, value: number, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max} (got ${value})`);
  }
  return value;
}

export default class SessionManager {
  private run: RunAppleScript;
  /** Errors from panes that couldn't be read by the last listSessions call. */
  lastListErrors: string[] = [];
  /** Delay between size checks while a new window settles (tests set it to 0). */
  settlePollMs = 250;
  /** How long a close is checked for before the panes still listed are reported (tests set it to 0). */
  closeCheckMs = 5000;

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

    const script = createGridScript(location, rows, columns, options.profile, {
      sessionId: explicitId ?? ownPaneId(),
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
    return location === 'current' ? { ...result, ...splitTargetOf(note, explicitId) } : result;
  }

  /** A pane's size in characters: the given one, else this server's own, else the focused one. */
  async paneSize(sessionId?: string): Promise<{ sessionId: string; columns: number; rows: number }> {
    const id = sessionId ? validateSessionId(sessionId) : ownPaneId();
    const stdout = await retryTransient(() => this.run(paneSizeScript(id, Boolean(sessionId))));
    const [foundId, columns, rows] = stdout.trim().split('|');
    return { sessionId: foundId, columns: Number(columns), rows: Number(rows) };
  }

  /**
   * Opens `workers` panes, grouped together, sized from the
   * orchestrator pane (see planLayout). Splits in the orchestrator's tab
   * whenever it can: if the tab already holds worker panes (`workerPanes`,
   * plus the ones this process opened) the new ones join that group, else the
   * orchestrator's pane is split once ("side" or "bottom"), keeping the larger
   * part. A new window only when the tab would be too cluttered (`limits`) or
   * `layout` is "window"; the result says why.
   */
  async createWorkerPanes(options: WorkerPanesOptions): Promise<WorkerPanesResult> {
    return new WorkerPanes(this.run, this, this.settlePollMs).create(options);
  }

  /** Lists every session in every iTerm2 window; with `groups`, each pane's group too (slower: one more Apple event per pane). */
  async listSessions(options: { groups?: boolean } = {}): Promise<SessionInfo[]> {
    const stdout = await retryTransient(() => this.run(listSessionsScript(options.groups)));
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
        const [windowId, tabIndex, sessionId, name, tty, isCurrent, group] = line.split('\t');
        return {
          windowId,
          tabIndex: Number(tabIndex),
          sessionId,
          name: name ?? '',
          tty: tty ?? '',
          isCurrent: isCurrent?.trim() === 'true',
          ...(group?.trim() ? { group: group.trim() } : {}),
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
    const script = closePaneScript(validateSessionId(sessionId));
    await retryTransient(() => this.run(script));
    forgetWorkerPane(sessionId);
  }

  /** Brings the pane's window and tab to the front and selects it. Throws "iTerm session not found: <id>" when no pane has that id. */
  async focusSession(sessionId: string): Promise<void> {
    const script = focusPaneScript(validateSessionId(sessionId));
    await retryTransient(() => this.run(script));
  }

  /** Opens a window with one pane; returns the window's id and the pane's. */
  async createWindow(profile?: string): Promise<{ windowId: string; sessionId: string }> {
    const { windowId, sessions } = await this.createSession({ location: 'window', profile });
    return { windowId, sessionId: sessions[0].sessionId };
  }

  /** Gives a pane its group, title and first command (see startPaneScript). */
  async startPane(sessionId: string, options: { group?: string; title?: string; commandLine?: string }): Promise<void> {
    if (!options.group && !options.title && !options.commandLine) return;
    const script = startPaneScript(validateSessionId(sessionId), options);
    await retryTransient(() => this.run(script));
  }

  /**
   * Closes a window and every pane in it, then checks by its panes that it is gone: iTerm's
   * window list can keep the id of a closed window, empty, for a while. Returns the panes
   * that were in it. Throws if any is still there after a few seconds; a window with no panes
   * counts as closed.
   */
  async closeWindow(windowId: string): Promise<string[]> {
    const script = closeWindowScript(windowId);
    const panes = (await this.listSessions()).filter(s => s.windowId === windowId).map(s => s.sessionId);
    if (panes.length === 0) return [];
    await retryTransient(() => this.run(script));
    panes.forEach(forgetWorkerPane);
    const left = await this.waitUntilGone(panes);
    if (left.length > 0) throw new Error(`Window ${windowId} did not close: ${left.length} pane(s) still open (${left.join(', ')})`);
    return panes;
  }

  /** Waits until none of the panes is listed any more; returns the ones that still are after `closeCheckMs`. */
  async waitUntilGone(sessionIds: string[]): Promise<string[]> {
    const wanted = new Set(sessionIds);
    const deadline = Date.now() + this.closeCheckMs;
    while (true) {
      const left = (await this.listSessions()).filter(s => wanted.has(s.sessionId)).map(s => s.sessionId);
      if (left.length === 0 || Date.now() >= deadline) return left;
      await sleep(CLOSE_CHECK_POLL_MS);
    }
  }
}
