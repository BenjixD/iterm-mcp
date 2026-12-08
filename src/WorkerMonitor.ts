import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import EventLog from './EventLog.js';
import ProjectStore, { Project } from './ProjectStore.js';
import { PaneRead } from './ItermScript.js';
import { PaneReading, readPane } from './PaneState.js';
import SessionIO, { detectApprovalPrompt } from './SessionIO.js';
import TaskStore from './TaskStore.js';
import { TEAM_EXTENSION_URI, ItermTaskMeta, Task } from './A2ATypes.js';

/**
 * Watches the agent panes of projects and writes worker events to each
 * project's event log. It runs in the A2A daemon (src/a2a/daemon.ts), one
 * per $ITERM_MCP_HOME, which polls it for every project with agent panes:
 *
 * - worker.attention: someone has to act: a permission or trust prompt, a
 *   model opencode can't use, an agent whose process has quit (exited), or
 *   an agent that stopped for a long time with a task still open.
 *
 * It also looks for stalled tasks (docs/a2a-design.md, "Events and the
 * monitor"): an agent pane idle for a minute while it has an open task nobody
 * updated gets one nudge; if it is still idle and the task still not updated
 * two minutes later, the task is flagged stalled and worker.attention (kind
 * stalled) is written. The orchestrator is never nudged or flagged.
 *
 * Only confirmed readings count: the same reading on two polls in a row.
 * Low-confidence states (unsent, starting) never produce events. What was
 * last reported for each pane is saved next to the log, so a restarted
 * server neither repeats old events nor misses a change made while it was
 * down.
 */

export const WORKER_EVENTS = ['worker.attention'] as const;
export type WorkerEventName = (typeof WORKER_EVENTS)[number];

export type AttentionKind = 'approval' | 'model-unavailable' | 'exited' | 'stopped' | 'stalled';

export interface WorkerEventData {
  projectId: string;
  label: string;
  sessionId: string;
  /** What happened: approval, model-unavailable, exited, stopped, stalled. */
  kind: AttentionKind;
  /** The pane's state when it was seen. */
  state: string;
  /** Why the pane is in this state, or the prompt it shows (for stalled: the task id). */
  reason?: string;
  /** Always "confirmed": seen on two polls in a row. */
  confidence: 'confirmed';
}

interface PaneMemory {
  /** The attention condition last reported, so it isn't repeated while it lasts. */
  attentionKey?: string;
  /** When the agent was last seen working. */
  lastWorkAt?: number;
  /** When it was first seen idle after working. */
  idleSince?: number;
  /** Open tasks of this pane while it is idle: when each was first seen unchanged. Cleared when the pane works. */
  watch?: Record<string, { sig: string; since: number }>;
  /** The nudge sent for a task, and what the task looked like then. */
  nudge?: { taskId: string; at: number; sig: string };
}

interface MonitorFile {
  panes: Record<string, PaneMemory>;
}

export interface MonitorDeps {
  store: ProjectStore;
  log: EventLog;
  /**
   * Ids of the panes that are open. Optional: without it, a pane that
   * readScreens reports as not found is not open, which saves listing every
   * session on every poll.
   */
  livePanes?: () => Promise<Set<string>>;
  /**
   * Reads the last `tailLines` lines of each pane, ideally with one
   * AppleScript (readPanes). A pane that can't be read gets an error entry and
   * doesn't affect the others; reject only if nothing could be read.
   */
  readScreens: (sessionIds: string[], tailLines: number) => Promise<Map<string, PaneRead>>;
  now?: () => number;
  /** The task store. Default: the store under the log's home. */
  tasks?: Pick<TaskStore, 'list' | 'update'>;
  /** Types text into a pane; false if it could not. Default: SessionIO. */
  send?: (sessionId: string, text: string) => Promise<boolean>;
  /** Has the agent in this pane quit (a shell runs in it)? Default: never. */
  agentExited?: (sessionId: string) => Promise<boolean>;
  /** agentExited for many panes at once (one process listing instead of one each); the ones that quit. Preferred over agentExited. */
  agentsExited?: (sessionIds: string[]) => Promise<Set<string>>;
}

export interface MonitorOptions {
  /** An agent idle this long after working, with a task still open, is reported as stopped. Default 10 minutes. */
  stoppedMs?: number;
  /** An idle agent with an open, unchanged task is nudged after this long. Default 60 seconds. */
  taskIdleMs?: number;
  /** A nudged task still unchanged, with its agent still idle, is flagged stalled after this long. Default 2 minutes. */
  stallMs?: number;
}

/**
 * How much of each pane the monitor reads: the same as wait_for_sessions at
 * least. The UI is recognised from the bottom 12 lines, and an unsent brief or
 * a reply is looked for above them.
 */
export const MONITOR_TAIL_LINES = 400;

const OPEN_STATES = ['TASK_STATE_SUBMITTED', 'TASK_STATE_WORKING'] as const;

/** Typed into an idle agent's pane; it starts its own marker, so no "[from …]" is added. */
export const stallNudgeText = (taskId: string) =>
  `[iterm-mcp] You stopped without updating task ${taskId}. Call task_update for it: working, input-required, completed or failed.`;

/** What an update changes: the monitor's own flag updates don't. */
const taskSig = (t: Task) => JSON.stringify([t.status.state, t.status.timestamp, t.history?.length ?? 0, t.artifacts?.length ?? 0]);

const stateFile = (home: string, projectId: string) => join(home, 'projects', projectId, 'monitor.json');

export default class WorkerMonitor {
  private deps: MonitorDeps;
  private stoppedMs: number;
  private taskIdleMs: number;
  private stallMs: number;
  private taskStore?: Pick<TaskStore, 'list' | 'update'>;
  /** The reading seen on the last poll, per pane, for confirmation. */
  private lastKey = new Map<string, string>();

  constructor(deps: MonitorDeps, options: MonitorOptions = {}) {
    this.deps = deps;
    this.stoppedMs = options.stoppedMs ?? 10 * 60_000;
    this.taskIdleMs = options.taskIdleMs ?? 60_000;
    this.stallMs = options.stallMs ?? 2 * 60_000;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private load(projectId: string): MonitorFile {
    const file = stateFile(this.deps.log.home, projectId);
    if (!existsSync(file)) return { panes: {} };
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return { panes: typeof parsed?.panes === 'object' && parsed.panes ? parsed.panes : {} };
    } catch {
      return { panes: {} };
    }
  }

  private save(projectId: string, data: MonitorFile): void {
    const file = stateFile(this.deps.log.home, projectId);
    mkdirSync(join(this.deps.log.home, 'projects', projectId), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    renameSync(tmp, file);
  }

  /** Looks at every live agent pane of the given projects (all if omitted) once. Returns the events written. */
  async poll(projectIds?: string[]): Promise<number> {
    const projects = this.deps.store.list().filter(p => (!projectIds || projectIds.includes(p.id)) && p.sessions.some(s => s.kind === 'agent'));
    if (projects.length === 0) return 0;
    const live = await this.deps.livePanes?.();
    // Remote members (kind 'remote') have no pane: the remote gateway follows their tasks.
    const agentsOf = new Map(projects.map(p => [p.id, p.sessions.filter(s => s.kind === 'agent' && (!live || live.has(s.sessionId)))]));
    const ids = [...new Set([...agentsOf.values()].flatMap(agents => agents.map(a => a.sessionId)))];
    if (ids.length === 0) return 0;
    // One read for every project. Panes that are gone come back as errors and are skipped.
    let reads: Map<string, PaneRead>;
    try {
      reads = await this.deps.readScreens(ids, MONITOR_TAIL_LINES);
    } catch {
      return 0;
    }
    const readable = ids.filter(id => {
      const read = reads.get(id);
      return read && !('error' in read);
    });
    const exited = await this.exitedAmong(readable);
    let written = 0;
    for (const project of projects) written += await this.pollProject(project, agentsOf.get(project.id) ?? [], reads, exited);
    return written;
  }

  /** The panes among `ids` whose agent has quit. */
  private async exitedAmong(ids: string[]): Promise<Set<string>> {
    const { agentsExited, agentExited } = this.deps;
    if (ids.length === 0) return new Set();
    if (agentsExited) return agentsExited(ids).catch(() => new Set<string>());
    if (!agentExited) return new Set();
    const exited = await Promise.all(ids.map(async id => ((await agentExited(id).catch(() => false)) === true ? id : undefined)));
    return new Set(exited.filter((id): id is string => id !== undefined));
  }

  private async pollProject(project: Project, agents: Project['sessions'], reads: Map<string, PaneRead>, exitedPanes: Set<string>): Promise<number> {
    if (agents.length === 0) return 0;
    const memory = this.load(project.id);
    let written = 0;
    let changed = false;
    // The open tasks of the project by assignee, listed once per poll and only if an idle agent needs them.
    let openTasks: Map<string, Task[]> | undefined;
    const openFor = (label: string): Task[] => {
      if (!openTasks) {
        openTasks = new Map();
        for (const task of this.tasks().list(project.id, { states: [...OPEN_STATES] })) {
          const to = (task.metadata?.[TEAM_EXTENSION_URI] as ItermTaskMeta | undefined)?.to;
          if (to !== undefined) openTasks.set(to, [...(openTasks.get(to) ?? []), task]);
        }
      }
      return openTasks.get(label) ?? [];
    };
    for (const agent of agents) {
      const read = reads.get(agent.sessionId);
      if (!read || 'error' in read) continue;
      const screen = read.contents;
      const approval = detectApprovalPrompt(screen);
      const reading = readPane(screen, approval !== null, exitedPanes.has(agent.sessionId));
      if (!reading.state) continue;
      const key = `${reading.state}\u0000${approval?.split('\n')[0] ?? ''}`;
      const confirmed = this.lastKey.get(agent.sessionId) === key;
      this.lastKey.set(agent.sessionId, key);
      if (!confirmed) continue;

      const pane = memory.panes[agent.sessionId] ?? {};
      const before = JSON.stringify(pane);
      const emit = (name: WorkerEventName, data: Omit<WorkerEventData, 'projectId' | 'label' | 'sessionId' | 'confidence'>) => {
        this.deps.log.append(project.id, name, { projectId: project.id, label: agent.label, sessionId: agent.sessionId, confidence: 'confirmed', ...stripUndefined(data) });
        written++;
      };
      const hasOpenTask = () => {
        try {
          return openFor(agent.label).some(t => ((t.metadata?.[TEAM_EXTENSION_URI] as ItermTaskMeta | undefined)?.toSessionId ?? agent.sessionId) === agent.sessionId);
        } catch {
          return false;
        }
      };
      this.react(reading, approval, pane, emit, hasOpenTask);
      try {
        await this.checkTasks(project, agent, reading, approval, pane, emit, openFor);
      } catch {
        // The store or the pane failed this round; the next poll tries again.
      }
      memory.panes[agent.sessionId] = pane;
      if (JSON.stringify(pane) !== before) changed = true;
    }
    if (changed || written) this.save(project.id, memory);
    return written;
  }

  private react(
    reading: PaneReading,
    approval: string | null,
    pane: PaneMemory,
    emit: (name: WorkerEventName, data: Omit<WorkerEventData, 'projectId' | 'label' | 'sessionId' | 'confidence'>) => void,
    hasOpenTask: () => boolean,
  ): void {
    const now = this.now();
    const state = reading.state!;

    if (state !== 'exited' && pane.attentionKey === 'exited') pane.attentionKey = undefined;

    if (state === 'working') {
      pane.lastWorkAt = now;
      pane.idleSince = undefined;
      pane.attentionKey = undefined;
      return;
    }

    if (state === 'exited') {
      if (pane.attentionKey !== 'exited') {
        pane.attentionKey = 'exited';
        emit('worker.attention', { kind: 'exited', state, reason: reading.reason });
      }
      return;
    }

    if (state === 'approval') {
      const prompt = approval ?? '';
      const key = `approval:${prompt.split('\n')[0]}`;
      if (pane.attentionKey !== key) {
        pane.attentionKey = key;
        emit('worker.attention', { kind: 'approval', state, reason: prompt.slice(0, 600) });
      }
      return;
    }

    if (state === 'model-unavailable') {
      const key = 'model-unavailable';
      if (pane.attentionKey !== key) {
        pane.attentionKey = key;
        emit('worker.attention', { kind: 'model-unavailable', state, reason: reading.reason });
      }
      return;
    }

    // Stopped after working, with a task still open, for a long time.
    if (state === 'idle' && pane.lastWorkAt !== undefined && hasOpenTask()) {
      pane.idleSince ??= now;
      if (now - pane.idleSince >= this.stoppedMs && pane.attentionKey !== 'stopped') {
        pane.attentionKey = 'stopped';
        emit('worker.attention', { kind: 'stopped', state, reason: `The agent stopped working ${Math.round((now - pane.idleSince) / 60_000)} minutes ago and its task is still open.` });
      }
    } else if (state === 'idle') {
      pane.idleSince = undefined;
    }
  }

  private tasks(): Pick<TaskStore, 'list' | 'update'> {
    return this.deps.tasks ?? (this.taskStore ??= new TaskStore(this.deps.log.home));
  }

  private async typeInto(sessionId: string, text: string): Promise<boolean> {
    if (this.deps.send) return this.deps.send(sessionId, text);
    const [result] = await new SessionIO().send([{ sessionId, text }], { verify: false });
    return result?.ok === true;
  }

  /**
   * An agent pane confirmed idle (no approval prompt) with an open task
   * assigned to it that nobody has updated: nudge once after taskIdleMs, flag
   * stalled and report it after stallMs more. Any task update starts over
   * (the store clears the flags; a changed task restarts the timer here).
   */
  private async checkTasks(
    project: Project,
    agent: Project['sessions'][number],
    reading: PaneReading,
    approval: string | null,
    pane: PaneMemory,
    emit: (name: WorkerEventName, data: Omit<WorkerEventData, 'projectId' | 'label' | 'sessionId' | 'confidence'>) => void,
    openFor: (label: string) => Task[],
  ): Promise<void> {
    if (agent.label === 'orchestrator' || agent.sessionId === project.orchestratorSessionId) return;
    const state = reading.state!;
    if (state === 'unsent' || state === 'starting') return;
    if (approval !== null || state === 'working' || state === 'approval' || state === 'model-unavailable' || state === 'exited') {
      pane.watch = undefined;
      pane.nudge = undefined;
      return;
    }

    const now = this.now();
    const store = this.tasks();
    const open = openFor(agent.label)
      .filter(t => {
        const meta = t.metadata?.[TEAM_EXTENSION_URI] as ItermTaskMeta | undefined;
        return !meta?.toSessionId || meta.toSessionId === agent.sessionId;
      });
    const watch: NonNullable<PaneMemory['watch']> = {};
    for (const task of open) {
      const sig = taskSig(task);
      const seen = pane.watch?.[task.id];
      watch[task.id] = seen && seen.sig === sig ? seen : { sig, since: now };
    }
    pane.watch = open.length ? watch : undefined;

    // Oldest update first.
    for (const task of [...open].reverse()) {
      const meta = (task.metadata?.[TEAM_EXTENSION_URI] ?? {}) as Partial<ItermTaskMeta>;
      if (meta.stalled) continue;
      const sig = watch[task.id].sig;
      if (meta.stallNudged) {
        // An update that cleared the flags would have removed stallNudged; a nudge we don't remember (restart) starts its timer now.
        if (pane.nudge?.taskId !== task.id || pane.nudge.sig !== sig) pane.nudge = { taskId: task.id, at: now, sig };
        if (now - pane.nudge.at < this.stallMs) continue;
        store.update(project.id, task.id, { by: 'system', stalled: true, stallNudged: true });
        pane.nudge = undefined;
        emit('worker.attention', { kind: 'stalled', state, reason: task.id });
        return;
      }
      if (pane.nudge?.taskId === task.id && pane.nudge.sig === sig) {
        // Nudged, but the flag didn't get saved.
        this.flagged(pane, task.id, store.update(project.id, task.id, { by: 'system', stallNudged: true }));
        return;
      }
      if (now - watch[task.id].since < this.taskIdleMs) continue;
      if (!(await this.typeInto(agent.sessionId, stallNudgeText(task.id)))) return;
      pane.nudge = { taskId: task.id, at: now, sig };
      this.flagged(pane, task.id, store.update(project.id, task.id, { by: 'system', stallNudged: true }));
      return;
    }
  }

  /** The monitor's own flag update isn't the agent's update: keep what it has seen of the task. */
  private flagged(pane: PaneMemory, taskId: string, updated: Task | undefined): void {
    if (!updated?.status) return;
    const sig = taskSig(updated);
    if (pane.nudge?.taskId === taskId) pane.nudge.sig = sig;
    if (pane.watch?.[taskId]) pane.watch[taskId].sig = sig;
  }
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}
