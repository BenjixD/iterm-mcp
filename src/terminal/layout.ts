/**
 * Where worker panes go: split in the orchestrator's tab whenever the panes
 * stay usable, else a new window. Splits are ranked by how readable the
 * workers stay; "usable" is the hard floor of LayoutLimits.
 *
 * iTerm shares space equally between sibling panes. Splitting the orchestrator
 * once makes a region for the workers; the region is cut into strips (rows for
 * "side" and "window", columns for "bottom"), then each strip into cells.
 */

export type WorkerLayout = 'side' | 'bottom' | 'window';

export interface LayoutPlan {
  layout: WorkerLayout;
  /** Panes in each strip, in order. Strips are rows ("side", "window") or columns ("bottom"). */
  strips: number[];
  /** Estimated size of the smallest worker pane, in characters. */
  workerColumns: number;
  workerRows: number;
  /** Estimated size of the orchestrator pane afterwards (not for "window"). */
  orchestratorColumns?: number;
  orchestratorRows?: number;
  /** Every worker is at least MIN_WORKER_COLUMNS x MIN_WORKER_ROWS and the orchestrator keeps its minimum. */
  readable: boolean;
  /** Every worker is at least the limits' floor and the orchestrator keeps its minimum: enough to split rather than open a window. */
  acceptable: boolean;
  /** For "window": why a split in the tab was not used (not set when a window was asked for). */
  reason?: string;
}

/** What makes a tab too cluttered to split further. */
export interface LayoutLimits {
  /** Most workers in one tab. */
  maxWorkersPerTab: number;
  /** Hard floor for a worker pane. */
  minWorkerColumns: number;
  minWorkerRows: number;
}

export const DEFAULT_LAYOUT_LIMITS: LayoutLimits = { maxWorkersPerTab: 6, minWorkerColumns: 60, minWorkerRows: 10 };

/** A positive integer from an environment variable, else the default. */
function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && Number.isInteger(n) && n > 0 ? n : fallback;
}

/** When a tab is too cluttered to split further: ITERM_MCP_MAX_WORKERS_PER_TAB (6), ITERM_MCP_MIN_WORKER_COLUMNS (60) and _ROWS (10). */
export function layoutLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): LayoutLimits {
  return {
    maxWorkersPerTab: positiveInt(env.ITERM_MCP_MAX_WORKERS_PER_TAB, DEFAULT_LAYOUT_LIMITS.maxWorkersPerTab),
    minWorkerColumns: positiveInt(env.ITERM_MCP_MIN_WORKER_COLUMNS, DEFAULT_LAYOUT_LIMITS.minWorkerColumns),
    minWorkerRows: positiveInt(env.ITERM_MCP_MIN_WORKER_ROWS, DEFAULT_LAYOUT_LIMITS.minWorkerRows),
  };
}

/** The preferred worker pane: comfortable to read for an agent UI. Ranks splits; the limits' floor decides whether to split at all. */
export const MIN_WORKER_COLUMNS = 80;
export const MIN_WORKER_ROWS = 12;
/** The orchestrator's pane must stay at least this big beside or above its workers. */
const MIN_ORCHESTRATOR_COLUMNS = 80;
const MIN_ORCHESTRATOR_ROWS = 20;
/** Worker panes per window, as iTerm stays usable. "side" and "bottom" add the orchestrator's pane to these. */
export const MAX_WORKERS_PER_WINDOW = 12;
const MAX_STRIPS = 4;
const MAX_PER_STRIP = 4;

const share = (total: number, n: number) => Math.floor((total - (n - 1)) / n);

function distribute(workers: number, strips: number): number[] {
  const base = Math.floor(workers / strips);
  const extra = workers % strips;
  return Array.from({ length: strips }, (_, i) => base + (i < extra ? 1 : 0));
}

function candidate(layout: WorkerLayout, workers: number, strips: number, columns: number, rows: number, limits: LayoutLimits): LayoutPlan | null {
  const counts = distribute(workers, strips);
  const most = Math.max(...counts);
  if (most > MAX_PER_STRIP || counts.some(c => c === 0)) return null;
  // One strip with several cells would add the cells next to the orchestrator
  // instead of inside the region, shrinking the orchestrator.
  if (layout !== 'window' && strips === 1 && most > 1) return null;
  let regionColumns = columns, regionRows = rows;
  let orchestratorColumns: number | undefined, orchestratorRows: number | undefined;
  if (layout === 'side') { regionColumns = share(columns, 2); orchestratorColumns = columns - regionColumns - 1; orchestratorRows = rows; }
  if (layout === 'bottom') { regionRows = share(rows, 2); orchestratorRows = rows - regionRows - 1; orchestratorColumns = columns; }
  const byRows = layout !== 'bottom';
  const workerColumns = byRows ? share(regionColumns, most) : share(regionColumns, strips);
  const workerRows = byRows ? share(regionRows, strips) : share(regionRows, most);
  const orchestratorFits = orchestratorColumns === undefined || (orchestratorColumns >= MIN_ORCHESTRATOR_COLUMNS && orchestratorRows! >= MIN_ORCHESTRATOR_ROWS);
  return {
    layout,
    strips: counts,
    workerColumns,
    workerRows,
    ...(orchestratorColumns !== undefined ? { orchestratorColumns, orchestratorRows } : {}),
    readable: workerColumns >= MIN_WORKER_COLUMNS && workerRows >= MIN_WORKER_ROWS && orchestratorFits,
    acceptable: workerColumns >= limits.minWorkerColumns && workerRows >= limits.minWorkerRows && orchestratorFits,
  };
}

const score = (p: LayoutPlan) => Math.min(p.workerColumns / MIN_WORKER_COLUMNS, p.workerRows / MIN_WORKER_ROWS);
const quality = (p: LayoutPlan) => Number(p.readable) * 2 + Number(p.acceptable);
/** Whether `a` is a better plan than `b`: readable, then acceptable, then the larger score. */
const better = (a: LayoutPlan, b: LayoutPlan) => quality(a) > quality(b) || (quality(a) === quality(b) && score(a) > score(b));

/** The best way to lay out one layout, or null if it can't hold that many workers. */
function bestFor(layout: WorkerLayout, workers: number, columns: number, rows: number, limits: LayoutLimits): LayoutPlan | null {
  let best: LayoutPlan | null = null;
  for (let strips = 1; strips <= MAX_STRIPS; strips++) {
    const c = candidate(layout, workers, strips, columns, rows, limits);
    if (!c) continue;
    if (!best || better(c, best)) best = c;
  }
  return best;
}

/**
 * Picks a layout for `workers` panes next to an orchestrator pane of the given
 * size. Splits the pane, beside it ("side") or below it ("bottom"), as long as
 * the result is not too cluttered (see LayoutLimits): the readable split if
 * there is one, else the best acceptable one. Otherwise a new window, with
 * `reason`. With `prefer`, uses that layout as long as it can hold the workers.
 */
export function planLayout(workers: number, columns: number, rows: number, prefer?: WorkerLayout, limits: LayoutLimits = DEFAULT_LAYOUT_LIMITS): LayoutPlan {
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS_PER_WINDOW) {
    throw new Error(`workers must be an integer between 1 and ${MAX_WORKERS_PER_WINDOW} (got ${workers})`);
  }
  if (prefer) {
    const p = bestFor(prefer, workers, columns, rows, limits);
    if (p) return p;
  }
  const window = (reason?: string): LayoutPlan => ({ ...bestFor('window', workers, columns, rows, limits)!, ...(reason ? { reason } : {}) });
  if (prefer === 'window') return window();
  if (workers > limits.maxWorkersPerTab) return window(tooMany(workers, limits));
  const splits = (['side', 'bottom'] as const).flatMap(layout => bestFor(layout, workers, columns, rows, limits) ?? []);
  const readable = splits.find(p => p.readable);
  if (readable) return readable;
  let best: LayoutPlan | undefined;
  for (const p of splits) if (p.acceptable && (!best || score(p) > score(best))) best = p;
  if (best) return best;
  const closest = splits.reduce<LayoutPlan | undefined>((a, p) => (!a || score(p) > score(a) ? p : a), undefined);
  return window(`${workers} worker${workers === 1 ? '' : 's'} would be smaller than ${limits.minWorkerColumns}x${limits.minWorkerRows} here${closest ? ` (best split: ${closest.workerColumns}x${closest.workerRows}, orchestrator ${closest.orchestratorColumns}x${closest.orchestratorRows})` : ''}, or leave the orchestrator under ${MIN_ORCHESTRATOR_COLUMNS}x${MIN_ORCHESTRATOR_ROWS}`);
}

const tooMany = (total: number, limits: LayoutLimits) => `${total} workers would exceed ${limits.maxWorkersPerTab} per tab`;

export interface PaneSize { sessionId: string; columns: number; rows: number }

export type JoinPlan =
  | { join: true; sessionId: string; stacked: boolean; workerColumns: number; workerRows: number; readable: boolean }
  | { join: false; reason: string };

/**
 * Where to add `workers` panes to a group that already has `inTab` workers in
 * the tab: split one of `candidates` (stacking, or side by side; iTerm shares
 * the space equally among siblings), so the orchestrator keeps its size. Panes
 * of the group that are as wide (or as tall) as the one split are taken to be
 * its siblings, and share the space with the new panes. Picks the most
 * readable result; no join if the tab would hold too many workers or every
 * result would be under the limits' floor. The sizes are an estimate: the
 * caller checks the panes it got.
 */
export function planJoin(workers: number, candidates: PaneSize[], inTab: number, limits: LayoutLimits = DEFAULT_LAYOUT_LIMITS): JoinPlan {
  if (inTab + workers > limits.maxWorkersPerTab) return { join: false, reason: tooMany(inTab + workers, limits) };
  let best: Extract<JoinPlan, { join: true }> | undefined;
  let closest: { columns: number; rows: number } | undefined;
  const sc = (c: number, r: number) => Math.min(c / MIN_WORKER_COLUMNS, r / MIN_WORKER_ROWS);
  /** Each pane's share once `workers` more join `panes` in one line: their sizes plus separators, split equally. */
  const share = (panes: PaneSize[], size: (p: PaneSize) => number) => Math.floor((panes.reduce((sum, p) => sum + size(p), 0) - workers) / (panes.length + workers));
  for (const pane of candidates) {
    const column = candidates.filter(p => p.columns === pane.columns);
    const row = candidates.filter(p => p.rows === pane.rows);
    for (const stacked of [true, false]) {
      const workerColumns = stacked ? pane.columns : share(row, p => p.columns);
      const workerRows = stacked ? share(column, p => p.rows) : pane.rows;
      if (!closest || sc(workerColumns, workerRows) > sc(closest.columns, closest.rows)) closest = { columns: workerColumns, rows: workerRows };
      if (workerColumns < limits.minWorkerColumns || workerRows < limits.minWorkerRows) continue;
      const readable = workerColumns >= MIN_WORKER_COLUMNS && workerRows >= MIN_WORKER_ROWS;
      const plan = { join: true as const, sessionId: pane.sessionId, stacked, workerColumns, workerRows, readable };
      if (!best || Number(readable) > Number(best.readable) || (readable === best.readable && sc(workerColumns, workerRows) > sc(best.workerColumns, best.workerRows))) best = plan;
    }
  }
  if (best) return best;
  return { join: false, reason: `${workers} more worker${workers === 1 ? '' : 's'} would be smaller than ${limits.minWorkerColumns}x${limits.minWorkerRows}${closest ? ` (best split: ${closest.columns}x${closest.rows})` : ''}` };
}
