import { TERMINAL_STATES, ITERM_META, messageText } from '../A2ATypes.js';
import type { Artifact, ItermMessageMeta, Message, Part, StreamResponse, Task, TaskArtifactUpdateEvent, TaskState, TaskStatus, TaskStatusUpdateEvent } from '../A2ATypes.js';
import type TaskStore from '../TaskStore.js';
import type { A2AClient } from './client.js';
import { A2AClientError } from './client.js';

/**
 * Following a task on a remote A2A agent (docs/a2a-phase2.md, section 4).
 *
 * TaskMirror turns what the remote agent reports (a Task, or the status and
 * artifact events of a stream) into TaskStore.update calls made by the
 * remote's label, so task.updated events, task_wait and the team log work as
 * for a pane. TaskFollower keeps a mirror up to date: SSE (SubscribeToTask)
 * if the card says streaming, else GetTask polling, 2 s backing off to 30 s,
 * until the task is terminal.
 */

export const POLL_MIN_MS = 2_000;
export const POLL_MAX_MS = 30_000;

const REMOTE_STATES: Record<string, TaskState> = {
  submitted: 'TASK_STATE_SUBMITTED',
  working: 'TASK_STATE_WORKING',
  input_required: 'TASK_STATE_INPUT_REQUIRED',
  auth_required: 'TASK_STATE_AUTH_REQUIRED',
  completed: 'TASK_STATE_COMPLETED',
  failed: 'TASK_STATE_FAILED',
  canceled: 'TASK_STATE_CANCELED',
  cancelled: 'TASK_STATE_CANCELED',
  rejected: 'TASK_STATE_REJECTED',
};

/** A remote state as one of ours; accepts the v1.0 names and the older lowercase ones. Unknown or unspecified: undefined. */
export function mapState(state: unknown): TaskState | undefined {
  if (typeof state !== 'string') return undefined;
  const key = state.replace(/^TASK_STATE_/, '').toLowerCase().replace(/-/g, '_');
  return REMOTE_STATES[key];
}

export const isTerminal = (state: TaskState | undefined): boolean => state !== undefined && TERMINAL_STATES.includes(state);

const PART_FIELDS = ['text', 'raw', 'url', 'data'] as const;

/** The parts of a remote message that the store accepts (exactly one of text, raw, url, data each). */
function usableParts(parts: unknown): Part[] {
  if (!Array.isArray(parts)) return [];
  return parts.filter((p): p is Part => typeof p === 'object' && p !== null && PART_FIELDS.filter(f => (p as Part)[f] !== undefined).length === 1);
}

const textKey = (parts: Part[]) => messageText({ parts } as Message);

export class TaskMirror {
  /** Remote message ids already in the local task. */
  private readonly seen = new Set<string>();
  private primed = false;
  /** Artifact chunks of a stream, kept until their last chunk. */
  private readonly pending = new Map<string, Artifact>();

  constructor(
    private readonly store: TaskStore,
    readonly projectId: string,
    readonly localId: string,
    /** The remote member's label: the `by` of every change. */
    readonly label: string,
  ) {}

  local(): Task | undefined {
    return this.store.get(this.projectId, this.localId);
  }

  localTerminal(): boolean {
    const task = this.local();
    return !task || isTerminal(task.status.state);
  }

  /**
   * After a restart nothing is known about which remote messages are already
   * mirrored: match the agent messages in the local task by text.
   */
  private prime(local: Task, remoteMessages: Message[]): void {
    if (this.primed) return;
    this.primed = true;
    const counts = new Map<string, number>();
    for (const m of local.history ?? []) {
      const from = (m.metadata?.[ITERM_META] as Partial<ItermMessageMeta> | undefined)?.from;
      if (from !== this.label) continue;
      const key = messageText(m);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    if (counts.size === 0) return;
    for (const m of remoteMessages) {
      const key = messageText(m);
      const n = counts.get(key) ?? 0;
      if (n > 0) {
        counts.set(key, n - 1);
        this.seen.add(m.messageId);
      }
    }
  }

  private write(input: Parameters<TaskStore['update']>[2]): void {
    this.store.update(this.projectId, this.localId, input);
  }

  /** Mirrors one agent message, if it is new and usable. */
  private message(m: Message): boolean {
    if (this.seen.has(m.messageId)) return false;
    this.seen.add(m.messageId);
    const parts = usableParts(m.parts);
    if (parts.length === 0) return false;
    this.write({ by: this.label, message: parts });
    return true;
  }

  /**
   * Brings the local task in step with a remote Task: new agent messages from
   * its history, then the state (with the status message) and new artifacts
   * in one update. Returns true if anything changed.
   */
  applyTask(remote: Task): boolean {
    return this.apply({
      history: remote.history,
      status: remote.status,
      artifacts: remote.artifacts,
    });
  }

  applyMessage(message: Message): boolean {
    const local = this.local();
    if (!local || isTerminal(local.status.state) || message.role !== 'ROLE_AGENT') return false;
    this.prime(local, [message]);
    return this.message(message);
  }

  applyStatusUpdate(event: TaskStatusUpdateEvent): boolean {
    const flushed = this.takePending();
    return this.apply({ status: event.status, artifacts: flushed });
  }

  /** Keeps the chunk; it goes to the store at lastChunk, at the next terminal status, or when the stream ends (flush). */
  applyArtifactUpdate(event: TaskArtifactUpdateEvent): boolean {
    const incoming = event.artifact;
    if (!incoming?.artifactId) return false;
    const held = this.pending.get(incoming.artifactId);
    const parts = usableParts(incoming.parts);
    if (event.append && held) held.parts = [...held.parts, ...parts];
    else this.pending.set(incoming.artifactId, { ...incoming, parts });
    if (event.lastChunk !== true) return false;
    const done = this.pending.get(incoming.artifactId)!;
    this.pending.delete(incoming.artifactId);
    return this.apply({ artifacts: [done] });
  }

  /** Writes artifacts still waiting for a last chunk. */
  flush(): boolean {
    const rest = this.takePending();
    return rest.length ? this.apply({ artifacts: rest }) : false;
  }

  private takePending(): Artifact[] {
    const all = [...this.pending.values()];
    this.pending.clear();
    return all;
  }

  private apply(delta: { history?: Message[]; status?: TaskStatus; artifacts?: Artifact[] }): boolean {
    const local = this.local();
    if (!local || isTerminal(local.status.state)) return false;
    const statusMessage = delta.status?.message && delta.status.message.role === 'ROLE_AGENT' ? delta.status.message : undefined;
    const agentMessages = (delta.history ?? []).filter(m => m.role === 'ROLE_AGENT');
    this.prime(local, statusMessage ? [...agentMessages, statusMessage] : agentMessages);

    let changed = false;
    for (const m of agentMessages) {
      if (statusMessage && m.messageId === statusMessage.messageId) continue;
      if (this.message(m)) changed = true;
    }

    const state = mapState(delta.status?.state);
    const stateChanged = state !== undefined && state !== local.status.state;
    let message: Part[] | undefined;
    if (statusMessage && !this.seen.has(statusMessage.messageId)) {
      this.seen.add(statusMessage.messageId);
      const parts = usableParts(statusMessage.parts);
      if (parts.length) message = parts;
    }
    const known = new Set((this.local()?.artifacts ?? []).map(a => a.artifactId));
    const artifacts = (delta.artifacts ?? [])
      .filter(a => a?.artifactId && !known.has(a.artifactId))
      .map(a => ({ ...a, parts: usableParts(a.parts) }))
      .filter(a => a.parts.length > 0);
    if (stateChanged || message || artifacts.length) {
      this.write({
        by: this.label,
        ...(stateChanged ? { state } : {}),
        ...(message ? { message } : {}),
        ...(artifacts.length ? { artifacts } : {}),
      });
      changed = true;
    }
    return changed;
  }
}

export interface FollowerOptions {
  mirror: TaskMirror;
  /** The client to use now; may fetch the card or read the Keychain, and may throw. */
  client: () => Promise<A2AClient>;
  remoteTaskId: string;
  /** A request or the whole attempt failed. */
  onFailure: (error: Error) => void;
  /** An attempt worked. */
  onSuccess: () => void;
  minDelayMs?: number;
  maxDelayMs?: number;
}

/** Follows one remote task until it is terminal (or stop()). */
export class TaskFollower {
  private stopped = false;
  private abort = new AbortController();
  private wakeUp?: () => void;
  private noStream = false;
  private readonly min: number;
  private readonly max: number;
  private delay: number;
  readonly done: Promise<void>;

  constructor(private readonly options: FollowerOptions) {
    this.min = options.minDelayMs ?? POLL_MIN_MS;
    this.max = options.maxDelayMs ?? POLL_MAX_MS;
    this.delay = this.min;
    this.done = this.run();
  }

  stop(): void {
    this.stopped = true;
    this.abort.abort();
    this.wakeUp?.();
  }

  get active(): boolean {
    return !this.stopped;
  }

  /** Look now and start the back-off over: something happened on our side (a reply). */
  wake(): void {
    this.delay = this.min;
    this.wakeUp?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(done, ms);
      timer.unref?.();
      const self = this;
      function done() {
        clearTimeout(timer);
        self.wakeUp = undefined;
        resolve();
      }
      this.wakeUp = done;
    });
  }

  private async run(): Promise<void> {
    const { mirror, remoteTaskId } = this.options;
    try {
      while (!this.stopped && !mirror.localTerminal()) {
        let changed = false;
        try {
          const client = await this.options.client();
          const task = await client.getTask(remoteTaskId);
          changed = mirror.applyTask(task);
          this.options.onSuccess();
          if (isTerminal(mapState(task.status.state)) || mirror.localTerminal()) break;
          if (client.streaming && !this.noStream && !this.stopped) {
            changed = (await this.stream(client)) || changed;
            if (mirror.localTerminal()) break;
          }
        } catch (error) {
          if (this.stopped) break;
          if (error instanceof A2AClientError && error.name === 'UnsupportedOperationError') this.noStream = true;
          else this.fail(error as Error);
        }
        if (this.stopped) break;
        this.delay = changed ? this.min : Math.min(this.delay * 2, this.max);
        await this.sleep(this.delay);
      }
    } finally {
      this.stopped = true;
    }
  }

  /** Reports a failure; the report itself failing (a store error) must not end the loop or reject done. */
  private fail(error: Error): void {
    try {
      this.options.onFailure(error);
    } catch {
      // keep following; the next attempt reports again
    }
  }

  /** Reads one SubscribeToTask stream to its end. Returns true if it changed the task. */
  private async stream(client: A2AClient): Promise<boolean> {
    const { mirror, remoteTaskId } = this.options;
    let changed = false;
    try {
      for await (const event of client.subscribeToTask(remoteTaskId, this.abort.signal)) {
        changed = this.handle(event) || changed;
        if (mirror.localTerminal()) break;
      }
    } finally {
      changed = mirror.flush() || changed;
    }
    return changed;
  }

  private handle(event: StreamResponse): boolean {
    const { mirror } = this.options;
    if (event.task) return mirror.applyTask(event.task);
    if (event.statusUpdate) return mirror.applyStatusUpdate(event.statusUpdate);
    if (event.artifactUpdate) return mirror.applyArtifactUpdate(event.artifactUpdate);
    if (event.message) return mirror.applyMessage(event.message);
    return false;
  }
}
