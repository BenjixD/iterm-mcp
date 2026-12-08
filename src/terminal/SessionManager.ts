/**
 * Creates, lists, renames and closes iTerm windows, tabs and panes, including
 * grids of worker panes (sized by layout.ts). Runs the scripts of sessionScripts.ts.
 */

import { RunAppleScript, conciseError, defaultRunner, escapeAppleScriptLiteral, retryTransient, validateSessionId, withSession } from './applescript.js';
import { sleep } from '../shared/sleep.js';
import { callerSessionId } from './caller.js';
import { LayoutPlan, MIN_WORKER_COLUMNS, MIN_WORKER_ROWS, WorkerLayout, planLayout } from './layout.js';
import {
  LIST_SESSIONS_SCRIPT, SessionLocation, WorkerCell, addWorkersScript, closePaneScript, createGridScript, createWorkersScript,
  newWindowScript, outputLines, paneSizeScript, parseWorkerCells,
} from './sessionScripts.js';

/** How often a new window's size is read before giving up on it settling. */
const MAX_WINDOW_SIZE_CHECKS = 8;

export const MAX_ROWS = 3;
export const MAX_COLUMNS = 4;

export type { SessionLocation };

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
  workers: WorkerCell[];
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

/** Which pane a "current" grid split, from the script's note ("fallback:<lookup errors>" when it split the focused pane instead). */
function splitTargetOf(note: string, requestedId: string | undefined): Pick<CreateSessionResult, 'splitTarget' | 'fallbackReason'> {
  if (!note.startsWith('fallback')) return { splitTarget: requestedId ? 'requested' : 'own' };
  const lookupErrors = note.slice('fallback:'.length);
  const ownId = callerSessionId();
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
    return location === 'current' ? { ...result, ...splitTargetOf(note, explicitId) } : result;
  }

  /** A pane's size in characters: the given one, else this server's own, else the focused one. */
  async paneSize(sessionId?: string): Promise<{ sessionId: string; columns: number; rows: number }> {
    const id = sessionId ? validateSessionId(sessionId) : callerSessionId();
    const stdout = await retryTransient(() => this.run(paneSizeScript(id, Boolean(sessionId))));
    const [foundId, columns, rows] = stdout.trim().split('|');
    return { sessionId: foundId, columns: Number(columns), rows: Number(rows) };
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
    const stdout = await this.run(addWorkersScript(target.sessionId, workers, stack, profile));
    const [header, ...cells] = outputLines(stdout);
    return {
      windowId: (header ?? '').split('|')[0],
      layout: stack ? 'side' : 'bottom',
      workers: parseWorkerCells(cells),
      readable: true,
      addedTo: target.sessionId,
    };
  }

  /**
   * Opens a new window and returns its pane once its size has settled: a new
   * window reports a default size for a moment before iTerm sizes it.
   */
  private async openWindow(profile?: string): Promise<{ sessionId: string; columns: number; rows: number }> {
    const sessionId = (await this.run(newWindowScript(profile))).trim();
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
    const stdout = await this.run(createWorkersScript(plan, orchestratorId, profile));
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
    const script = closePaneScript(validateSessionId(sessionId));
    await retryTransient(() => this.run(script));
  }

  /** Sets the title shown in a pane's title bar and tab. */
  async renamePane(sessionId: string, title: string): Promise<void> {
    await retryTransient(() => this.run(withSession(validateSessionId(sessionId), `set name to "${escapeAppleScriptLiteral(title)}"`)));
  }
}
