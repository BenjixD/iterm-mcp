import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import EventLog from './EventLog.js';
import ProjectStore, { Project } from './ProjectStore.js';
import { PaneReading, readPane, withoutRetiredStatus } from './PaneState.js';
import { detectApprovalPrompt } from './SessionIO.js';

/**
 * Watches the agent panes of projects and writes worker events to each
 * project's event log:
 *
 * - worker.status: the agent wrote a new STATUS line.
 * - worker.done: that STATUS line says done.
 * - worker.attention: someone has to act: a permission or trust prompt, a
 *   STATUS line saying needs-input or blocked, a model opencode can't use,
 *   or an agent that stopped for a long time without a STATUS line.
 *
 * Only confirmed readings count: the same reading on two polls in a row.
 * Low-confidence states (unsent, starting) never produce events. What was
 * last reported for each pane is saved next to the log, so a restarted
 * server neither repeats old events nor misses a change made while it was
 * down.
 */

export const WORKER_EVENTS = ['worker.status', 'worker.done', 'worker.attention'] as const;
export type WorkerEventName = (typeof WORKER_EVENTS)[number];

export type AttentionKind = 'approval' | 'needs-input' | 'blocked' | 'model-unavailable' | 'stopped';

export interface WorkerEventData {
  projectId: string;
  label: string;
  sessionId: string;
  /** What happened: done, blocked, needs-input (STATUS lines), approval, model-unavailable, stopped. */
  kind: 'done' | AttentionKind;
  /** The pane's state when it was seen. */
  state: string;
  /** The agent's STATUS line, if it has one. */
  status?: string;
  /** Why the pane is in this state, or the prompt it shows. */
  reason?: string;
  /** Always "confirmed": seen on two polls in a row. */
  confidence: 'confirmed';
}

interface PaneMemory {
  /** The STATUS line last reported. */
  statusLine?: string;
  /** The agent has worked since that STATUS line, so the same line again is new. */
  workedSinceStatus?: boolean;
  /** The attention condition last reported, so it isn't repeated while it lasts. */
  attentionKey?: string;
  /** When the agent was last seen working. */
  lastWorkAt?: number;
  /** When it was first seen idle without a STATUS line after working. */
  idleSince?: number;
}

interface MonitorFile {
  panes: Record<string, PaneMemory>;
}

export interface MonitorDeps {
  store: ProjectStore;
  log: EventLog;
  /** Ids of the panes that are open. */
  livePanes: () => Promise<Set<string>>;
  readScreen: (sessionId: string) => Promise<string>;
  now?: () => number;
}

export interface MonitorOptions {
  /** An agent idle this long after working, without a STATUS line, is reported as stopped. Default 10 minutes. */
  stoppedMs?: number;
}

const stateFile = (home: string, projectId: string) => join(home, 'projects', projectId, 'monitor.json');

export default class WorkerMonitor {
  private deps: MonitorDeps;
  private stoppedMs: number;
  /** The reading seen on the last poll, per pane, for confirmation. */
  private lastKey = new Map<string, string>();

  constructor(deps: MonitorDeps, options: MonitorOptions = {}) {
    this.deps = deps;
    this.stoppedMs = options.stoppedMs ?? 10 * 60_000;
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
    const live = await this.deps.livePanes();
    const projects = this.deps.store.list().filter(p => !projectIds || projectIds.includes(p.id));
    let written = 0;
    for (const project of projects) written += await this.pollProject(project, live);
    return written;
  }

  private async pollProject(project: Project, live: Set<string>): Promise<number> {
    const agents = project.sessions.filter(s => s.kind === 'agent' && live.has(s.sessionId));
    if (agents.length === 0) return 0;
    const memory = this.load(project.id);
    let written = 0;
    let changed = false;
    for (const agent of agents) {
      let screen: string;
      try {
        screen = await this.deps.readScreen(agent.sessionId);
      } catch {
        continue;
      }
      const approval = detectApprovalPrompt(screen);
      const reading = withoutRetiredStatus(readPane(screen, approval !== null), agent.retiredStatus);
      if (!reading.ui && !approval) continue;
      const key = `${reading.state}\u0000${reading.status?.line ?? ''}\u0000${approval?.split('\n')[0] ?? ''}`;
      const confirmed = this.lastKey.get(agent.sessionId) === key;
      this.lastKey.set(agent.sessionId, key);
      if (!confirmed) continue;

      const pane = memory.panes[agent.sessionId] ?? {};
      const before = JSON.stringify(pane);
      const emit = (name: WorkerEventName, data: Omit<WorkerEventData, 'projectId' | 'label' | 'sessionId' | 'confidence'>) => {
        this.deps.log.append(project.id, name, { projectId: project.id, label: agent.label, sessionId: agent.sessionId, confidence: 'confirmed', ...stripUndefined(data) });
        written++;
      };
      this.react(reading, approval, pane, emit);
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
  ): void {
    const now = this.now();
    const state = reading.state!;
    const status = reading.status;

    if (state === 'working') {
      pane.workedSinceStatus = true;
      pane.lastWorkAt = now;
      pane.idleSince = undefined;
      pane.attentionKey = undefined;
      return;
    }

    if (state === 'approval') {
      const prompt = approval ?? '';
      const key = `approval:${prompt.split('\n')[0]}`;
      if (pane.attentionKey !== key) {
        pane.attentionKey = key;
        emit('worker.attention', { kind: 'approval', state, ...(status ? { status: status.line } : {}), reason: prompt.slice(0, 600) });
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

    // A STATUS line the agent wrote since it was last reported.
    if (status && (status.line !== pane.statusLine || pane.workedSinceStatus)) {
      pane.statusLine = status.line;
      pane.workedSinceStatus = false;
      pane.idleSince = undefined;
      emit('worker.status', { kind: status.kind, state, status: status.line });
      if (status.kind === 'done') emit('worker.done', { kind: 'done', state, status: status.line });
      else {
        pane.attentionKey = `status:${status.line}`;
        emit('worker.attention', { kind: status.kind, state, status: status.line });
      }
      return;
    }

    // Stopped after working, with no new STATUS line, for a long time.
    if (state === 'idle' && pane.workedSinceStatus) {
      pane.idleSince ??= now;
      if (now - pane.idleSince >= this.stoppedMs && pane.attentionKey !== 'stopped') {
        pane.attentionKey = 'stopped';
        emit('worker.attention', { kind: 'stopped', state, reason: `The agent stopped working ${Math.round((now - pane.idleSince) / 60_000)} minutes ago without writing a STATUS line.` });
      }
    }
  }
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

/**
 * One monitor across all server processes: Claude Code starts a copy of this
 * server per agent, so without this every copy would write the same events.
 * The holder refreshes the lock on each poll; a lock whose process is gone,
 * or that hasn't been refreshed for staleMs, can be taken over.
 */
export class MonitorLock {
  private file: string;
  private staleMs: number;

  constructor(home: string, staleMs = 30_000) {
    this.file = join(home, 'monitor.lock');
    this.staleMs = staleMs;
  }

  /** True if this process holds the lock (now or already). */
  acquire(now = Date.now()): boolean {
    const current = this.read();
    if (current && current.pid !== process.pid && alive(current.pid) && now - current.at < this.staleMs) return false;
    mkdirSync(join(this.file, '..'), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: now }));
    renameSync(tmp, this.file);
    // Two processes may have taken over at once; the last write wins.
    return this.read()?.pid === process.pid;
  }

  release(): void {
    if (this.read()?.pid === process.pid) {
      try { unlinkSync(this.file); } catch { /* already gone */ }
    }
  }

  private read(): { pid: number; at: number } | undefined {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      return typeof parsed?.pid === 'number' && typeof parsed?.at === 'number' ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
