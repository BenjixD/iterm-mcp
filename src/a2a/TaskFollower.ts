import { isTerminalState } from '../protocol/types.js';
import type { StreamResponse } from '../protocol/types.js';
import type { A2AClient } from './A2AClient.js';
import { A2AClientError } from './A2AClient.js';
import { TaskMirror, mapState } from './TaskMirror.js';

/**
 * Keeps a TaskMirror up to date while its remote task is open: SSE
 * (SubscribeToTask) if the agent's card says it streams, else GetTask polling,
 * 2 s backing off to 30 s, until the task is terminal. Writing to the
 * TaskStore is the mirror's job.
 */

const POLL_MIN_MS = 2_000;
const POLL_MAX_MS = 30_000;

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
          if (isTerminalState(mapState(task.status.state)) || mirror.localTerminal()) break;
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
