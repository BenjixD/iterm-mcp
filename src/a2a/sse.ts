import type { ServerResponse } from 'node:http';
import { withProjectLock } from '../EventLog.js';
import type EventLog from '../EventLog.js';
import type TaskStore from '../TaskStore.js';
import type { TaskEventData } from '../TaskStore.js';
import { INTERRUPTED_STATES, StreamResponse, TERMINAL_STATES, Task } from '../A2ATypes.js';
import { RpcId, rpcResult } from './jsonrpc.js';
import { stripStreamResponse } from './visibility.js';

/**
 * Server-Sent Events for the A2A streaming methods (spec 3.1.2, 3.1.6, 9.4.2):
 * the Task first, then statusUpdate and artifactUpdate events built from the
 * project's EventLog, closing when the task is terminal.
 */

export interface StreamDeps {
  store: TaskStore;
  events: EventLog;
  /** $ITERM_MCP_HOME */
  home: string;
  /** How often the event log is read. */
  pollMs: number;
  keepAliveMs: number;
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done);
  });
}

/** The task and the newest event seq, read together under the project lock so no event is missed or repeated. */
export function snapshot(deps: Pick<StreamDeps, 'store' | 'events' | 'home'>, projectId: string, taskId: string): { task?: Task; seq: number } {
  return withProjectLock(`${deps.home}/projects/${projectId}`, () => ({ task: deps.store.get(projectId, taskId), seq: deps.events.lastSeq(projectId) }));
}

const isTerminal = (task: Task) => TERMINAL_STATES.includes(task.status.state);

/** Polls until the task is terminal or interrupted, `holdMs` has passed or `signal` aborts. Returns the task as it is then. */
export async function holdUntilSettled(deps: Pick<StreamDeps, 'store' | 'pollMs'>, projectId: string, taskId: string, holdMs: number, signal: AbortSignal): Promise<Task | undefined> {
  const deadline = Date.now() + holdMs;
  for (;;) {
    const task = deps.store.get(projectId, taskId);
    if (!task || isTerminal(task) || INTERRUPTED_STATES.includes(task.status.state)) return task;
    const left = deadline - Date.now();
    if (left <= 0 || signal.aborted) return task;
    await sleep(Math.min(deps.pollMs, left), signal);
  }
}

/** Starts the event stream on `res`. Call before streamTask. */
export function openSse(res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
}

/**
 * Streams one task: its current state as a Task, then its changes, until it
 * is terminal, `signal` aborts or the client goes away. Everything is
 * stripped of local data (visibility.ts). The caller has checked access.
 */
export async function streamTask(deps: StreamDeps, res: ServerResponse, rpcId: RpcId, projectId: string, taskId: string, signal: AbortSignal, historyLength?: number): Promise<void> {
  const write = (event: StreamResponse) => {
    if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(rpcResult(rpcId, stripStreamResponse(event)))}\n\n`);
  };
  const first = snapshot(deps, projectId, taskId);
  if (!first.task) return;
  const task = first.task;
  write({ task: historyLength === undefined ? task : { ...task, history: historyLength === 0 ? [] : (task.history ?? []).slice(-historyLength) } });
  if (isTerminal(task)) return;

  let seen = first.seq;
  let historyCount = task.history?.length ?? 0;
  let lastStamp = task.status.timestamp;
  let lastBeat = Date.now();
  const contextId = task.contextId ?? '';

  while (!signal.aborted && !res.destroyed) {
    await sleep(deps.pollMs, signal);
    if (signal.aborted || res.destroyed) return;
    const fresh = deps.events.after(projectId, seen);
    if (!fresh.length) {
      if (Date.now() - lastBeat >= deps.keepAliveMs) {
        res.write(': keep-alive\n\n');
        lastBeat = Date.now();
      }
      continue;
    }
    seen = fresh[fresh.length - 1].seq;
    const mine = fresh.filter(e => e.name === 'task.updated' && (e.data as unknown as TaskEventData).taskId === taskId);
    if (!mine.length) continue;
    const current = deps.store.get(projectId, taskId);
    if (!current) return;
    const added = (current.history ?? []).slice(historyCount);
    historyCount = current.history?.length ?? 0;

    let finished = false;
    for (const e of mine) {
      const d = e.data as unknown as TaskEventData;
      for (const a of d.artifacts ?? []) {
        const artifact = current.artifacts?.find(x => x.artifactId === a.artifactId);
        if (artifact) write({ artifactUpdate: { taskId, contextId, artifact, append: false, lastChunk: true } });
      }
      const message = d.summary !== undefined ? added.shift() : undefined;
      if (d.status.timestamp !== lastStamp || message) {
        write({ statusUpdate: { taskId, contextId, status: { state: d.status.state, ...(message ? { message } : {}), timestamp: d.status.timestamp } } });
        lastStamp = d.status.timestamp;
      }
      if (TERMINAL_STATES.includes(d.status.state)) finished = true;
    }
    lastBeat = Date.now();
    if (finished) return;
  }
}
