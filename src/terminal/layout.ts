/**
 * Where worker panes go, chosen from the orchestrator pane's real size so that
 * every worker stays readable and the orchestrator keeps at least half the
 * window, with the workers grouped together on one side.
 *
 * iTerm shares space equally between sibling panes, so a strip of n panes
 * gives each 1/n. Splitting the orchestrator once makes a region for the
 * workers; the region is cut into strips (rows for "side" and "window",
 * columns for "bottom"), then each strip into cells.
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
  readable: boolean;
}

/** Smallest worker pane that stays comfortable to read for an agent UI. */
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

function candidate(layout: WorkerLayout, workers: number, strips: number, columns: number, rows: number): LayoutPlan | null {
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
  return {
    layout,
    strips: counts,
    workerColumns,
    workerRows,
    ...(orchestratorColumns !== undefined ? { orchestratorColumns, orchestratorRows } : {}),
    readable: workerColumns >= MIN_WORKER_COLUMNS && workerRows >= MIN_WORKER_ROWS
      && (orchestratorColumns === undefined || (orchestratorColumns >= MIN_ORCHESTRATOR_COLUMNS && orchestratorRows! >= MIN_ORCHESTRATOR_ROWS)),
  };
}

const score = (p: LayoutPlan) => Math.min(p.workerColumns / MIN_WORKER_COLUMNS, p.workerRows / MIN_WORKER_ROWS);

/** The best way to lay out one layout, or null if it can't hold that many workers. */
function bestFor(layout: WorkerLayout, workers: number, columns: number, rows: number): LayoutPlan | null {
  let best: LayoutPlan | null = null;
  for (let strips = 1; strips <= MAX_STRIPS; strips++) {
    const c = candidate(layout, workers, strips, columns, rows);
    if (!c) continue;
    if (!best || Number(c.readable) > Number(best.readable) || (c.readable === best.readable && score(c) > score(best))) best = c;
  }
  return best;
}

/**
 * Picks a layout for `workers` panes next to an orchestrator pane of the given
 * size: beside it ("side") if every worker stays readable, else below it
 * ("bottom"), else in a new window of about the same size. With `prefer`, uses
 * that layout as long as it can hold the workers.
 */
export function planLayout(workers: number, columns: number, rows: number, prefer?: WorkerLayout): LayoutPlan {
  if (!Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS_PER_WINDOW) {
    throw new Error(`workers must be an integer between 1 and ${MAX_WORKERS_PER_WINDOW} (got ${workers})`);
  }
  if (prefer) {
    const p = bestFor(prefer, workers, columns, rows);
    if (p) return p;
  }
  for (const layout of ['side', 'bottom', 'window'] as WorkerLayout[]) {
    const p = bestFor(layout, workers, columns, rows);
    if (p?.readable) return p;
  }
  return bestFor('window', workers, columns, rows)!;
}
