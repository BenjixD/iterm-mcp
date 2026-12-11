import { decodeCursor, encodeCursor, EventLog, LoggedEvent, Positions, type TaskEventData } from '../events/index.js';
import { isInterruptedState, isTerminalState, itermMeta, MAX_WAIT_SECONDS, type Task } from '../protocol/index.js';
import { type Args, ORCHESTRATOR_LABEL } from '../shared/index.js';
import type TaskStore from './TaskStore.js';
import type { Caller } from './types.js';
import { compactTask } from './views.js';

/** task_wait: blocks until the tasks a caller watches change, are all finished, or time runs out. Reads the event log; never writes. */

const DEFAULT_WAIT_SECONDS = 50;

export interface TaskWaiterDeps {
  store: TaskStore;
  events: EventLog;
  /** The task `caller` may read, or an error. */
  readTask: (caller: Caller, taskId: string) => Task;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** How often the event log is looked at. */
  pollMs: number;
}

/** What one task_wait call watches. */
interface Watch {
  caller: Caller;
  returnWhen: 'any' | 'all';
  /** Ids the caller named; absent: the tasks it sent or was assigned (the orchestrator: all). */
  named?: Set<string>;
}

const isOpen = (task: Task) => !isTerminalState(task.status.state);
/** Done, or waiting on someone else: nothing more happens without them. */
const settled = (task: Task) => isTerminalState(task.status.state) || isInterruptedState(task.status.state);
const exists = (task: Task | undefined): task is Task => Boolean(task);

export class TaskWaiter {
  constructor(private readonly deps: TaskWaiterDeps) {}

  /** task_wait for `caller`. A cancelled `signal` ends the wait with an error. */
  async wait(caller: Caller, args: Args, signal?: AbortSignal) {
    const { store, events, now, sleep, pollMs } = this.deps;
    const { project, label } = caller;
    const watch = this.parseWatch(caller, args);
    const deadline = now() + waitSeconds(args) * 1000;

    const watchedAtStart = watch.returnWhen === 'all'
      ? this.watchedTasks(watch).filter(task => watch.named || isOpen(task))
      : undefined;
    if (watchedAtStart?.length === 0) {
      const cursor = encodeCursor({ ...positionsOf(args.cursor), [project.id]: events.lastSeq(project.id) });
      return { changed: [], message: 'No open tasks to wait for.', cursor };
    }

    const givenPositions = hasCursor(args.cursor) ? positionsOf(args.cursor) : undefined;
    const positions: Positions = { ...givenPositions };
    if (positions[project.id] === undefined) positions[project.id] = this.baseline(project.id, label);
    const { start, truncated } = events.resume([project.id], positions);
    let seen = start[project.id];
    const truncatedFlag = truncated ? { truncated: true } : {};

    // A named task that is already settled is news on the first call without a cursor.
    const alreadySettled = !givenPositions && watch.named
      ? [...watch.named].map(id => store.get(project.id, id)).filter(exists).filter(settled)
      : [];
    const changedIds = alreadySettled.map(task => task.id);
    let current: Task[] | undefined;

    for (;;) {
      const fresh = events.after(project.id, seen);
      const cursor = encodeCursor({ ...positions, [project.id]: fresh.length ? fresh[fresh.length - 1].seq : seen });
      for (const id of this.changedIds(watch, fresh)) {
        const at = changedIds.indexOf(id);
        if (at >= 0) changedIds.splice(at, 1);
        changedIds.push(id);
      }
      const attention = this.attention(watch, fresh);
      const attentionField = attention.length ? { attention } : {};

      if (watchedAtStart) {
        // Every task change appends a task.updated event, so the files are read again only when one arrived.
        if (!current || fresh.some(event => event.name === 'task.updated')) current = watchedAtStart.map(task => store.get(project.id, task.id) ?? task);
        if (current.every(settled)) return { changed: current.map(compactTask), ...attentionField, cursor, ...truncatedFlag };
      }
      const hasNews = watch.returnWhen === 'any' ? changedIds.length > 0 || attention.length > 0 : attention.length > 0;
      const timedOut = !hasNews && now() >= deadline;
      if (hasNews || timedOut) {
        const changed = changedIds.map(id => store.get(project.id, id)).filter(exists);
        const pending = this.pending(watch, watchedAtStart, changed);
        return { changed: changed.map(compactTask), ...(timedOut ? { timedOut: true } : attentionField), ...pending, cursor, ...truncatedFlag };
      }
      if (fresh.length) seen = fresh[fresh.length - 1].seq;
      if (signal?.aborted) throw new Error('The wait was cancelled.');
      await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
    }
  }

  private parseWatch(caller: Caller, args: Args): Watch {
    const returnWhen = args.returnWhen === undefined ? 'any' : args.returnWhen;
    if (returnWhen !== 'any' && returnWhen !== 'all') throw new Error('returnWhen must be "any" or "all"');
    waitSeconds(args);
    if (args.taskIds === undefined || args.taskIds === null) return { caller, returnWhen };
    if (!Array.isArray(args.taskIds)) throw new Error('taskIds must be an array of task ids');
    if (args.taskIds.length === 0) return { caller, returnWhen };
    const named = new Set(args.taskIds.map(String));
    for (const id of named) this.deps.readTask(caller, id);
    return { caller, returnWhen, named };
  }

  private watchesByDefault({ caller }: Watch, from: string, to: string): boolean {
    return caller.label === ORCHESTRATOR_LABEL || from === caller.label || to === caller.label;
  }

  /** The tasks to watch now: the named ones, or what the caller sent or was assigned. `ordered: false` skips sorting by update time. */
  private watchedTasks(watch: Watch, ordered = true): Task[] {
    const { store } = this.deps;
    const projectId = watch.caller.project.id;
    if (watch.named) return [...watch.named].map(id => store.get(projectId, id)).filter(exists);
    return store.list(projectId, ordered ? {} : { unordered: true })
      .filter(task => this.watchesByDefault(watch, itermMeta(task).from, itermMeta(task).to));
  }

  /** Ids of watched tasks with a change by someone else in `events`, oldest change first. */
  private changedIds(watch: Watch, events: LoggedEvent[]): string[] {
    const ids: string[] = [];
    for (const event of events) {
      if (event.name !== 'task.updated') continue;
      const update = event.data as unknown as TaskEventData;
      if (update.by === watch.caller.label) continue;
      const relevant = watch.named ? watch.named.has(update.taskId) : this.watchesByDefault(watch, update.from, update.to);
      if (!relevant) continue;
      const at = ids.indexOf(update.taskId);
      if (at >= 0) ids.splice(at, 1);
      ids.push(update.taskId);
    }
    return ids;
  }

  /** worker.attention events for assignees of watched open tasks. */
  private attention(watch: Watch, events: LoggedEvent[]) {
    const raised = events.filter(event => event.name === 'worker.attention');
    if (raised.length === 0) return [];
    const watched = this.watchedTasks(watch, false);
    const open = watched.filter(task => isOpen(task) && itermMeta(task).to !== watch.caller.label);
    const byWorkerAndKind = new Map<string, { label: string; kind: unknown; reason?: unknown; tasks: string[] }>();
    for (const event of raised) {
      const worker = String(event.data.label);
      // Unread names its tasks: the worker may be the sender of a finished one, not the assignee of an open one.
      const unread = event.data.kind === 'unread' ? new Set(Array.isArray(event.data.taskIds) ? event.data.taskIds.map(String) : []) : undefined;
      // A worker that finished (retired, or kept open for unpushed work) has no open task: name its latest one.
      const finished = event.data.kind === 'retired' || event.data.kind === 'retire-blocked';
      const latest = finished ? watched.filter(task => itermMeta(task).to === worker).sort((a, b) => (b.status.timestamp ?? '').localeCompare(a.status.timestamp ?? '')).slice(0, 1) : [];
      const tasks = unread
        ? watched.filter(task => unread.has(task.id)).map(task => task.id)
        : finished
          ? latest.map(task => task.id)
          : open.filter(task => itermMeta(task).to === worker).map(task => task.id);
      if (tasks.length === 0) continue;
      byWorkerAndKind.set(`${worker}/${event.data.kind}`, { label: worker, kind: event.data.kind, ...(event.data.reason ? { reason: event.data.reason } : {}), tasks });
    }
    return [...byWorkerAndKind.values()];
  }

  /** Open watched tasks that did not change, so the caller knows what is still running. */
  private pending(watch: Watch, watchedAtStart: Task[] | undefined, changed: Task[]) {
    if (!watch.named && watch.returnWhen !== 'all') return {};
    const projectId = watch.caller.project.id;
    const changedIds = new Set(changed.map(task => task.id));
    const watchedIds = watchedAtStart ? watchedAtStart.map(task => task.id) : [...watch.named!];
    const ids = watchedIds.filter(id => !changedIds.has(id) && isStillOpen(this.deps.store.get(projectId, id)));
    return ids.length ? { pending: ids } : {};
  }

  /** Without a cursor, a wait starts after the caller's own latest change (or from now), so news that came in since is not missed. */
  private baseline(projectId: string, label: string): number {
    const all = this.deps.events.entries(projectId);
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].name === 'task.updated' && all[i].data.by === label) return all[i].seq;
    }
    return all.length ? all[all.length - 1].seq : 0;
  }
}

function isStillOpen(task: Task | undefined): boolean {
  return task !== undefined && isOpen(task);
}

/** The wait time in seconds: the argument, capped at MAX_WAIT_SECONDS. */
function waitSeconds(args: Args): number {
  const seconds = args.timeoutSeconds === undefined || args.timeoutSeconds === null ? DEFAULT_WAIT_SECONDS : Number(args.timeoutSeconds);
  if (!Number.isFinite(seconds)) throw new Error('timeoutSeconds must be a number');
  return Math.min(MAX_WAIT_SECONDS, Math.max(0, seconds));
}

const hasCursor = (cursor: unknown) => cursor !== undefined && cursor !== null && cursor !== '';

function positionsOf(cursor: unknown): Positions {
  if (!hasCursor(cursor)) return {};
  const decoded = typeof cursor === 'string' ? decodeCursor(cursor) : undefined;
  if (!decoded) throw new Error('Invalid cursor: pass the cursor a previous task_wait returned.');
  return decoded;
}
