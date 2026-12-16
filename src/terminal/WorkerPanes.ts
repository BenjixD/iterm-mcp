/**
 * Opens grids of worker panes: plans the layout (layout.ts), then splits the orchestrator's pane,
 * joins the panes already in its tab, or opens a new window. Runs the scripts of sessionScripts.ts.
 */

import type { RunAppleScript } from './applescript.js';
import { sleep } from '../shared/index.js';
import { DEFAULT_LAYOUT_LIMITS, LayoutLimits, MIN_WORKER_COLUMNS, MIN_WORKER_ROWS, LayoutPlan, PaneSize, WorkerLayout, planJoin, planLayout } from './layout.js';
import { WorkerCell, addWorkersScript, createWorkersScript, newWindowScript, outputLines, parseWorkerCells } from './sessionScripts.js';

/** How often a new window's size is read before giving up on it settling. */
const MAX_WINDOW_SIZE_CHECKS = 8;

/** Panes this process opened with `workers`, so later calls join their tab instead of splitting the original pane again. */
const openedWorkerPanes = new Set<string>();

/** A pane that was closed is no longer a worker pane to join. */
export function forgetWorkerPane(sessionId: string): void {
  openedWorkerPanes.delete(sessionId);
}

export interface WorkerPanesResult {
  windowId: string;
  layout: WorkerLayout;
  /** The pane that was split ("side" and "bottom"): the orchestrator's own. */
  orchestratorSessionId?: string;
  /** In order. `strip` is the row ("side", "window") or column ("bottom"); `size` is columns x rows. */
  workers: WorkerCell[];
  /** The worker pane that was split to make room, when the panes joined an existing group (addTo, or found in the tab). */
  addedTo?: string;
  /** The pane the layout was planned against (not with addTo): the orchestrator's, with its size when measured. */
  measured?: PaneSize;
  /** For a new window chosen over a split: why, e.g. "7 workers would exceed 6 per tab". */
  reason?: string;
  /** False when even the best layout leaves workers smaller than 80x12. */
  readable: boolean;
}

export interface WorkerPanesOptions {
  workers: number;
  layout?: WorkerLayout | 'auto';
  sessionId?: string;
  addTo?: string;
  profile?: string;
  limits?: LayoutLimits;
  /** Other panes to treat as already opened this way. */
  workerPanes?: Iterable<string>;
}

/** What the worker panes ask of the session manager: pane sizes, the panes in each tab, and closing panes. */
export interface PaneAccess {
  paneSize(sessionId?: string): Promise<{ sessionId: string; columns: number; rows: number }>;
  listSessions(): Promise<Array<{ sessionId: string; windowId: string; tabIndex: number }>>;
  closeSessions(sessionIds: string[]): Promise<unknown>;
}

export default class WorkerPanes {
  /** `settlePollMs`: the delay between size checks while a new window settles. */
  constructor(private run: RunAppleScript, private panes: PaneAccess, private settlePollMs: number) {}

  /**
   * Opens `workers` panes, grouped together, sized from the
   * orchestrator pane (see planLayout). Splits in the orchestrator's tab
   * whenever it can: if the tab already holds worker panes (`workerPanes`,
   * plus the ones this process opened) the new ones join that group, else the
   * orchestrator's pane is split once ("side" or "bottom"), keeping the larger
   * part. A new window only when the tab would be too cluttered (`limits`) or
   * `layout` is "window"; the result says why.
   */
  async create(options: WorkerPanesOptions): Promise<WorkerPanesResult> {
    const limits = options.limits ?? DEFAULT_LAYOUT_LIMITS;
    const known = new Set([...(options.workerPanes ?? []), ...openedWorkerPanes]);
    if (options.addTo) return this.addWorkerPanes(options.addTo, options.workers, options.profile, limits, known);
    const target = await this.panes.paneSize(options.sessionId);
    const prefer = options.layout && options.layout !== 'auto' ? options.layout : undefined;
    const group = prefer ? [] : await this.workersInTab(target.sessionId, known);
    const result = group.length > 0
      ? await this.joinGroup(group, group.length, options.workers, target, options.profile, limits)
      : await this.createFromPlan(planLayout(options.workers, target.columns, target.rows, prefer, limits), target.sessionId, options.profile, limits);
    return { ...result, measured: target };
  }


  /** The known worker panes in the same tab as `sessionId` (not itself); none if the tab can't be listed. */
  private async workersInTab(sessionId: string, known: Set<string>): Promise<string[]> {
    if (known.size === 0) return [];
    const all = await this.panes.listSessions().catch(() => []);
    const own = all.find(s => s.sessionId === sessionId);
    if (!own) return [];
    return all.filter(s => s.windowId === own.windowId && s.tabIndex === own.tabIndex && s.sessionId !== sessionId && known.has(s.sessionId)).map(s => s.sessionId);
  }

  /**
   * Adds workers to an existing group by splitting one of `candidates` (its
   * panes), so the orchestrator's pane isn't split again. iTerm shares space
   * equally among siblings, so the group rebalances. Opens a new window only
   * if the tab would get too cluttered.
   */
  private async joinGroup(candidates: string[], inTab: number, workers: number, fallback: PaneSize, profile: string | undefined, limits: LayoutLimits): Promise<WorkerPanesResult> {
    const sizes = (await Promise.all(candidates.map(id => this.panes.paneSize(id).catch(() => undefined)))).filter((size): size is PaneSize => size !== undefined);
    const join = planJoin(workers, sizes, inTab, limits);
    if (!join.join) {
      const plan = { ...planLayout(workers, fallback.columns, fallback.rows, 'window', limits), reason: join.reason };
      return this.createFromPlan(plan, fallback.sessionId, profile, limits);
    }
    const stdout = await this.run(addWorkersScript(join.sessionId, workers, join.stacked, profile));
    const [header, ...cells] = outputLines(stdout);
    const added = parseWorkerCells(cells);
    // The estimate assumed which panes share space; the panes iTerm made show the truth.
    const cellSizes = added.map(w => w.size.split('x').map(Number));
    const smallest = { columns: Math.min(...cellSizes.map(s => s[0])), rows: Math.min(...cellSizes.map(s => s[1])) };
    if (smallest.columns < limits.minWorkerColumns || smallest.rows < limits.minWorkerRows) {
      await this.panes.closeSessions(added.map(w => w.sessionId));
      const plan = { ...planLayout(workers, fallback.columns, fallback.rows, 'window', limits), reason: `${workers} more worker${workers === 1 ? '' : 's'} would be ${smallest.columns}x${smallest.rows}, under ${limits.minWorkerColumns}x${limits.minWorkerRows}` };
      return this.createFromPlan(plan, fallback.sessionId, profile, limits);
    }
    added.forEach(w => openedWorkerPanes.add(w.sessionId));
    return {
      windowId: (header ?? '').split('|')[0],
      layout: join.stacked ? 'side' : 'bottom',
      workers: added,
      readable: smallest.columns >= MIN_WORKER_COLUMNS && smallest.rows >= MIN_WORKER_ROWS,
      addedTo: join.sessionId,
    };
  }

  private async addWorkerPanes(addTo: string, workers: number, profile: string | undefined, limits: LayoutLimits, known: Set<string>): Promise<WorkerPanesResult> {
    const target = await this.panes.paneSize(addTo);
    const inTab = new Set([target.sessionId, ...await this.workersInTab(target.sessionId, known)]).size;
    return this.joinGroup([target.sessionId], inTab, workers, target, profile, limits);
  }

  /**
   * Opens a new window and returns its pane once its size has settled: a new
   * window reports a default size for a moment before iTerm sizes it. It is
   * sized like the window of `like` (the orchestrator's pane) when given.
   */
  private async openWindow(profile?: string, like?: string): Promise<{ sessionId: string; columns: number; rows: number }> {
    const sessionId = (await this.run(newWindowScript(profile, like))).trim();
    let last = await this.panes.paneSize(sessionId);
    for (let check = 0; check < MAX_WINDOW_SIZE_CHECKS; check++) {
      await sleep(this.settlePollMs);
      const now = await this.panes.paneSize(sessionId);
      if (now.columns === last.columns && now.rows === last.rows && check > 0) return now;
      last = now;
    }
    return last;
  }

  private async createFromPlan(plan: LayoutPlan, orchestratorId: string, profile: string | undefined, limits: LayoutLimits): Promise<WorkerPanesResult> {
    const reason = plan.layout === 'window' ? plan.reason : undefined;
    if (plan.layout === 'window') {
      // Plan inside the real window, which may be much bigger than the pane we came from.
      const count = plan.strips.reduce((a, b) => a + b, 0);
      const win = await this.openWindow(profile, orchestratorId);
      plan = planLayout(count, win.columns, win.rows, 'window', limits);
      orchestratorId = win.sessionId;
    }
    const stdout = await this.run(createWorkersScript(plan, orchestratorId, profile));
    const [header, ...cells] = outputLines(stdout);
    const [windowId, orchestrator] = (header ?? '').split('|');
    const count = plan.strips.reduce((a, b) => a + b, 0);
    if (!windowId || cells.length !== count) {
      throw new Error(`Unexpected response from iTerm2 while creating worker panes: ${stdout}`);
    }
    const workers = parseWorkerCells(cells);
    workers.forEach(w => openedWorkerPanes.add(w.sessionId));
    return {
      windowId,
      layout: plan.layout,
      ...(plan.layout !== 'window' ? { orchestratorSessionId: orchestrator } : {}),
      workers,
      readable: plan.readable,
      ...(reason ? { reason } : {}),
    };
  }
}
