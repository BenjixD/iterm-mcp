import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { defaultHome } from './ProjectStore.js';
import EventLog, { withProjectLock } from './EventLog.js';
import { ITERM_META, TEAM_EXTENSION_URI, TERMINAL_STATES, messageText, toShortState } from './A2ATypes.js';
import type { Artifact, ItermMessageMeta, ItermTaskMeta, Message, Part, Role, Task, TaskState } from './A2ATypes.js';

/**
 * Tasks between members of a project (the "data plane" in
 * docs/a2a-design.md), stored as A2A v1.0 Task objects (src/A2ATypes.ts) so
 * an A2A protocol binding can serve them as they are.
 *
 * Every iterm-mcp process on the machine (one per Claude Code pane, one
 * shared by all opencode sessions) reads and writes the same files under
 * $ITERM_MCP_HOME/projects/<projectId>/:
 *
 * - tasks/<taskId>.json   one A2A Task per file, replaced atomically (tmp + rename)
 * - tasks.lock/           a mkdir lock (stale after ~10 s) around id allocation,
 *                         task writes and event-log appends, so concurrent
 *                         processes never collide on a task id or an event seq
 * - a2a-log.md            the human-readable team log (one line per change),
 *                         for a `tail -f` pane
 * - events.jsonl          the existing EventLog: every change appends a
 *                         `task.updated` event (TaskEventData)
 *
 * Ids: tasks created here get 'T-<n>' (n counts up per project), and tasks
 * mirrored from a remote A2A agent 'R-<n>' (the remote id is kept in
 * metadata). Ids are opaque strings everywhere else. Message and artifact ids are UUIDs
 * (crypto.randomUUID()). Timestamps are ISO 8601 UTC with 'Z'. Every Message
 * lists TEAM_EXTENSION_URI in `extensions`.
 *
 * The store does not decide who may do what; the tools do (docs/a2a-design.md,
 * "Tools"). It does reject changes to a task in a terminal state, except the
 * monitor's stalled flags.
 *
 * The exported types and the methods below are what TaskTools, WorkerMonitor
 * and the tests use.
 */

/** Content for a new message: plain text, or A2A parts. */
export type MessageContent = string | Part[];

/** An artifact to attach. artifactId is generated if missing. */
export type ArtifactInput = Omit<Artifact, 'artifactId'> & { artifactId?: string };

export interface CreateTaskInput {
  from: string;
  to: string;
  /** Absent for a remote (non-pane) member. */
  toSessionId?: string;
  /** The brief. Becomes history[0], role ROLE_USER. */
  message: MessageContent;
  /** Defaults to a new UUID. */
  contextId?: string;
  referenceTaskIds?: string[];
  /** Id prefix: 'T' (default) for tasks between members, 'R' for a task mirrored from a remote A2A agent. */
  idPrefix?: 'T' | 'R';
  /** Set on a task mirrored from a remote A2A agent. */
  remote?: NonNullable<ItermTaskMeta['remote']>;
}

export interface UpdateTaskInput {
  /** Who makes the change: a member label, or 'system'. */
  by: string;
  state?: TaskState;
  /**
   * Appended to history. Role is ROLE_AGENT if `by` is the assignee, else
   * ROLE_USER. If `state` changes too, the same message is also the new
   * status.message.
   */
  message?: MessageContent;
  artifacts?: ArtifactInput[];
  /** Monitor only. Any other update clears both flags. */
  stalled?: boolean;
  stallNudged?: boolean;
}

export interface TaskFilter {
  from?: string;
  to?: string;
  states?: TaskState[];
  ids?: string[];
  contextId?: string;
  /** Only tasks whose status.timestamp is at or after this (A2A ListTasks statusTimestampAfter). */
  statusTimestampAfter?: string;
  /** The caller doesn't need the order: skip the stat of each file and return the tasks in directory order. */
  unordered?: boolean;
}

/** Data of the `task.updated` event written to the project's EventLog on every create and update. */
export interface TaskEventData {
  projectId: string;
  taskId: string;
  contextId: string;
  /** The task's status after the change (A2A TaskStatusUpdateEvent.status). */
  status: { state: TaskState; timestamp: string };
  from: string;
  to: string;
  /** Who made this change. */
  by: string;
  /** First line of the message this change added, cut to ~120 chars. */
  summary?: string;
  /** artifactIds and names added by this change. */
  artifacts?: Array<{ artifactId: string; name?: string }>;
  stalled?: boolean;
}

/** On when ITERM_MCP_A2A=1. Every task_* tool, the monitor's task checks and the A2A team-file rules depend on this. */
export function a2aEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ITERM_MCP_A2A === '1';
}

/** The first line of `text`, cut to `max` characters with an ellipsis. */
export function summarize(text: string, max = 120): string {
  const line = text.trim().split(/\r?\n/, 1)[0].trim();
  return line.length > max ? `${line.slice(0, Math.max(0, max - 1)).trimEnd()}…` : line;
}

const PART_FIELDS = ['text', 'raw', 'url', 'data'] as const;

function toParts(content: MessageContent, what: string): Part[] {
  const parts: Part[] = typeof content === 'string' ? [{ text: content }] : content;
  if (!Array.isArray(parts) || parts.length === 0) throw new Error(`Invalid ${what}: at least one part is required`);
  for (const part of parts) {
    const set = PART_FIELDS.filter(f => part?.[f] !== undefined);
    if (set.length !== 1) throw new Error(`Invalid ${what}: a part needs exactly one of text, raw, url, data (got ${set.length})`);
  }
  return parts;
}

/** Ids end up in file names: no separators, no leading dot. */
function safeId(id: string): boolean {
  return typeof id === 'string' && /^[^/\\\0]+$/.test(id) && !id.startsWith('.');
}

function checkProjectId(projectId: string): void {
  if (!safeId(projectId)) throw new Error(`Invalid project id: ${JSON.stringify(projectId)}`);
}

const pad = (s: string, n: number) => s.padEnd(n);
const clock = (d: Date) => [d.getHours(), d.getMinutes(), d.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');

export default class TaskStore {
  private readonly home: string;
  private readonly events: EventLog;

  constructor(home: string = defaultHome()) {
    this.home = home;
    this.events = new EventLog(home);
  }

  private projectDir(projectId: string): string {
    checkProjectId(projectId);
    return join(this.home, 'projects', projectId);
  }

  private tasksDir(projectId: string): string {
    return join(this.projectDir(projectId), 'tasks');
  }

  private taskFile(projectId: string, taskId: string): string {
    return join(this.tasksDir(projectId), `${taskId}.json`);
  }

  /** Path of the human-readable team log (for a `tail -f` pane). */
  logPath(projectId: string): string {
    return join(this.projectDir(projectId), 'a2a-log.md');
  }

  private read(projectId: string, taskId: string): Task | undefined {
    if (!safeId(taskId)) return undefined;
    try {
      return JSON.parse(readFileSync(this.taskFile(projectId, taskId), 'utf8')) as Task;
    } catch (e: any) {
      if (e?.code === 'ENOENT') return undefined;
      throw e;
    }
  }

  /** Atomic: readers see the old file or the new one, never half of it. */
  private write(projectId: string, task: Task): void {
    const file = this.taskFile(projectId, task.id);
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify(task, null, 2) + '\n');
    renameSync(tmp, file);
  }

  private nextId(projectId: string, prefix: 'T' | 'R'): string {
    let max = 0;
    for (const name of readdirSync(this.tasksDir(projectId))) {
      const m = /^([TR])-(\d+)\.json$/.exec(name);
      if (m && m[1] === prefix) max = Math.max(max, Number(m[2]));
    }
    return `${prefix}-${max + 1}`;
  }

  private message(task: Pick<Task, 'id' | 'contextId'>, role: Role, from: string, content: MessageContent, referenceTaskIds?: string[]): Message {
    const msg: Message = {
      messageId: randomUUID(),
      ...(task.contextId ? { contextId: task.contextId } : {}),
      taskId: task.id,
      role,
      parts: toParts(content, 'message'),
      metadata: { [ITERM_META]: { from } satisfies ItermMessageMeta },
      extensions: [TEAM_EXTENSION_URI],
    };
    if (referenceTaskIds?.length) msg.referenceTaskIds = [...referenceTaskIds];
    return msg;
  }

  /** The log line, the task.updated event; called with the lock held. */
  private record(task: Task, by: string, label: string, arrowTo: string | undefined, text: string, now: Date, event: Partial<TaskEventData>): void {
    const meta = task.metadata![ITERM_META] as ItermTaskMeta;
    const who = arrowTo ? `${by} → ${arrowTo}` : by;
    const line = `${clock(now)}  ${pad(who, 17)}  ${task.id} ${pad(label, 14)}  ${text}`.trimEnd() + '\n';
    appendFileSync(this.logPath(meta.projectId), line);
    const data: TaskEventData = {
      projectId: meta.projectId,
      taskId: task.id,
      contextId: task.contextId ?? '',
      status: { state: task.status.state, timestamp: task.status.timestamp ?? now.toISOString() },
      from: meta.from,
      to: meta.to,
      by,
      ...event,
    };
    this.events.append(meta.projectId, 'task.updated', data as unknown as Record<string, unknown>, now);
  }

  /** Creates a task in TASK_STATE_SUBMITTED with the next free 'T-<n>' (or 'R-<n>') id. Writes the log line and a task.updated event. */
  create(projectId: string, input: CreateTaskInput): Task {
    const dir = this.projectDir(projectId);
    return withProjectLock(dir, () => {
      mkdirSync(this.tasksDir(projectId), { recursive: true });
      const now = new Date();
      const stamp = now.toISOString();
      const id = this.nextId(projectId, input.idPrefix ?? 'T');
      const contextId = input.contextId ?? randomUUID();
      const brief = this.message({ id, contextId }, 'ROLE_USER', input.from, input.message, input.referenceTaskIds);
      const meta: ItermTaskMeta = {
        projectId,
        from: input.from,
        to: input.to,
        ...(input.toSessionId ? { toSessionId: input.toSessionId } : {}),
        createdAt: stamp,
        ...(input.remote ? { remote: input.remote } : {}),
      };
      const task: Task = {
        id,
        contextId,
        status: { state: 'TASK_STATE_SUBMITTED', timestamp: stamp },
        history: [brief],
        metadata: { [ITERM_META]: meta },
      };
      this.write(projectId, task);
      const text = summarize(messageText(brief));
      this.record(task, input.from, 'submitted', input.to, text, now, { summary: text || undefined });
      return task;
    });
  }

  get(projectId: string, taskId: string): Task | undefined {
    checkProjectId(projectId);
    return this.read(projectId, taskId);
  }

  /** Most recently updated first (A2A ListTasks order), unless the filter says `unordered`. Only tasks that pass the filter are stat'ed. */
  list(projectId: string, filter: TaskFilter = {}): Task[] {
    const dir = this.tasksDir(projectId);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e: any) {
      if (e?.code === 'ENOENT') return [];
      throw e;
    }
    const after = filter.statusTimestampAfter === undefined ? undefined : Date.parse(filter.statusTimestampAfter);
    const found: Array<{ task: Task; updated: number; n: number }> = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      let task: Task;
      const file = join(dir, name);
      try {
        task = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        continue; // replaced or removed while we listed
      }
      const meta = task.metadata?.[ITERM_META] as ItermTaskMeta | undefined;
      if (filter.from !== undefined && meta?.from !== filter.from) continue;
      if (filter.to !== undefined && meta?.to !== filter.to) continue;
      if (filter.states && !filter.states.includes(task.status.state)) continue;
      if (filter.ids && !filter.ids.includes(task.id)) continue;
      if (filter.contextId !== undefined && task.contextId !== filter.contextId) continue;
      if (after !== undefined && !(Date.parse(task.status.timestamp ?? '') >= after)) continue;
      let updated = 0;
      if (!filter.unordered) {
        try {
          updated = statSync(file).mtimeMs;
        } catch {
          continue; // removed while we listed
        }
      }
      found.push({ task, updated, n: Number(/^[TR]-(\d+)$/.exec(task.id)?.[1] ?? 0) });
    }
    if (filter.unordered) return found.map(f => f.task);
    found.sort((a, b) => b.updated - a.updated || b.n - a.n || (a.task.id < b.task.id ? 1 : -1));
    return found.map(f => f.task);
  }

  /**
   * Applies the change under the project lock, sets status.timestamp when the
   * state changes, clears stalled/stallNudged unless the input sets them,
   * writes the log line and a task.updated event. Throws if the task doesn't
   * exist, or is terminal and the change is more than the stalled flags.
   *
   * Naming a state, even the current one, is a new status: it gets a new
   * timestamp and the message as status.message. An input that only sets
   * stalled or stallNudged (the monitor) leaves the other flag as it is.
   */
  update(projectId: string, taskId: string, input: UpdateTaskInput): Task {
    return withProjectLock(this.projectDir(projectId), () => {
      const task = this.read(projectId, taskId);
      if (!task) throw new Error(`TaskNotFoundError: task ${taskId} not found in project ${projectId}`);
      const meta = task.metadata![ITERM_META] as ItermTaskMeta;
      const hasContent = input.state !== undefined || input.message !== undefined || (input.artifacts?.length ?? 0) > 0;
      if (hasContent && TERMINAL_STATES.includes(task.status.state)) {
        throw new Error(`UnsupportedOperationError: task ${taskId} is ${toShortState(task.status.state)} and can't be changed`);
      }
      const flagsOnly = !hasContent && (input.stalled !== undefined || input.stallNudged !== undefined);
      const now = new Date();
      const stamp = now.toISOString();
      const isAssignee = input.by === meta.to;

      const message = input.message === undefined
        ? undefined
        : this.message(task, isAssignee ? 'ROLE_AGENT' : 'ROLE_USER', input.by, input.message);

      const added: Artifact[] = [];
      const known = new Set((task.artifacts ?? []).map(a => a.artifactId));
      for (const a of input.artifacts ?? []) {
        const artifactId = a.artifactId ?? randomUUID();
        if (known.has(artifactId)) throw new Error(`Invalid artifact: artifactId ${artifactId} already exists in task ${taskId}`);
        known.add(artifactId);
        added.push({ ...a, artifactId, parts: toParts(a.parts, 'artifact') });
      }

      if (message) task.history = [...(task.history ?? []), message];
      if (added.length) task.artifacts = [...(task.artifacts ?? []), ...added];
      if (input.state !== undefined) {
        task.status = { state: input.state, ...(message ? { message } : {}), timestamp: stamp };
      }

      const flags: Record<string, unknown> = { ...meta };
      if (!flagsOnly) {
        delete flags.stalled;
        delete flags.stallNudged;
      }
      for (const key of ['stalled', 'stallNudged'] as const) {
        if (input[key] === true) flags[key] = true;
        else if (input[key] === false) delete flags[key];
      }
      task.metadata![ITERM_META] = flags;

      const fromSender = !isAssignee && input.by !== 'system';
      let label: string;
      if (flagsOnly) label = input.stalled === true ? 'stalled' : input.stallNudged === true ? 'nudged' : 'unstalled';
      else if (input.state !== undefined) {
        label = fromSender && message && input.state === 'TASK_STATE_WORKING' ? 'reply' : toShortState(input.state);
      } else label = message && fromSender ? 'reply' : 'update';

      // The arrow marks a change addressed to the other side: a question, a reply, a cancel.
      const directed = ['input-required', 'auth-required', 'reply'].includes(label) || (label === 'canceled' && fromSender);
      const counterpart = isAssignee ? meta.from : meta.to;
      const names = added.map(a => a.name ?? a.artifactId);
      const text = [summarize(messageText(message)), names.length ? `[${names.join(', ')}]` : ''].filter(Boolean).join(' ');

      this.write(projectId, task);
      const summary = message ? summarize(messageText(message)) : '';
      this.record(task, input.by, label, directed ? counterpart : undefined, text, now, {
        ...(summary ? { summary } : {}),
        ...(added.length ? { artifacts: added.map(a => ({ artifactId: a.artifactId, ...(a.name ? { name: a.name } : {}) })) } : {}),
        ...(flags.stalled === true || input.stalled === false ? { stalled: flags.stalled === true } : {}),
      });
      return task;
    });
  }
}
