import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import EventLog from '../events/EventLog.js';
import type { WorkerEventData } from '../events/types.js';
import ProjectStore from '../projects/ProjectStore.js';
import type { Project } from '../projects/types.js';
import { writeFileAtomic } from '../shared/atomicWrite.js';
import { PaneRead } from '../terminal/paneReads.js';
import { detectApprovalPrompt, PaneReading, readPane } from '../terminal/paneState.js';
import SessionIO from '../terminal/SessionIO.js';
import TaskStore from './TaskStore.js';
import type { Task } from '../a2a/types.js';
import { itermMeta } from '../a2a/itermMeta.js';
import { ORCHESTRATOR_LABEL } from '../shared/ids.js';

/**
 * Watches the agent panes of projects and writes worker events to each
 * project's event log. It runs in the A2A daemon (src/a2a/daemon.ts), one
 * per $ITERM_MCP_HOME, which polls it for every project with agent panes:
 *
 * - worker.attention: someone has to act: a permission or trust prompt, a
 *   model opencode can't use, an agent whose process has quit (exited), or
 *   an agent that stopped for a long time with a task still open.
 *
 * It also looks for stalled tasks: an agent pane idle for a minute while it
 * has an open task nobody updated gets one nudge; if it is still idle and the
 * task still not updated two minutes later, the task is flagged stalled and
 * worker.attention (kind stalled) is written. The orchestrator is never
 * nudged or flagged.
 *
 * Only confirmed readings count: the same reading on two polls in a row.
 * Low-confidence states (unsent, starting) never produce events. What was
 * last reported for each pane is saved next to the log, so a restarted
 * server neither repeats old events nor misses a change made while it was
 * down.
 */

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

/** Writes a worker.attention event for the pane being looked at. */
type Emit = (data: Omit<WorkerEventData, 'projectId' | 'label' | 'sessionId' | 'confidence'>) => void;

interface MonitorFile {
  panes: Record<string, PaneMemory>;
}

export interface MonitorDeps {
  store: ProjectStore;
  log: EventLog;
  /**
   * Reads the last `tailLines` lines of each pane, ideally with one
   * AppleScript (readPanes). A pane that can't be read (it is gone) gets an
   * error entry and is skipped; reject only if nothing could be read.
   */
  readScreens: (sessionIds: string[], tailLines: number) => Promise<Map<string, PaneRead>>;
  now?: () => number;
  /** The task store. Default: the store under the log's home. */
  tasks?: Pick<TaskStore, 'list' | 'update'>;
  /** Types text into a pane; false if it could not. Default: SessionIO. */
  send?: (sessionId: string, text: string) => Promise<boolean>;
  /** Of these panes, the ones whose agent has quit (a shell runs in them). Default: none. */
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
const APPROVAL_REASON_MAX = 600;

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
    writeFileAtomic(stateFile(this.deps.log.home, projectId), JSON.stringify(data, null, 2) + '\n');
  }

  /** Looks at every live agent pane of the given projects (all if omitted) once. Returns the events written. */
  async poll(projectIds?: string[]): Promise<number> {
    const projects = this.deps.store.list().filter(p => (!projectIds || projectIds.includes(p.id)) && p.sessions.some(s => s.kind === 'agent'));
    if (projects.length === 0) return 0;
    // Remote members (kind 'remote') have no pane: the remote gateway follows their tasks.
    const agentsOf = new Map(projects.map(p => [p.id, p.sessions.filter(s => s.kind === 'agent')]));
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
    const exited = readable.length ? await this.deps.agentsExited?.(readable).catch(() => new Set<string>()) : undefined;
    let written = 0;
    for (const project of projects) written += await this.pollProject(project, agentsOf.get(project.id) ?? [], reads, exited ?? new Set());
    return written;
  }

  private async pollProject(project: Project, agents: Project['sessions'], reads: Map<string, PaneRead>, exitedPanes: Set<string>): Promise<number> {
    if (agents.length === 0) return 0;
    const memory = this.load(project.id);
    const openFor = this.openTasksLookup(project.id);
    let written = 0;
    let changed = false;
    for (const agent of agents) {
      const observed = this.confirmedReading(agent.sessionId, reads, exitedPanes);
      if (!observed) continue;
      const { reading, approval } = observed;

      const pane = memory.panes[agent.sessionId] ?? {};
      const before = JSON.stringify(pane);
      const emit: Emit = data => {
        this.deps.log.append(project.id, 'worker.attention', { projectId: project.id, label: agent.label, sessionId: agent.sessionId, confidence: 'confirmed', ...stripUndefined(data) });
        written++;
      };
      this.react(reading, approval, pane, emit, () => hasOpenTask(openFor, agent));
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

  /** What a pane shows, once the same reading was seen on two polls in a row; undefined before that, or if it can't be read. */
  private confirmedReading(sessionId: string, reads: Map<string, PaneRead>, exitedPanes: Set<string>): { reading: PaneReading; approval: string | null } | undefined {
    const read = reads.get(sessionId);
    if (!read || 'error' in read) return undefined;
    const approval = detectApprovalPrompt(read.contents);
    const reading = readPane(read.contents, approval !== null, exitedPanes.has(sessionId));
    if (!reading.state) return undefined;
    const key = `${reading.state}\u0000${approval?.split('\n')[0] ?? ''}`;
    const confirmed = this.lastKey.get(sessionId) === key;
    this.lastKey.set(sessionId, key);
    return confirmed ? { reading, approval } : undefined;
  }

  /** The project's open tasks by assignee label, listed once per poll and only when an idle agent needs them. */
  private openTasksLookup(projectId: string): (label: string) => Task[] {
    let byAssignee: Map<string, Task[]> | undefined;
    return label => {
      if (!byAssignee) {
        byAssignee = new Map();
        for (const task of this.tasks().list(projectId, { states: [...OPEN_STATES] })) {
          const assignee = itermMeta(task).to;
          byAssignee.set(assignee, [...(byAssignee.get(assignee) ?? []), task]);
        }
      }
      return byAssignee.get(label) ?? [];
    };
  }

  /** Updates what is known about a pane from its reading, and raises worker.attention when someone has to act. */
  private react(reading: PaneReading, approval: string | null, pane: PaneMemory, emit: Emit, hasOpenTask: () => boolean): void {
    const now = this.now();
    const state = reading.state!;
    /** Reports a condition once, until the pane leaves it. */
    const raise = (key: string, data: Parameters<Emit>[0]) => {
      if (pane.attentionKey === key) return;
      pane.attentionKey = key;
      emit(data);
    };

    if (state !== 'exited' && pane.attentionKey === 'exited') pane.attentionKey = undefined;

    switch (state) {
      case 'working':
        pane.lastWorkAt = now;
        pane.idleSince = undefined;
        pane.attentionKey = undefined;
        return;
      case 'exited':
        return raise('exited', { kind: 'exited', state, reason: reading.reason });
      case 'approval': {
        const prompt = approval ?? '';
        return raise(`approval:${prompt.split('\n')[0]}`, { kind: 'approval', state, reason: prompt.slice(0, APPROVAL_REASON_MAX) });
      }
      case 'model-unavailable':
        return raise('model-unavailable', { kind: 'model-unavailable', state, reason: reading.reason });
      case 'idle':
        return this.checkStopped(pane, now, hasOpenTask, raise);
    }
  }

  /** An agent that worked, then sat idle for stoppedMs with a task still open, has stopped. */
  private checkStopped(pane: PaneMemory, now: number, hasOpenTask: () => boolean, raise: (key: string, data: Parameters<Emit>[0]) => void): void {
    if (pane.lastWorkAt === undefined || !hasOpenTask()) {
      pane.idleSince = undefined;
      return;
    }
    pane.idleSince ??= now;
    if (now - pane.idleSince < this.stoppedMs) return;
    const minutes = Math.round((now - pane.idleSince) / 60_000);
    raise('stopped', { kind: 'stopped', state: 'idle', reason: `The agent stopped working ${minutes} minutes ago and its task is still open.` });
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
    emit: Emit,
    openFor: (label: string) => Task[],
  ): Promise<void> {
    if (agent.label === ORCHESTRATOR_LABEL || agent.sessionId === project.orchestratorSessionId) return;
    const state = reading.state!;
    if (state === 'unsent' || state === 'starting') return;
    if (approval !== null || state === 'working' || state === 'approval' || state === 'model-unavailable' || state === 'exited') {
      pane.watch = undefined;
      pane.nudge = undefined;
      return;
    }

    const now = this.now();
    const open = openFor(agent.label).filter(task => !itermMeta(task).toSessionId || itermMeta(task).toSessionId === agent.sessionId);
    const watch = this.watchOpenTasks(pane, open, now);

    // Oldest update first.
    for (const task of [...open].reverse()) {
      const meta = itermMeta(task);
      if (meta.stalled) continue;
      const { sig, since } = watch[task.id];
      const handled = meta.stallNudged
        ? this.flagStalledAfterNudge(project.id, task.id, sig, pane, now, state, emit)
        : await this.nudgeIfIdle(project.id, agent.sessionId, task.id, { sig, since }, pane, now);
      if (handled) return;
    }
  }

  /** Remembers since when each open task has been unchanged; a changed task starts over. */
  private watchOpenTasks(pane: PaneMemory, open: Task[], now: number): NonNullable<PaneMemory['watch']> {
    const watch: NonNullable<PaneMemory['watch']> = {};
    for (const task of open) {
      const sig = taskSig(task);
      const seen = pane.watch?.[task.id];
      watch[task.id] = seen && seen.sig === sig ? seen : { sig, since: now };
    }
    pane.watch = open.length ? watch : undefined;
    return watch;
  }

  /** A task we nudged about stays unchanged for stallMs: flag it stalled and report it. True when it did. */
  private flagStalledAfterNudge(projectId: string, taskId: string, sig: string, pane: PaneMemory, now: number, state: string, emit: Emit): boolean {
    // An update that cleared the flags would have removed stallNudged; a nudge we don't remember (restart) starts its timer now.
    if (pane.nudge?.taskId !== taskId || pane.nudge.sig !== sig) pane.nudge = { taskId, at: now, sig };
    if (now - pane.nudge.at < this.stallMs) return false;
    this.tasks().update(projectId, taskId, { by: 'system', stalled: true, stallNudged: true });
    pane.nudge = undefined;
    emit({ kind: 'stalled', state, reason: taskId });
    return true;
  }

  /** Nudges the agent about a task that has been unchanged for taskIdleMs. True when this task used up the round (nudged, or a nudge was just recorded). */
  private async nudgeIfIdle(projectId: string, sessionId: string, taskId: string, watched: { sig: string; since: number }, pane: PaneMemory, now: number): Promise<boolean> {
    const nudgeSent = pane.nudge?.taskId === taskId && pane.nudge.sig === watched.sig;
    if (!nudgeSent) {
      if (now - watched.since < this.taskIdleMs) return false;
      if (!(await this.typeInto(sessionId, stallNudgeText(taskId)))) return true;
      pane.nudge = { taskId, at: now, sig: watched.sig };
    }
    // Else: nudged earlier, but the flag didn't get saved.
    this.flagged(pane, taskId, this.tasks().update(projectId, taskId, { by: 'system', stallNudged: true }));
    return true;
  }

  /** The monitor's own flag update isn't the agent's update: keep what it has seen of the task. */
  private flagged(pane: PaneMemory, taskId: string, updated: Task | undefined): void {
    if (!updated?.status) return;
    const sig = taskSig(updated);
    if (pane.nudge?.taskId === taskId) pane.nudge.sig = sig;
    if (pane.watch?.[taskId]) pane.watch[taskId].sig = sig;
  }
}

/** Whether `agent` has an open task assigned to its pane (a task without a pane counts for the agent). */
function hasOpenTask(openFor: (label: string) => Task[], agent: Project['sessions'][number]): boolean {
  try {
    return openFor(agent.label).some(task => (itermMeta(task).toSessionId ?? agent.sessionId) === agent.sessionId);
  } catch {
    return false;
  }
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}
