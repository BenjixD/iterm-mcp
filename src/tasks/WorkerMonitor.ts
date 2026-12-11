import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventLog, type WorkerEventData } from '../events/index.js';
import { type Member, type Project, ProjectStore, workersOf } from '../projects/index.js';
import { ORCHESTRATOR_LABEL, writeFileAtomic } from '../shared/index.js';
import { detectApprovalPrompt, PaneRead, PaneReading, PaneStatus, readPane, SessionIO } from '../terminal/index.js';
import MailBox, { mailText, pointerLabel, type UnreadItem } from './MailBox.js';
import { forPane, markReminded, OPEN_STATES } from './paneTasks.js';
import TaskStore from './TaskStore.js';
import { itermMeta, messageText, type Task, toTaskState } from '../protocol/index.js';
import { rearmRetires, type RetireContext, retireIfDue } from '../worktrees/index.js';
import { finishedWork, retireContext } from './retireContext.js';

/**
 * Watches the agent panes of every project and writes `worker.attention`
 * events: a permission prompt, an unusable model, an exited agent, an agent
 * that stopped with a task open, a task that stalled, or tasks the agent
 * doesn't read (unread).
 *
 * It is also what delivers the mail TaskService keeps (MailBox): only to a
 * pane confirmed idle, never to a working one, as one line that points at all
 * of the pane's unread tasks (ids only) and, when an open task nobody updated
 * has waited a minute, at that task too. The task is flagged stalled two
 * minutes later. The orchestrator is never typed into.
 *
 * It also keeps task states honest without the agent: an "FYI" task closes
 * once read, and a working pane's one read task shows as working. A single
 * sighting of work restarts every idle clock; only alarms need two polls.
 *
 * An idle worker that finished its task and whose team retires finished
 * workers is closed after 60 s (retireIfDue).
 *
 * Only a reading seen on two polls in a row counts. What was last reported per
 * pane is saved next to the log, so a restart neither repeats nor misses events.
 */

interface PaneMemory {
  /** The attention condition last reported, so it isn't repeated while it lasts. */
  attentionKey?: string;
  /** When the agent was last seen working. */
  lastWorkAt?: number;
  /** When it was first seen idle after working. */
  idleSince?: number;
  /** While it works: when its tasks were last looked at for one it started. */
  tidyAt?: number;
  /** When it was last seen idle with a task open; a long gap (the monitor was off, the pane unreadable) restarts idleSince. */
  idleSeenAt?: number;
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
  /** What each member has not read. Shared with TaskService. Default: the one under the log's home. */
  mail?: MailBox;
  /**
   * Delivers a pointer to `agent` without typing it into its pane (opencode:
   * a hidden message the model reads, queued behind its turn). `label` is the
   * short line a transcript shows instead of `text`. False, or an error: it
   * could not, and the pointer is typed instead. Default: always typed.
   */
  deliverHidden?: (agent: Member, text: string, label: string) => Promise<boolean>;
  /**
   * Retires a finished worker whose team says so (see worktrees/retire.ts); called for an idle agent pane,
   * and `context` is asked for only when a retire is pending. Default: retireIfDue.
   */
  retire?: (project: Project, agent: Member, context: () => RetireContext) => Promise<unknown>;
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
  /** Unread tasks are reported (worker.attention "unread") after this many pointers without a read. Default 2. */
  unreadPushes?: number;
  /** ... or once unread this long, if it has been pointed at at least once. Default 10 minutes. */
  unreadMs?: number;
  /** The least time between two pointers about the same unread task. Default 30 seconds. */
  repushMs?: number;
}

/**
 * How much of each pane the monitor reads: the same as wait_for_sessions at
 * least. The UI is recognised from the bottom 12 lines, and an unsent brief or
 * a reply is looked for above them.
 */
export const MONITOR_TAIL_LINES = 400;

const APPROVAL_REASON_MAX = 600;

/** How often the open tasks of a working pane are looked at, to mark the one it started as working. */
const TIDY_MS = 30_000;

/** Idle readings further apart than this don't make one idle stretch: nobody watched the pane in between. */
const IDLE_GAP_MS = 60_000;

/** What an update changes: the monitor's own flag updates don't. */
const taskSig = (t: Task) => JSON.stringify([t.status.state, t.status.timestamp, t.history?.length ?? 0, t.artifacts?.length ?? 0]);

const SUBMITTED = toTaskState('submitted');
const WORKING = toTaskState('working');
const COMPLETED = toTaskState('completed');

/** A task whose message starts "FYI" and says no reply is needed asks for nothing. */
const isInformational = (task: Task): boolean => /^\s*fyi\b[^\n]*\bno (reply|response|action)\b/i.test(messageText(task.history?.[0]));

/** Reviewers and watchers wait for work by design. */
const isOnCall = (agent: Member): boolean => agent.roleKind === 'reviewer' || agent.roleKind === 'watcher';

const stateFile = (home: string, projectId: string) => join(home, 'projects', projectId, 'monitor.json');

export default class WorkerMonitor {
  private deps: MonitorDeps;
  private stoppedMs: number;
  private taskIdleMs: number;
  private stallMs: number;
  private unreadPushes: number;
  private unreadMs: number;
  private repushMs: number;
  private mailBox?: MailBox;
  private taskStore?: Pick<TaskStore, 'list' | 'update'>;
  /** The reading seen on the last poll, per pane, for confirmation. */
  private lastKey = new Map<string, string>();
  /** What the latest confirmed reading of each pane said, for a retire that is running while later polls go on. */
  private latest = new Map<string, { idle: boolean; lastWorkAt?: number }>();
  private retiring = new Set<string>();
  /** Projects whose finished workers were looked for since this monitor started. */
  private rearmed = new Set<string>();

  constructor(deps: MonitorDeps, options: MonitorOptions = {}) {
    this.deps = deps;
    this.stoppedMs = options.stoppedMs ?? 10 * 60_000;
    this.taskIdleMs = options.taskIdleMs ?? 60_000;
    this.stallMs = options.stallMs ?? 2 * 60_000;
    this.unreadPushes = options.unreadPushes ?? 2;
    this.unreadMs = options.unreadMs ?? 10 * 60_000;
    this.repushMs = options.repushMs ?? 30_000;
  }

  private mail(): MailBox {
    return this.deps.mail ?? (this.mailBox ??= new MailBox(this.deps.log.home, this.deps.now));
  }

  /** The agent's unread items, for its pane. */
  private unreadOf(project: Project, agent: Member): UnreadItem[] {
    try {
      return this.mail().unread(project.id, agent.label, agent.sessionId);
    } catch {
      return [];
    }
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
    const projects = this.deps.store.list().filter(p => (!projectIds || projectIds.includes(p.id)) && workersOf(p).length > 0);
    if (projects.length === 0) return 0;
    // Remote members (kind 'remote') have no pane: the remote gateway follows their tasks.
    const agentsOf = new Map(projects.map(p => [p.id, workersOf(p)]));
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

  private async pollProject(project: Project, agents: Member[], reads: Map<string, PaneRead>, exitedPanes: Set<string>): Promise<number> {
    if (agents.length === 0) return 0;
    this.rearmRetires(project, agents);
    const memory = this.load(project.id);
    const openFor = this.openTasksLookup(project.id);
    let written = 0;
    let changed = false;
    for (const agent of agents) {
      const observed = this.observe(agent.sessionId, reads, exitedPanes);
      if (!observed) {
        this.latest.delete(agent.sessionId);
        continue;
      }
      const { reading, approval, confirmed } = observed;

      const pane = memory.panes[agent.sessionId] ?? {};
      const before = JSON.stringify(pane);
      if (!confirmed) {
        // Only an alarm needs two sightings. A single sighting of work is already proof that the agent has not stopped.
        this.latest.delete(agent.sessionId);
        if (reading.state !== 'working') continue;
        this.noteWorking(pane);
        memory.panes[agent.sessionId] = pane;
        if (JSON.stringify(pane) !== before) changed = true;
        continue;
      }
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
      const idle = reading.state === 'idle' && approval === null;
      this.latest.set(agent.sessionId, { idle, ...(pane.lastWorkAt !== undefined ? { lastWorkAt: pane.lastWorkAt } : {}) });
      if (idle) this.startRetire(project, agent);
      memory.panes[agent.sessionId] = pane;
      if (JSON.stringify(pane) !== before) changed = true;
    }
    if (changed || written) this.save(project.id, memory);
    return written;
  }

  /** Once per project after a start: notes workers that finished but were never noted for retiring (see rearmRetires). */
  private rearmRetires(project: Project, agents: Member[]): void {
    if (this.rearmed.has(project.id)) return;
    try {
      const workers = agents.filter(a => a.sessionId !== project.orchestratorSessionId && a.label !== ORCHESTRATOR_LABEL);
      rearmRetires(project, workers, member => finishedWork(this.tasks(), project.id, member.label, member.sessionId), this.deps.store);
      this.rearmed.add(project.id);
    } catch {
      // Tried again on the next poll.
    }
  }

  /** Retires run in the background (they wait on git), one at a time per pane, so a slow check never holds up the poll. */
  private startRetire(project: Project, agent: Member): void {
    if (this.retiring.has(agent.sessionId)) return;
    this.retiring.add(agent.sessionId);
    void this.retire(project, agent)
      .catch(() => undefined)
      .finally(() => this.retiring.delete(agent.sessionId));
  }

  /** Retires a finished worker once it has been idle long enough; a failed round is tried again on the next poll. */
  private async retire(project: Project, agent: Member): Promise<void> {
    if (agent.label === ORCHESTRATOR_LABEL || agent.sessionId === project.orchestratorSessionId) return;
    const context = (): RetireContext => ({
      idle: this.latest.get(agent.sessionId)?.idle ?? false,
      ...(this.latest.get(agent.sessionId)?.lastWorkAt !== undefined ? { lastWorkAt: this.latest.get(agent.sessionId)!.lastWorkAt } : {}),
      ...retireContext(this.tasks(), project.id, agent.label, agent.sessionId),
    });
    if (this.deps.retire) await this.deps.retire(project, agent, context);
    else await retireIfDue(project, agent, context, { store: this.deps.store, log: this.deps.log, ...(this.deps.now ? { now: this.deps.now } : {}) });
  }

  /** What a pane shows, and whether the same reading was seen on two polls in a row; undefined if it can't be read. */
  private observe(sessionId: string, reads: Map<string, PaneRead>, exitedPanes: Set<string>): { reading: PaneReading; approval: string | null; confirmed: boolean } | undefined {
    const read = reads.get(sessionId);
    if (!read || 'error' in read) return undefined;
    const approval = detectApprovalPrompt(read.contents);
    const reading = readPane(read.contents, approval !== null, exitedPanes.has(sessionId));
    if (!reading.state) return undefined;
    const key = `${reading.state}\u0000${approval?.split('\n')[0] ?? ''}`;
    const confirmed = this.lastKey.get(sessionId) === key;
    this.lastKey.set(sessionId, key);
    return { reading, approval, confirmed };
  }

  /** The agent was seen working: whatever idle clock or stall timer was running starts over. */
  private noteWorking(pane: PaneMemory): void {
    pane.lastWorkAt = this.now();
    pane.idleSince = undefined;
    pane.idleSeenAt = undefined;
    pane.watch = undefined;
    pane.nudge = undefined;
  }

  /** The project's open tasks by assignee label, listed once per poll and only when an idle agent needs them. */
  private openTasksLookup(projectId: string): (label: string) => Task[] {
    let byAssignee: Map<string, Task[]> | undefined;
    return label => {
      if (!byAssignee) {
        byAssignee = new Map();
        for (const task of this.tasks().list(projectId, { states: OPEN_STATES })) {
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
    if (state !== 'idle') {
      // Working, at a prompt, starting or unsent: not an idle stretch, so no idle clock runs through it.
      pane.idleSince = undefined;
      pane.idleSeenAt = undefined;
    }

    switch (state) {
      case 'working':
        this.noteWorking(pane);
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
      pane.idleSeenAt = undefined;
      return;
    }
    if (pane.idleSeenAt !== undefined && now - pane.idleSeenAt > IDLE_GAP_MS) pane.idleSince = now;
    pane.idleSeenAt = now;
    pane.idleSince ??= now;
    if (now - pane.idleSince < this.stoppedMs) return;
    const minutes = Math.round((now - pane.idleSince) / 60_000);
    raise('stopped', { kind: 'stopped', state: 'idle', reason: `The agent stopped working ${minutes} minutes ago and its task is still open.` });
  }

  private tasks(): Pick<TaskStore, 'list' | 'update'> {
    return this.deps.tasks ?? (this.taskStore ??= new TaskStore(this.deps.log.home));
  }

  /** A pointer for an idle agent: hidden if its agent has a way to take one, else typed. */
  private async deliver(agent: Member, text: string, label: string): Promise<boolean> {
    if (this.deps.deliverHidden) {
      try {
        if (await this.deps.deliverHidden(agent, text, label)) return true;
      } catch {
        // Falls back to typing.
      }
    }
    return this.typeInto(agent.sessionId, text);
  }

  private async typeInto(sessionId: string, text: string): Promise<boolean> {
    if (this.deps.send) return this.deps.send(sessionId, text);
    const [result] = await new SessionIO().send([{ sessionId, text }], { verify: false });
    return result?.ok === true;
  }

  /**
   * What an agent pane needs, by its confirmed reading. Unread mail past its
   * limit is reported whatever the pane does (an exited agent at once). Only a
   * pane confirmed idle (no approval prompt) is pointed at anything: its
   * unread tasks, and an open task nobody updated, nudged after taskIdleMs
   * and flagged stalled and reported after stallMs more, in one line. Any task
   * update starts the stall over (the store clears the flags; a changed task
   * restarts the timer here). Before that, tidyTasks keeps the task list honest.
   */
  private async checkTasks(
    project: Project,
    agent: Member,
    reading: PaneReading,
    approval: string | null,
    pane: PaneMemory,
    emit: Emit,
    openFor: (label: string) => Task[],
  ): Promise<void> {
    if (agent.label === ORCHESTRATOR_LABEL || agent.sessionId === project.orchestratorSessionId) return;
    const state = reading.state!;
    if (state === 'unsent' || state === 'starting') return;
    const unread = this.unreadOf(project, agent);
    const now = this.now();
    const mine = () => forPane(openFor(agent.label), agent.sessionId);
    // A reviewer or watcher waiting with nothing open is on call: unread mail is pointed at, but never an alarm.
    this.reportUnread(project.id, agent, unread, state, emit, () => isOnCall(agent) && mine().length === 0);
    if (approval !== null || state === 'working' || state === 'approval' || state === 'model-unavailable' || state === 'exited') {
      pane.watch = undefined;
      pane.nudge = undefined;
      // Listing tasks is not free: a working pane is looked at for a task it started only now and then.
      if (state === 'working' && approval === null && this.tidyDue(pane, now)) this.tidyTasks(project, agent, state, mine());
      else if (state !== 'working') pane.tidyAt = undefined;
      return;
    }

    pane.tidyAt = undefined;
    const open = this.tidyTasks(project, agent, state, mine());
    const watch = this.watchOpenTasks(pane, open, now);
    const stallTask = this.pickStallTask(project.id, open, watch, pane, now, state, emit);
    await this.deliverPointer(project, agent, unread, stallTask, pane, now);
  }

  /** True once per TIDY_MS of a working stretch (the first look comes TIDY_MS after the work began). */
  private tidyDue(pane: PaneMemory, now: number): boolean {
    pane.tidyAt ??= now;
    if (now - pane.tidyAt < TIDY_MS) return false;
    pane.tidyAt = now;
    return true;
  }

  /**
   * Keeps the pane's open tasks honest without asking the agent, and returns
   * the ones still open:
   * - an informational task (its message starts "FYI, no reply needed") the agent has read
   *   needs no reply: it is completed, quietly;
   * - a working pane whose only open task was read but still says submitted
   *   has started it: the task becomes working.
   */
  private tidyTasks(project: Project, agent: Member, state: PaneStatus, open: Task[]): Task[] {
    if (open.length === 0 || (state !== 'working' && state !== 'idle')) return open;
    try {
      const wasRead = (task: Task) => this.mail().hasRead(project.id, agent.label, task.id);
      let rest = open.filter(task => {
        if (task.status.state !== SUBMITTED || !isInformational(task) || !wasRead(task)) return true;
        this.tasks().update(project.id, task.id, { by: 'system', state: COMPLETED, message: 'Informational: closed once read.' });
        return false;
      });
      if (state === 'working' && rest.length === 1 && rest[0].status.state === SUBMITTED && wasRead(rest[0])) {
        const started = this.tasks().update(project.id, rest[0].id, { by: 'system', state: WORKING });
        rest = [started ?? rest[0]];
      }
      return rest;
    } catch {
      return open;
    }
  }

  /**
   * The open task to remind the agent of now: the oldest update first, one
   * unchanged for taskIdleMs. A task that stalled is reported once and then
   * left alone; one reminded and still unchanged for stallMs is flagged
   * stalled, which ends the search.
   */
  private pickStallTask(
    projectId: string,
    open: Task[],
    watch: NonNullable<PaneMemory['watch']>,
    pane: PaneMemory,
    now: number,
    state: PaneStatus,
    emit: Emit,
  ): { id: string; sig: string } | undefined {
    // The task being worked on carries the alarm; the ones queued behind it are not stalled, they wait their turn.
    const busy = open.some(task => task.status.state === WORKING);
    for (const task of [...open].reverse()) {
      const meta = itermMeta(task);
      if (meta.stalled) continue;
      if (busy && task.status.state === SUBMITTED) continue;
      const { sig, since } = watch[task.id];
      if (meta.stallNudged) {
        if (this.flagStalledAfterNudge(projectId, task.id, sig, pane, now, state, emit)) return undefined;
        continue;
      }
      if (pane.nudge?.taskId === task.id && pane.nudge.sig === sig) {
        // Nudged earlier, but the flag didn't get saved.
        this.flagged(pane, task.id, markReminded(this.tasks(), projectId, task.id));
        return undefined;
      }
      if (now - since >= this.taskIdleMs) return { id: task.id, sig };
    }
    return undefined;
  }

  /** One line for the idle agent: its unread tasks that are due another pointer, and the task it stopped on. */
  private async deliverPointer(project: Project, agent: Member, unread: UnreadItem[], stallTask: { id: string; sig: string } | undefined, pane: PaneMemory, now: number): Promise<void> {
    const unreadIds = unread.filter(item => item.lastPushAt === undefined || now - item.lastPushAt >= this.repushMs).map(item => item.taskId);
    const stallIds = stallTask && !unread.some(item => item.taskId === stallTask.id) ? [stallTask.id] : [];
    if (unreadIds.length === 0 && !stallTask) return;
    if (unreadIds.length === 0 && stallIds.length === 0) {
      // The stalled task is already named by a pointer sent a moment ago: only flag it.
      this.flagged(pane, stallTask!.id, markReminded(this.tasks(), project.id, stallTask!.id));
      pane.nudge = { taskId: stallTask!.id, at: now, sig: stallTask!.sig };
      return;
    }
    if (!(await this.deliver(agent, mailText(unreadIds, stallIds), pointerLabel(unreadIds.length, stallIds.length)))) return;
    if (unreadIds.length) this.mail().pushed(project.id, agent.label, unreadIds);
    if (stallTask) {
      pane.nudge = { taskId: stallTask.id, at: now, sig: stallTask.sig };
      this.flagged(pane, stallTask.id, markReminded(this.tasks(), project.id, stallTask.id));
    }
  }

  /** Unread tasks that were pointed at `unreadPushes` times, or for `unreadMs` after a pointer, or whose agent has exited, are reported once. */
  private reportUnread(projectId: string, agent: Member, unread: UnreadItem[], state: PaneStatus, emit: Emit, quiet: () => boolean): void {
    const now = this.now();
    const over = unread.filter(item => !item.raised && (state === 'exited' || item.pushes >= this.unreadPushes || (item.pushes > 0 && now - item.changedAt >= this.unreadMs)));
    if (over.length === 0 || quiet()) return;
    const ids = over.map(item => item.taskId);
    this.mail().raised(projectId, agent.label, ids);
    emit({ kind: 'unread', state, reason: ids.join(', '), taskIds: ids });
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
  private flagStalledAfterNudge(projectId: string, taskId: string, sig: string, pane: PaneMemory, now: number, state: PaneStatus, emit: Emit): boolean {
    // An update that cleared the flags would have removed stallNudged; a nudge we don't remember (restart) starts its timer now.
    if (pane.nudge?.taskId !== taskId || pane.nudge.sig !== sig) pane.nudge = { taskId, at: now, sig };
    if (now - pane.nudge.at < this.stallMs) return false;
    this.tasks().update(projectId, taskId, { by: 'system', stalled: true, stallNudged: true });
    pane.nudge = undefined;
    emit({ kind: 'stalled', state, reason: taskId });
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
function hasOpenTask(openFor: (label: string) => Task[], agent: Member): boolean {
  try {
    return openFor(agent.label).some(task => (itermMeta(task).toSessionId ?? agent.sessionId) === agent.sessionId);
  } catch {
    return false;
  }
}

function stripUndefined<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}
