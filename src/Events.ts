import { statSync } from 'node:fs';
import { z } from 'zod';
import { ProtocolError, type Server } from '@modelcontextprotocol/server';
import EventLog, { LoggedEvent, Positions, decodeCursor, encodeCursor } from './EventLog.js';
import ProjectStore from './ProjectStore.js';
import type { WorkerEventName } from './WorkerMonitor.js';
import { toShortState, type TaskState } from './A2ATypes.js';

/**
 * MCP Events (SEP-3415, extension io.modelcontextprotocol/events) for worker
 * news, with push delivery: the client opens one events/stream request per
 * subscription and gets notifications/events/* on it. opencode uses these as
 * automation triggers, so an orchestrator can end its turn and be woken when
 * a worker needs it, instead of blocking in a watch loop.
 *
 * Events come from the per-project event logs: the daemon's WorkerMonitor
 * writes the worker.* events, and TaskStore writes task.updated. So every
 * event has a durable cursor and a client that resubscribes with its cursor
 * after a restart gets what it missed. This process only tails the logs.
 */

export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
export const SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId';

const NOT_FOUND = -32023;
const INVALID_PARAMS = -32602;

const workerPayloadSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string' },
    label: { type: 'string', description: 'The worker\'s label in the project.' },
    sessionId: { type: 'string', description: 'The worker\'s iTerm pane.' },
    kind: { type: 'string', enum: ['approval', 'model-unavailable', 'exited', 'stopped', 'stalled'] },
    state: { type: 'string', description: 'The pane state when it was seen.' },
    reason: { type: 'string', description: 'Why it needs attention, or the prompt it shows.' },
    confidence: { type: 'string', enum: ['confirmed'] },
  },
  required: ['projectId', 'label', 'sessionId', 'kind', 'state', 'confidence'],
};

const TASK_STATES: TaskState[] = [
  'TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING', 'TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED',
  'TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED',
];

const SHORT_STATES = TASK_STATES.map(toShortState);

/** Matches TaskEventData (src/TaskStore.ts). */
const taskPayloadSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string' },
    taskId: { type: 'string' },
    contextId: { type: 'string' },
    status: {
      type: 'object',
      description: 'The task\'s status after the change.',
      properties: {
        state: { type: 'string', enum: TASK_STATES },
        timestamp: { type: 'string', description: 'ISO 8601 UTC.' },
      },
      required: ['state', 'timestamp'],
    },
    from: { type: 'string', description: 'The sender\'s label.' },
    to: { type: 'string', description: 'The assignee\'s label.' },
    by: { type: 'string', description: 'Who made this change: a label, or "system".' },
    summary: { type: 'string', description: 'First line of the message this change added.' },
    artifacts: {
      type: 'array',
      description: 'Artifacts added by this change.',
      items: { type: 'object', properties: { artifactId: { type: 'string' }, name: { type: 'string' } }, required: ['artifactId'] },
    },
    stalled: { type: 'boolean', description: 'The monitor flagged the task as stalled.' },
  },
  required: ['projectId', 'taskId', 'contextId', 'status', 'from', 'to', 'by'],
};

const inputSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string', description: 'Only this project\'s workers. Omit for every project.' },
    labels: { type: 'array', items: { type: 'string' }, description: 'Only these workers (by label).' },
  },
};

const taskInputSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string', description: 'Only this project\'s tasks. Omit for every project.' },
    labels: { type: 'array', items: { type: 'string' }, description: 'Only tasks sent by or assigned to these members (by label).' },
    states: { type: 'array', items: { type: 'string', enum: [...SHORT_STATES] }, description: 'Only changes that leave the task in one of these states, e.g. ["input-required","completed","failed","canceled"]. Omit for every state. Updates flagged stalled are always delivered.' },
    withMessage: { type: 'boolean', description: 'Only changes that came with a message (a summary). Omit or false for all. Updates flagged stalled are always delivered.' },
  },
};

export type EventName = WorkerEventName | 'task.updated';

export const EVENT_TYPES: Array<{ name: EventName; description: string; inputSchema: object; payloadSchema: object }> = [
  { name: 'worker.attention', description: 'A worker needs someone to act: it is waiting on a permission or trust prompt, can\'t use its model, its agent has exited (the pane shows a shell), it stopped for 10 minutes with a task still open, or it went quiet on a task without updating it (stalled).', inputSchema, payloadSchema: workerPayloadSchema },
  { name: 'task.updated', description: 'A task between members of a project was created or changed: new task, state change, reply, artifact, or flagged stalled..', inputSchema: taskInputSchema, payloadSchema: taskPayloadSchema },
];

export interface HubOptions {
  /** How often a stream checks the logs for new events. Default 1000. */
  tailMs?: number;
  /** How often a stream without a projectId looks for new projects. Default 5000. */
  projectsMs?: number;
}

/** Per process: the stores the streams read, and how many streams are open. */
export class EventHub {
  readonly store: ProjectStore;
  readonly log: EventLog;
  readonly tailMs: number;
  readonly projectsMs: number;
  private open = 0;

  constructor(deps: { store?: ProjectStore; log?: EventLog } = {}, options: HubOptions = {}) {
    this.store = deps.store ?? new ProjectStore();
    this.log = deps.log ?? new EventLog(this.store.home);
    this.tailMs = options.tailMs ?? (Number(process.env.ITERM_MCP_EVENT_TAIL_MS) || 1_000);
    this.projectsMs = options.projectsMs ?? 5_000;
  }

  get streams(): number {
    return this.open;
  }

  opened(): void {
    this.open++;
  }

  closed(): void {
    this.open--;
  }
}

const StreamParams = z.object({
  name: z.string(),
  arguments: z.object({ projectId: z.string().optional(), labels: z.array(z.string()).optional(), states: z.array(z.string()).optional(), withMessage: z.boolean().optional() }).passthrough().optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
  heartbeatMs: z.number().int().positive().optional(),
}).passthrough();

type Notify = (notification: { method: string; params: Record<string, unknown> }) => Promise<void>;

export interface StreamContext {
  id: string | number;
  signal: AbortSignal;
  notify: Notify;
}

/** Serves one events/stream request until it is cancelled. */
export async function serveStream(hub: EventHub, raw: unknown, ctx: StreamContext): Promise<Record<string, unknown>> {
  const parsed = StreamParams.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(INVALID_PARAMS, 'InvalidParams', { reason: parsed.error.message });
  const params = parsed.data;
  if (!EVENT_TYPES.some(t => t.name === params.name)) throw new ProtocolError(NOT_FOUND, 'NotFound', { kind: 'event', name: params.name });
  const projectId = params.arguments?.projectId;
  if (projectId && !hub.store.get(projectId)) throw new ProtocolError(INVALID_PARAMS, 'InvalidParams', { reason: `Unknown project: ${projectId}` });
  const labels = params.arguments?.labels;
  const states = params.arguments?.states?.map(s => s.toLowerCase().replace(/^task_state_/, '').replace('_', '-'));
  const badState = states?.find(s => !(SHORT_STATES as string[]).includes(s));
  if (badState) throw new ProtocolError(INVALID_PARAMS, 'InvalidParams', { reason: `Unknown task state: ${badState}. Use one of ${SHORT_STATES.join(', ')}.` });
  const withMessage = params.arguments?.withMessage === true;

  const meta = { [SUBSCRIPTION_ID_KEY]: ctx.id };
  // The project list is read from projects.json, so a stream without a projectId looks again only every projectsMs.
  let known: string[] = [];
  let knownAt = -Infinity;
  const projectIds = () => {
    if (projectId) return [projectId];
    if (Date.now() - knownAt >= hub.projectsMs) {
      known = hub.store.list().map(p => p.id);
      knownAt = Date.now();
    }
    return known;
  };
  let positions: Positions;
  let truncated = false;
  const decoded = params.cursor ? decodeCursor(params.cursor) : undefined;
  if (!params.cursor) {
    positions = Object.fromEntries(projectIds().map(id => [id, hub.log.lastSeq(id)]));
  } else if (!decoded) {
    // Not a cursor we minted: start from now and say events may be missing.
    positions = Object.fromEntries(projectIds().map(id => [id, hub.log.lastSeq(id)]));
    truncated = true;
  } else {
    ({ start: positions, truncated } = hub.log.resume(projectIds(), decoded, params.maxAgeMs));
  }
  // The heartbeat is the liveness signal; keep it under common idle timeouts.
  const heartbeatMs = Math.min(60_000, Math.max(5_000, params.heartbeatMs ?? 30_000));

  let lastSentAt = Date.now();
  const send = async (method: string, body: Record<string, unknown>) => {
    await ctx.notify({ method, params: { ...body, _meta: meta } });
    lastSentAt = Date.now();
  };
  await send('notifications/events/active', { cursor: encodeCursor(positions), truncated, heartbeatMs });

  // Worker events match by the worker's label, task events by the sender's or the assignee's.
  const matchesLabels = (e: LoggedEvent) => !labels || (e.name === 'task.updated'
    ? labels.includes(String(e.data.from)) || labels.includes(String(e.data.to))
    : labels.includes(String(e.data.label)));
  // states and withMessage only narrow task.updated, and never hide a stalled flag.
  const matchesTaskFilter = (e: LoggedEvent) => e.name !== 'task.updated' || e.data.stalled === true
    || ((!states || states.includes(toShortState((e.data.status as { state: TaskState }).state))) && (!withMessage || Boolean(e.data.summary)));
  const matches = (e: LoggedEvent) => e.name === params.name && matchesLabels(e) && matchesTaskFilter(e);
  const sizes = new Map<string, number>();
  const drain = async () => {
    for (const id of projectIds()) {
      // A project created after the stream opened: all its events are new.
      if (!(id in positions)) positions[id] = 0;
      let size = -1;
      try { size = statSync(hub.log.file(id)).size; } catch { /* no log yet */ }
      if (size === sizes.get(id)) continue;
      sizes.set(id, size);
      for (const e of hub.log.after(id, positions[id])) {
        positions[id] = e.seq;
        // Every event carries a cursor; events of other types still move it on.
        if (matches(e)) await send('notifications/events/event', { eventId: e.eventId, name: e.name, timestamp: e.timestamp, data: e.data, cursor: encodeCursor(positions) });
      }
    }
    if (Date.now() - lastSentAt >= heartbeatMs) await send('notifications/events/heartbeat', { cursor: encodeCursor(positions) });
  };

  hub.opened();
  try {
    while (!ctx.signal.aborted) {
      try {
        await drain();
      } catch (error) {
        if (ctx.signal.aborted) break;
        await ctx.notify({ method: 'notifications/events/error', params: { error: { code: -32603, message: 'InternalError', data: { reason: (error as Error).message } }, _meta: meta } }).catch(() => undefined);
      }
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, hub.tailMs);
        ctx.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
  } finally {
    hub.closed();
  }
  return { _meta: meta };
}

export function eventTypeList() {
  return EVENT_TYPES.map(t => ({ name: t.name, description: t.description, delivery: ['push'], inputSchema: t.inputSchema, payloadSchema: t.payloadSchema }));
}

/** Adds events/list and events/stream to a server, and advertises the extension. */
export function registerEvents(server: Server, hub: EventHub): void {
  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } });
  server.setRequestHandler('events/list', { params: z.object({ cursor: z.string().optional() }).passthrough() }, async () => ({ events: eventTypeList() }));
  server.setRequestHandler('events/stream', { params: z.object({}).passthrough() }, async (params, ctx) =>
    serveStream(hub, params, {
      id: ctx.mcpReq.id,
      signal: ctx.mcpReq.signal,
      notify: n => ctx.mcpReq.notify(n as never),
    }));
}
