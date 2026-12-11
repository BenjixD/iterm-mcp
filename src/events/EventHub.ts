import { statSync } from 'node:fs';
import { z } from 'zod';
import { ProtocolError, type Server } from '@modelcontextprotocol/server';
import EventLog, { LoggedEvent, Positions, decodeCursor, encodeCursor } from './EventLog.js';
import { ProjectStore } from '../projects/index.js';
import { ATTENTION_KINDS } from './types.js';
import { eventPrompt, taskWakesOrchestrator } from './prompt.js';
import { TASK_STATE_NAMES, TASK_STATES, type TaskState, toTaskStateName } from '../protocol/index.js';

/**
 * MCP Events (SEP-3415, extension io.modelcontextprotocol/events): pushes
 * `task.updated` and `worker.attention` events to MCP clients, one
 * events/stream request per subscription, so an orchestrator can end its turn
 * and be woken. It only tails the per-project event logs, so a client that
 * resubscribes with its cursor gets what it missed.
 */

const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
const SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId';

const NOT_FOUND = -32023;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const MIN_HEARTBEAT_MS = 5_000;
const DEFAULT_HEARTBEAT_MS = 30_000;
const MAX_HEARTBEAT_MS = 60_000;

const PROMPT_PROPERTY = { type: 'string', description: 'Ready-made message for the orchestrator, added on delivery: a Code Mode automation can just `return { send: { prompt: input.event.data.prompt } }`.' };

const FOR_ORCHESTRATOR_PROPERTY = { type: 'boolean', description: 'Only what the orchestrator must act on (see the event). Omit or false for all.' };

const workerPayloadSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string' },
    label: { type: 'string', description: 'The worker\'s label in the project.' },
    sessionId: { type: 'string', description: 'The worker\'s iTerm pane.' },
    kind: { type: 'string', enum: [...ATTENTION_KINDS] },
    state: { type: 'string', description: 'The pane state when it was seen.' },
    reason: { type: 'string', description: 'Why it needs attention, or the prompt it shows.' },
    confidence: { type: 'string', enum: ['confirmed'] },
    prompt: PROMPT_PROPERTY,
  },
  required: ['projectId', 'label', 'sessionId', 'kind', 'state', 'confidence'],
};

/** Matches TaskEventData (events/types.ts). */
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
        state: { type: 'string', enum: [...TASK_STATES] },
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
    prompt: PROMPT_PROPERTY,
  },
  required: ['projectId', 'taskId', 'contextId', 'status', 'from', 'to', 'by'],
};

const inputSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string', description: 'Only this project\'s workers. Omit for every project.' },
    labels: { type: 'array', items: { type: 'string' }, description: 'Only these workers (by label).' },
    forOrchestrator: { ...FOR_ORCHESTRATOR_PROPERTY, description: 'Accepted for symmetry: every worker.attention is for the orchestrator.' },
  },
};

const taskInputSchema = {
  type: 'object',
  properties: {
    projectId: { type: 'string', description: 'Only this project\'s tasks. Omit for every project.' },
    labels: { type: 'array', items: { type: 'string' }, description: 'Only tasks sent by or assigned to these members (by label).' },
    states: { type: 'array', items: { type: 'string', enum: [...TASK_STATE_NAMES] }, description: 'Only changes that leave the task in one of these states, e.g. ["input-required","completed","failed","canceled"]. Omit for every state. Updates flagged stalled are always delivered.' },
    forOrchestrator: { ...FOR_ORCHESTRATOR_PROPERTY, description: 'Only changes the orchestrator must act on: addressed to it (`to: "orchestrator"`), leaving the task in input-required, auth-required, completed, failed, canceled or rejected, or flagged stalled; never its own changes (`by: "orchestrator"`). Don\'t combine with `states`, which drops a worker\'s message to the orchestrator. Omit or false for all.' },
    withMessage: { type: 'boolean', description: 'Only changes that came with a message (a summary). Omit or false for all. Updates flagged stalled are always delivered.' },
  },
};

const EVENT_TYPES: Array<{ name: 'worker.attention' | 'task.updated'; description: string; inputSchema: object; payloadSchema: object }> = [
  { name: 'worker.attention', description: 'A worker needs someone to act: it is waiting on a permission or trust prompt, can\'t use its model, its agent has exited (the pane shows a shell), it stopped for 10 minutes with a task still open, or it went quiet on a task without updating it (stalled).', inputSchema, payloadSchema: workerPayloadSchema },
  { name: 'task.updated', description: 'A task between members of a project was created or changed: new task, state change, reply, artifact, or flagged stalled..', inputSchema: taskInputSchema, payloadSchema: taskPayloadSchema },
];

interface HubOptions {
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
  arguments: z.object({ projectId: z.string().optional(), labels: z.array(z.string()).optional(), states: z.array(z.string()).optional(), withMessage: z.boolean().optional(), forOrchestrator: z.boolean().optional() }).passthrough().optional(),
  cursor: z.string().nullable().optional(),
  maxAgeMs: z.number().int().nonnegative().optional(),
  heartbeatMs: z.number().int().positive().optional(),
}).passthrough();

type Notify = (notification: { method: string; params: Record<string, unknown> }) => Promise<void>;

interface StreamContext {
  id: string | number;
  signal: AbortSignal;
  notify: Notify;
}

type StreamParamsData = z.infer<typeof StreamParams>;

/** What a subscriber asked to see. */
interface StreamFilter {
  eventName: string;
  labels?: string[];
  states?: string[];
  withMessage: boolean;
  forOrchestrator: boolean;
}

/** Checks the params of an events/stream request against the known events, projects and states. */
function parseStreamRequest(hub: EventHub, raw: unknown): { params: StreamParamsData; projectId?: string; filter: StreamFilter } {
  const parsed = StreamParams.safeParse(raw);
  if (!parsed.success) throw new ProtocolError(INVALID_PARAMS, 'InvalidParams', { reason: parsed.error.message });
  const params = parsed.data;
  if (!EVENT_TYPES.some(type => type.name === params.name)) throw new ProtocolError(NOT_FOUND, 'NotFound', { kind: 'event', name: params.name });
  const projectId = params.arguments?.projectId;
  if (projectId && !hub.store.get(projectId)) throw new ProtocolError(INVALID_PARAMS, 'InvalidParams', { reason: `Unknown project: ${projectId}` });
  const states = params.arguments?.states?.map(state => state.toLowerCase().replace(/^task_state_/, '').replace('_', '-'));
  const unknownState = states?.find(state => !(TASK_STATE_NAMES as readonly string[]).includes(state));
  if (unknownState) throw new ProtocolError(INVALID_PARAMS, 'InvalidParams', { reason: `Unknown task state: ${unknownState}. Use one of ${TASK_STATE_NAMES.join(', ')}.` });
  return { params, projectId, filter: { eventName: params.name, labels: params.arguments?.labels, states, withMessage: params.arguments?.withMessage === true, forOrchestrator: params.arguments?.forOrchestrator === true } };
}

/** Whether `event` is one the subscriber asked for. */
function matchesFilter(event: LoggedEvent, filter: StreamFilter): boolean {
  if (event.name !== filter.eventName) return false;
  const { labels, states, withMessage } = filter;
  // Worker events match by the worker's label, task events by the sender's or the assignee's.
  if (labels) {
    const matchesLabel = event.name === 'task.updated'
      ? labels.includes(String(event.data.from)) || labels.includes(String(event.data.to))
      : labels.includes(String(event.data.label));
    if (!matchesLabel) return false;
  }
  // forOrchestrator drops what the orchestrator need not act on (worker.attention is always for it).
  if (filter.forOrchestrator && event.name === 'task.updated' && !taskWakesOrchestrator(event.data)) return false;
  // states and withMessage only narrow task.updated, and never hide a stalled flag.
  if (event.name !== 'task.updated' || event.data.stalled === true) return true;
  const stateMatches = !states || states.includes(toTaskStateName((event.data.status as { state: TaskState }).state));
  return stateMatches && (!withMessage || Boolean(event.data.summary));
}

/** The event's data plus the ready-made `prompt`; the log itself doesn't store it. */
function withPrompt(event: LoggedEvent): Record<string, unknown> {
  const prompt = eventPrompt(event.name, event.data);
  return prompt === undefined ? event.data : { ...event.data, prompt };
}

/** Where a new stream starts reading: from its cursor if it has a valid one, else from now. */
function startingPositions(hub: EventHub, projectIds: string[], cursor: string | null | undefined, maxAgeMs: number | undefined): { positions: Positions; truncated: boolean } {
  const fromNow = () => Object.fromEntries(projectIds.map(id => [id, hub.log.lastSeq(id)]));
  if (!cursor) return { positions: fromNow(), truncated: false };
  const decoded = decodeCursor(cursor);
  // Not a cursor we minted: start from now and say events may be missing.
  if (!decoded) return { positions: fromNow(), truncated: true };
  const { start, truncated } = hub.log.resume(projectIds, decoded, maxAgeMs);
  return { positions: start, truncated };
}

/**
 * The ids of the projects a stream covers: its one project, else all of them.
 * The project list is read from projects.json, so it is looked at again only every projectsMs.
 */
function projectLister(hub: EventHub, projectId: string | undefined): () => string[] {
  let known: string[] = [];
  let knownAt = -Infinity;
  return () => {
    if (projectId) return [projectId];
    if (Date.now() - knownAt >= hub.projectsMs) {
      known = hub.store.list().map(project => project.id);
      knownAt = Date.now();
    }
    return known;
  };
}

function sleepUntilAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** Serves one events/stream request until it is cancelled. */
export async function serveStream(hub: EventHub, raw: unknown, ctx: StreamContext): Promise<Record<string, unknown>> {
  const { params, projectId, filter } = parseStreamRequest(hub, raw);

  const meta = { [SUBSCRIPTION_ID_KEY]: ctx.id };
  const projectIds = projectLister(hub, projectId);
  const { positions, truncated } = startingPositions(hub, projectIds(), params.cursor, params.maxAgeMs);
  // The heartbeat is the liveness signal; keep it under common idle timeouts.
  const heartbeatMs = Math.min(MAX_HEARTBEAT_MS, Math.max(MIN_HEARTBEAT_MS, params.heartbeatMs ?? DEFAULT_HEARTBEAT_MS));

  let lastSentAt = Date.now();
  const send = async (method: string, body: Record<string, unknown>) => {
    await ctx.notify({ method, params: { ...body, _meta: meta } });
    lastSentAt = Date.now();
  };
  await send('notifications/events/active', { cursor: encodeCursor(positions), truncated, heartbeatMs });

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
        if (matchesFilter(e, filter)) await send('notifications/events/event', { eventId: e.eventId, name: e.name, timestamp: e.timestamp, data: withPrompt(e), cursor: encodeCursor(positions) });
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
        await ctx.notify({ method: 'notifications/events/error', params: { error: { code: INTERNAL_ERROR, message: 'InternalError', data: { reason: (error as Error).message } }, _meta: meta } }).catch(() => undefined);
      }
      await sleepUntilAborted(hub.tailMs, ctx.signal);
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
