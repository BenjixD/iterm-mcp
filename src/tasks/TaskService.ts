import { EventLog } from '../events/index.js';
import { findMemberByLabel, linksOf, type Member, type Project, ProjectStore } from '../projects/index.js';
import { maybeRetire } from '../worktrees/index.js';
import MailBox, { mailText } from './MailBox.js';
import { forPane, markReminded, OPEN_STATES } from './paneTasks.js';
import { TaskWaiter } from './TaskWaiter.js';
import type { Caller } from './types.js';
import { taskView } from './views.js';
import TaskStore, { ArtifactInput, MessageContent } from './TaskStore.js';
import { Args, ORCHESTRATOR_LABEL, str } from '../shared/index.js';
import { isInterruptedState, isTerminalState, itermMeta, messageText, Part, type RemoteGateway, Task, TASK_STATE_NAMES, TaskState, TaskStateName, toTaskState, toTaskStateName, UPDATE_STATES } from '../protocol/index.js';

/**
 * The task rules, in the daemon: who may do what to a task, the mail kept for
 * the other side (which the monitor points it at once its pane is idle),
 * paging. The A2A server and the executor API both
 * call it; it is the only writer of tasks. The caller is a member of a
 * project (see Caller), never named by the call's arguments.
 */

/** States that need a message (the question, the result, the reason), and whose change the sender must act on, so it gets mail if it is a worker. */
const MESSAGE_STATES: readonly TaskStateName[] = ['input-required', 'auth-required', 'completed', 'failed', 'rejected'];

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

interface TaskServiceDeps {
  store?: TaskStore;
  projects?: ProjectStore;
  events?: EventLog;
  /** What each member has not read yet. Shared with the monitor, which delivers the pointers. Default: the store's home. */
  mail?: MailBox;
  /** Is a shell, not the agent, what runs in this pane? Only used to tell the sender in the result. Default: not checked. */
  agentExited?: (sessionId: string) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often wait looks at the event log. Default 1000. */
  pollMs?: number;
  /** Routes tasks of remote members. Without one they can't be given tasks. */
  gateway?: RemoteGateway;
}

export interface NudgeResult {
  /** Never true: nothing is typed when a task changes. */
  nudged: boolean;
  /** The change is kept for the assignee; its pane gets a pointer once it is idle (or the stop hook returns one). */
  queued?: true;
  error?: string;
  warning?: string;
  /** Why the pane won't get the pointer, when it shows a shell (exited is then true). The task is kept. */
  reason?: string;
  exited?: true;
  /** "events": the task is stored and the assignee (the orchestrator) learns through task_wait and events; nobody is typed into. Not a failure. */
  delivered?: 'events';
  note?: string;
}

/** What task_send says when the assignee is the orchestrator, whose pane is never typed into. */
const ORCHESTRATOR_DELIVERY = {
  delivered: 'events' as const,
  note: 'Stored as submitted. The orchestrator is never typed into: it learns through task_wait and task.updated events. Not a failure; don\'t resend.',
};

const isOpen = (state: TaskState) => !isTerminalState(state);

/** The text of a task_send message or an A2A message's parts. */
function contentText(content: MessageContent): string {
  return typeof content === 'string' ? content : messageText({ parts: content });
}

/** A whole number, 0 or more, or undefined if not given. */
function optionalCount(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, 0 or more`);
  return n;
}

/** An opaque page token: where the next page starts, and the last task of this page (to find our place if the list shifted). */
function encodePageToken(offset: number, lastId: string): string {
  return Buffer.from(JSON.stringify({ o: offset, id: lastId })).toString('base64url');
}

function decodePageToken(token: string): { offset: number; lastId: string } {
  try {
    const { o, id } = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (Number.isInteger(o) && o >= 0 && typeof id === 'string') return { offset: o, lastId: id };
  } catch {
    // falls through to the error
  }
  throw new Error('Invalid pageToken: pass the nextPageToken a previous task_list returned.');
}

/** One `{ name, description?, text? | url? | data? }` from task_update, as an A2A Artifact with one Part. */
export function toArtifactInput(raw: unknown, index: number): ArtifactInput {
  const a = raw as Args | null;
  if (!a || typeof a !== 'object') throw new Error(`artifacts[${index}] must be an object`);
  const name = str(a.name, `artifacts[${index}].name`, { required: true })!;
  const description = str(a.description, `artifacts[${index}].description`);
  const given = (['text', 'url', 'data'] as const).filter(k => a[k] !== undefined && a[k] !== null);
  if (given.length !== 1) throw new Error(`artifacts[${index}] ("${name}") needs exactly one of text, url or data`);
  const kind = given[0];
  if (kind !== 'data' && typeof a[kind] !== 'string') throw new Error(`artifacts[${index}].${kind} must be a string`);
  const part: Part = { [kind]: a[kind] };
  return { name, ...(description ? { description } : {}), parts: [part] };
}

export default class TaskService {
  readonly store: TaskStore;
  readonly projects: ProjectStore;
  readonly events: EventLog;
  private gateway?: RemoteGateway;
  private mail: MailBox;
  private agentExited?: (sessionId: string) => Promise<boolean>;
  private waiter: TaskWaiter;

  constructor(deps: TaskServiceDeps = {}) {
    this.store = deps.store ?? new TaskStore();
    this.projects = deps.projects ?? new ProjectStore();
    this.events = deps.events ?? new EventLog();
    this.gateway = deps.gateway;
    this.mail = deps.mail ?? new MailBox(this.events.home, deps.now);
    this.agentExited = deps.agentExited;
    this.waiter = new TaskWaiter({
      store: this.store,
      events: this.events,
      readTask: (caller, taskId) => this.readTask(caller, taskId),
      now: deps.now ?? Date.now,
      sleep: deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms))),
      pollMs: deps.pollMs ?? 1000,
    });
  }

  /** The caller `label` in a project. Throws if the project or the member doesn't exist. */
  caller(projectId: string, label: string): Caller {
    const project = this.projects.requireProject(projectId);
    if (!findMemberByLabel(project, label)) {
      throw new Error(`${label} is not a member of project ${projectId}.`);
    }
    return { project, label };
  }

  /** The pane a caller works in, if it has one. */
  private paneOfCaller(caller: Caller): string | undefined {
    const { project, label } = caller;
    return findMemberByLabel(project, label)?.sessionId || undefined;
  }

  private loadTask(caller: Caller, taskId: string): Task {
    const task = this.store.get(caller.project.id, taskId);
    if (!task) throw new Error(`TaskNotFoundError: no task ${taskId} in project ${caller.project.id}.`);
    return task;
  }

  /** True for the orchestrator, the sender and the assignee of the task. */
  canSee(caller: Caller, task: Task): boolean {
    const meta = itermMeta(task);
    return caller.label === ORCHESTRATOR_LABEL || caller.label === meta.from || caller.label === meta.to;
  }

  /** The agent pane of a member, or undefined for the orchestrator, shells and unknown labels. */
  private paneOf(project: Project, label: string): string | undefined {
    if (label === ORCHESTRATOR_LABEL) return undefined;
    const member = findMemberByLabel(project, label);
    if (member?.kind !== 'agent' || member.sessionId === project.orchestratorSessionId) return undefined;
    return member.sessionId;
  }

  /**
   * Keeps a change for a member to look at. Nothing is typed: the monitor
   * points the member's pane at it once the pane is idle, and the member
   * reading the task clears it. Never the orchestrator (it learns through
   * wait and events) and never the caller's own pane.
   */
  private async queue(caller: Caller, label: string, taskId: string): Promise<NudgeResult> {
    const sessionId = this.paneOf(caller.project, label);
    if (!sessionId || sessionId === this.paneOfCaller(caller)) return { nudged: false };
    this.mail.notify(caller.project.id, label, taskId, sessionId);
    if (this.agentExited && await this.agentExited(sessionId).catch(() => false)) {
      return {
        nudged: false,
        queued: true,
        exited: true,
        reason: `The agent "${label}" is not running: its pane shows a shell, so nothing will reach it. The task is kept; use relaunch_agent to start the agent again, and it will see the task with task_list.`,
      };
    }
    return { nudged: false, queued: true };
  }

  /** The tasks `caller` has read: whatever changed for it so far is no longer unread. */
  private markRead(caller: Caller, taskIds: string[]): void {
    if (caller.label === ORCHESTRATOR_LABEL || taskIds.length === 0) return;
    this.mail.markRead(caller.project.id, caller.label, taskIds);
  }

  private isRemote(project: Project, label: string): boolean {
    return findMemberByLabel(project, label)?.kind === 'remote';
  }

  /** Why a remote member can't be given a task, if it can't. */
  private remoteProblem(member: Member): string | undefined {
    if (!member.remote?.cardUrl) return `${member.label} is a remote member without a card URL (it can only send tasks); add an agent to call with add_remote_agent.`;
    if (!this.gateway) return `${member.label} is a remote A2A agent, and this daemon has no remote gateway.`;
    return undefined;
  }

  /** Remote members have no pane: the gateway sends the task and mirrors it as R-<n>. They get no mail. */
  private async sendToRemote(caller: Caller, to: string, message: string, contextId: string | undefined) {
    try {
      const result = await this.gateway!.send({ projectId: caller.project.id, from: caller.label, to, message, ...(contextId ? { contextId } : {}) });
      return { taskId: result.taskId, to, nudged: false };
    } catch (error) {
      return { to, nudged: false, error: (error as Error).message };
    }
  }

  /** A reply on a mirrored R-<n> task goes to the remote agent through the gateway, which writes the store. Remote members have no pane, so they get no mail. */
  private async replyToRemote(caller: Caller, task: Task, message: MessageContent): Promise<{ task: Task; nudge: NudgeResult }> {
    if (!this.gateway) throw new Error('UnsupportedOperationError: this daemon has no remote gateway');
    await this.gateway.reply({ projectId: caller.project.id, from: caller.label, taskId: task.id, message: contentText(message) });
    return { task: this.store.get(caller.project.id, task.id) ?? task, nudge: { nudged: false } };
  }

  /** A cancel of a mirrored R-<n> task goes out as CancelTask through the gateway, which writes the store. */
  private async cancelOnRemote(caller: Caller, task: Task, reason: string | undefined): Promise<{ task: Task; nudge: NudgeResult }> {
    if (!this.gateway) throw new Error('UnsupportedOperationError: this daemon has no remote gateway');
    await this.gateway.cancel({ projectId: caller.project.id, from: caller.label, taskId: task.id, ...(reason ? { reason } : {}) });
    return { task: this.store.get(caller.project.id, task.id) ?? task, nudge: { nudged: false } };
  }

  /**
   * task_send: one task per assignee (`to` is a label or a list of them),
   * each answered with `{ taskId, to, nudged }` or `{ to, nudged, error }`.
   */
  async sendMany(caller: Caller, args: Args) {
    const { project } = caller;
    const message = str(args.message, 'message', { required: true })!;
    const contextId = str(args.contextId, 'contextId') ?? project.contextId;
    const rawTo = args.to;
    const assignees = [...new Set(Array.isArray(rawTo) ? rawTo.map(String) : rawTo === undefined ? [] : [String(rawTo)])];
    if (assignees.length === 0) throw new Error('to is required: a member label, or a list of them');

    return Promise.all(assignees.map(async assignee => {
      const problem = this.assigneeProblem(caller, assignee);
      if (problem) return { to: assignee, nudged: false, error: problem };
      if (this.isRemote(project, assignee)) return this.sendToRemote(caller, assignee, message, contextId);
      const { task, ...nudge } = await this.sendOne(caller, assignee, message, contextId);
      return task ? { taskId: task.id, to: assignee, ...nudge } : { to: assignee, ...nudge };
    }));
  }

  /**
   * Creates one task from `caller` for member `assignee` and nudges its pane. The
   * core of task_send, also used by the A2A server for SendMessage. No `task`
   * in the result means it was not created, and `error` says why.
   */
  async sendOne(caller: Caller, assignee: string, message: MessageContent, contextId?: string): Promise<{ task?: Task } & NudgeResult> {
    const { project } = caller;
    const problem = this.assigneeProblem(caller, assignee);
    if (problem) return { nudged: false, error: problem };
    const toSessionId = this.paneOf(project, assignee);
    const context = contextId ?? project.contextId;
    let task: Task;
    try {
      task = this.store.create(project.id, {
        from: caller.label,
        to: assignee,
        ...(toSessionId ? { toSessionId } : {}),
        message,
        ...(context ? { contextId: context } : {}),
      });
    } catch (error) {
      return { nudged: false, error: (error as Error).message };
    }
    const nudge = await this.queue(caller, assignee, task.id);
    return { task, ...nudge, ...(assignee === ORCHESTRATOR_LABEL ? ORCHESTRATOR_DELIVERY : {}) };
  }

  /** Why `caller` can't give a task to `assignee`, if it can't. */
  assigneeProblem(caller: Caller, assignee: string): string | undefined {
    if (assignee === caller.label) return `You can't send a task to yourself (${assignee}).`;
    if (assignee === ORCHESTRATOR_LABEL) return undefined;
    const member = findMemberByLabel(caller.project, assignee);
    if (!member) return `${assignee} is not a member of project ${caller.project.id}.`;
    if (member.kind === 'remote') return this.linkProblem(caller, assignee) ?? this.remoteProblem(member);
    if (member.kind !== 'agent') return `${assignee} is a shell pane, not an agent; tasks go to agents.`;
    if (member.sessionId === this.paneOfCaller(caller)) return `You can't send a task to yourself (${assignee}).`;
    return this.linkProblem(caller, assignee);
  }

  /**
   * Workers don't hand work to each other. In a project with a charter, a
   * worker may task_send only the orchestrator (checked before), the members it
   * checks or that check it, and its `talks-to` pairs (`linksOf`). A project
   * without a charter has no links to check against: unrestricted, and so is
   * one without an orchestrator session, which has no one to send it to. Replies and
   * updates on a task are not sends, so they never come here.
   */
  private linkProblem(caller: Caller, assignee: string): string | undefined {
    const { charter } = caller.project;
    if (!charter || !caller.project.orchestratorSessionId || caller.label === ORCHESTRATOR_LABEL) return undefined;
    if (findMemberByLabel(caller.project, caller.label)?.kind !== 'agent') return undefined;
    return linksOf(charter, caller.label).includes(assignee) ? undefined : 'Send it to the orchestrator; it decides who does it.';
  }

  /** task_get: the task as `taskView`, if `caller` may read it. */
  get(caller: Caller, args: Args) {
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    return taskView(this.openTask(caller, taskId), optionalCount(args.historyLength, 'historyLength'));
  }

  /** The task as `readTask` gives it, and read: the caller's mail about it is cleared. */
  openTask(caller: Caller, taskId: string): Task {
    const task = this.readTask(caller, taskId);
    this.markRead(caller, [taskId]);
    return task;
  }

  /** The task, if it exists and `caller` may read it: the sender, the assignee or the orchestrator. */
  readTask(caller: Caller, taskId: string): Task {
    const task = this.loadTask(caller, taskId);
    if (!this.canSee(caller, task)) throw new Error(`Not allowed: ${taskId} is between ${itermMeta(task).from} and ${itermMeta(task).to}; only they and the orchestrator may read it.`);
    return task;
  }

  /** task_list, as A2A ListTasks: the tasks the caller may see, newest update first, one page at a time. */
  list(caller: Caller, args: Args) {
    const { tasks, nextPageToken, pageSize, totalSize, historyLength, includeArtifacts } = this.listFor(caller, args);
    return {
      tasks: tasks.map(t => {
        const { artifacts, ...view } = taskView(t, historyLength);
        return includeArtifacts ? { ...view, artifacts } : view;
      }),
      nextPageToken,
      pageSize,
      totalSize,
    };
  }

  /**
   * One page of the tasks `caller` may see, with the filters of task_list
   * (`state` as a short name). The core of task_list, also used by the A2A
   * server; `historyLength` and `includeArtifacts` are for the caller to apply.
   */
  listFor(caller: Caller, args: Args): { tasks: Task[]; nextPageToken: string; pageSize: number; totalSize: number; historyLength?: number; includeArtifacts: boolean } {
    const contextId = str(args.contextId, 'contextId');
    const from = str(args.from, 'from');
    const to = str(args.to, 'to');
    const rawState = str(args.state, 'state');
    if (rawState !== undefined && !TASK_STATE_NAMES.includes(rawState as TaskStateName)) throw new Error(`state must be one of ${TASK_STATE_NAMES.join(', ')}`);
    const after = str(args.statusTimestampAfter, 'statusTimestampAfter');
    if (after !== undefined && Number.isNaN(Date.parse(after))) throw new Error('statusTimestampAfter must be an ISO 8601 timestamp, e.g. 2026-12-05T10:00:00Z');

    let pageSize = DEFAULT_PAGE_SIZE;
    if (args.pageSize !== undefined && args.pageSize !== null) {
      pageSize = Number(args.pageSize);
      if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw new Error(`pageSize must be a whole number from 1 to ${MAX_PAGE_SIZE}`);
    }
    const historyLength = optionalCount(args.historyLength, 'historyLength');
    if (args.includeArtifacts !== undefined && args.includeArtifacts !== null && typeof args.includeArtifacts !== 'boolean') throw new Error('includeArtifacts must be true or false');
    const includeArtifacts = args.includeArtifacts === true;
    const pageToken = str(args.pageToken, 'pageToken');
    const token = pageToken === undefined ? undefined : decodePageToken(pageToken);

    const matching = this.store.list(caller.project.id, {
      ...(contextId ? { contextId } : {}),
      ...(from ? { from } : {}),
      ...(to ? { to } : {}),
      ...(rawState ? { states: [toTaskState(rawState as TaskStateName)] } : {}),
      ...(after ? { statusTimestampAfter: after } : {}),
    }).filter(t => this.canSee(caller, t));

    let start = 0;
    if (token) {
      const seenAt = matching.findIndex(t => t.id === token.lastId);
      start = Math.max(token.offset, seenAt + 1);
    }
    const page = matching.slice(start, start + pageSize);
    const end = start + page.length;
    this.markRead(caller, page.map(t => t.id));
    return {
      tasks: page,
      nextPageToken: end < matching.length ? encodePageToken(end, page[page.length - 1].id) : '',
      pageSize,
      totalSize: matching.length,
      ...(historyLength !== undefined ? { historyLength } : {}),
      includeArtifacts,
    };
  }

  /** task_update: the assignee's state, message and artifacts, with mail for the sender when it must act. */
  async update(caller: Caller, args: Args) {
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const task = this.loadTask(caller, taskId);
    const meta = itermMeta(task);
    if (caller.label !== meta.to) throw new Error(`Not allowed: only the assignee (${meta.to}) can update ${taskId}.`);
    if (!isOpen(task.status.state)) throw new Error(`UnsupportedOperationError: ${taskId} is already ${toTaskStateName(task.status.state)}; a finished task can't be updated.`);

    const rawState = str(args.state, 'state');
    if (rawState !== undefined && !UPDATE_STATES.includes(rawState as TaskStateName)) {
      throw new Error(`state must be one of ${UPDATE_STATES.join(', ')}`);
    }
    const state = rawState as TaskStateName | undefined;
    const message = str(args.message, 'message');
    if (state && MESSAGE_STATES.includes(state) && !message) {
      throw new Error(`state ${state} needs a message: ${state === 'input-required' || state === 'auth-required' ? 'the question' : state === 'completed' ? 'the one-sentence result' : 'the reason'}.`);
    }
    if (args.artifacts !== undefined && !Array.isArray(args.artifacts)) throw new Error('artifacts must be an array');
    const artifacts = (args.artifacts as unknown[] | undefined)?.map(toArtifactInput);
    if (!state && !message && !artifacts?.length) throw new Error('Nothing to update: pass state, message or artifacts.');

    const updated = this.store.update(caller.project.id, taskId, {
      by: caller.label,
      ...(state ? { state: toTaskState(state) } : {}),
      ...(message ? { message } : {}),
      ...(artifacts?.length ? { artifacts } : {}),
    });
    const short = toTaskStateName(updated.status.state);
    // A task the assignee just finished has nothing left for it to read.
    if (isTerminalState(updated.status.state)) this.markRead(caller, [taskId]);
    if (state === 'completed') maybeRetire(caller.project, caller.label, this.projects);
    const result: Record<string, unknown> = { taskId, state: short };
    if (state && MESSAGE_STATES.includes(state)) {
      Object.assign(result, await this.queue(caller, meta.from, taskId));
    } else {
      result.nudged = false;
    }
    return result;
  }

  /** Adds `message` to a task as its sender or the orchestrator and keeps the change for the assignee. The core of task_reply, also used by the A2A server. */
  async replyTo(caller: Caller, taskId: string, message: MessageContent): Promise<{ task: Task; nudge: NudgeResult }> {
    const task = this.loadTask(caller, taskId);
    const meta = itermMeta(task);
    if (caller.label !== meta.from && caller.label !== ORCHESTRATOR_LABEL) throw new Error(`Not allowed: only the sender (${meta.from}) or the orchestrator can reply to ${taskId}.`);
    if (caller.label === meta.to) throw new Error(`You are the assignee of ${taskId}; task_reply is for its sender. Answer with task_update (state: completed, message: the answer).`);
    if (!isOpen(task.status.state)) throw new Error(`UnsupportedOperationError: ${taskId} is already ${toTaskStateName(task.status.state)}; send a new task instead.`);
    if (meta.remote) return this.replyToRemote(caller, task, message);

    const updated = this.store.update(caller.project.id, taskId, {
      by: caller.label,
      message,
      ...(isInterruptedState(task.status.state) ? { state: toTaskState('working') } : {}),
    });
    return { task: updated, nudge: await this.queue(caller, meta.to, taskId) };
  }

  /** Cancels an open task as its sender or the orchestrator and keeps the change for the assignee, which must stop. The core of task_cancel, also used by the A2A server. */
  async cancelAs(caller: Caller, taskId: string, reason?: string): Promise<{ task: Task; nudge: NudgeResult }> {
    const task = this.loadTask(caller, taskId);
    const meta = itermMeta(task);
    if (caller.label !== meta.from && caller.label !== ORCHESTRATOR_LABEL) throw new Error(`Not allowed: only the sender (${meta.from}) or the orchestrator can cancel ${taskId}.`);
    if (!isOpen(task.status.state)) throw new Error(`TaskNotCancelableError: ${taskId} is already ${toTaskStateName(task.status.state)}.`);
    if (meta.remote) return this.cancelOnRemote(caller, task, reason);

    const updated = this.store.update(caller.project.id, taskId, {
      by: caller.label,
      state: toTaskState('canceled'),
      ...(reason ? { message: reason } : {}),
    });
    return { task: updated, nudge: await this.queue(caller, meta.to, taskId) };
  }

  /**
   * What a Claude worker's Stop hook may tell the model as its turn ends, so a
   * pointer reaches it without being typed into the pane: its unread tasks
   * (counted as a pointer), else open tasks it did not update (flagged, so each
   * unchanged state is reminded once). Nothing on a continuation the hook
   * itself caused (`stopHookActive`), and nothing for the orchestrator.
   */
  stopCheck(caller: Caller, stopHookActive: boolean): { reason?: string } {
    const { project, label } = caller;
    const sessionId = this.paneOf(project, label);
    if (stopHookActive || !sessionId) return {};
    const unread = this.mail.unread(project.id, label, sessionId);
    if (unread.length) {
      const ids = unread.map(item => item.taskId);
      this.mail.pushed(project.id, label, ids);
      return { reason: mailText(ids) };
    }
    const open = forPane(this.store.list(project.id, { to: label, states: OPEN_STATES }), sessionId)
      .filter(task => !itermMeta(task).stalled && !itermMeta(task).stallNudged)
      .reverse(); // oldest update first
    if (open.length === 0) return {};
    for (const task of open) markReminded(this.store, project.id, task.id);
    return { reason: mailText([], open.map(task => task.id)) };
  }

  /** task_wait: news on the tasks the caller sent or was assigned (the orchestrator: all), or on `taskIds`. */
  async wait(caller: Caller, args: Args, signal?: AbortSignal) {
    const result = await this.waiter.wait(caller, args, signal);
    this.markRead(caller, result.changed.map(task => task.id));
    return result;
  }
}
