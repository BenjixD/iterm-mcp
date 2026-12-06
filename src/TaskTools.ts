import EventLog, { LoggedEvent, Positions, decodeCursor, encodeCursor } from './EventLog.js';
import ProjectStore, { Project } from './ProjectStore.js';
import { ownSessionId } from './ItermScript.js';
import { markMessage, senderMarkFor } from './Sender.js';
import SessionIO, { OutgoingMessage, SendResult } from './SessionIO.js';
import TaskStore, { ArtifactInput, MessageContent, TaskEventData, a2aEnabled, summarize } from './TaskStore.js';
import { a2aHttpEnabled } from './a2a/contracts.js';
import type { RemoteCancelInput, RemoteReplyInput, RemoteSendInput, RemoteSendResult } from './a2a/contracts.js';
import {
  INTERRUPTED_STATES,
  ITERM_META,
  ItermMessageMeta,
  Message,
  Part,
  ShortState,
  Task,
  TaskState,
  TERMINAL_STATES,
  itermMeta,
  messageText,
  toShortState,
  toTaskState,
} from './A2ATypes.js';

/**
 * The task_* MCP tools (docs/a2a-design.md, "Tools" and "Waking a CLI
 * agent: the nudge"): who may call, the nudge typed into the other side's
 * pane, and compact results. index.ts only holds the schemas and dispatches
 * here; the data lives in TaskStore.
 *
 * The caller is the member whose pane the call comes from (ownSessionId(),
 * which is right in Claude Code and, inside asCaller, in opencode). A label
 * is never taken from the arguments.
 */

export const TASK_TOOL_NAMES = ['task_send', 'task_get', 'task_list', 'task_update', 'task_reply', 'task_cancel', 'task_wait'] as const;
export type TaskToolName = (typeof TASK_TOOL_NAMES)[number];

/** The tools to list and accept: all of them with ITERM_MCP_A2A=1, none otherwise. */
export function listedTaskTools(env: NodeJS.ProcessEnv = process.env): readonly TaskToolName[] {
  return a2aEnabled(env) ? TASK_TOOL_NAMES : [];
}

export function isTaskTool(name: string): name is TaskToolName {
  return (TASK_TOOL_NAMES as readonly string[]).includes(name);
}

/** States an assignee may set with task_update. */
export const UPDATE_STATES: readonly ShortState[] = ['working', 'input-required', 'auth-required', 'completed', 'failed', 'rejected'];
/** States that need a message: the question, the result, the reason. */
const MESSAGE_STATES: readonly ShortState[] = ['input-required', 'auth-required', 'completed', 'failed', 'rejected'];
/** States whose change the sender must act on, so it gets a nudge if it is a worker. These are the same states that need a message; split this out if they ever differ. */
const NUDGE_SENDER_STATES = MESSAGE_STATES;

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
export const DEFAULT_WAIT_SECONDS = 50;
export const MAX_WAIT_SECONDS = 60;
const LAST_MESSAGE_MAX = 400;
const ARTIFACT_VALUE_MAX = 200;

/** Calls an /_admin/remote/* endpoint of the A2A daemon (daemonRequest in src/a2a/daemonClient.ts). */
export type RemoteRequester = (path: string, body?: unknown) => Promise<any>;

const DAEMON_CLIENT_MODULE: string = './a2a/daemonClient.js';

const daemonRequester: RemoteRequester = async (path, body) => {
  const { daemonRequest } = await import(DAEMON_CLIENT_MODULE) as { daemonRequest: RemoteRequester };
  return daemonRequest(path, body);
};

export interface TaskToolsDeps {
  store?: TaskStore;
  projects?: ProjectStore;
  events?: EventLog;
  /** The caller's pane. Default: ownSessionId(). */
  self?: () => string | undefined;
  /** Types the nudges. Default: SessionIO.send. */
  send?: (messages: OutgoingMessage[]) => Promise<SendResult[]>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often task_wait looks at the event log. Default 1000. */
  pollMs?: number;
  /** Talks to the daemon for remote members. Default: daemonRequest. */
  remote?: RemoteRequester;
}

export interface Caller {
  project: Project;
  /** 'orchestrator' or a member label. */
  label: string;
  pane: string;
}

export interface NudgeResult {
  nudged: boolean;
  error?: string;
  warning?: string;
}

type Args = Record<string, unknown>;

const SHORT_STATES: readonly ShortState[] = ['submitted', 'working', 'input-required', 'auth-required', 'completed', 'failed', 'canceled', 'rejected'];

const isOpen = (state: TaskState) => !TERMINAL_STATES.includes(state);
const needsClient = (state: TaskState) => INTERRUPTED_STATES.includes(state);
/** Done, or waiting on someone else: nothing more happens without them. */
const settled = (state: TaskState) => !isOpen(state) || needsClient(state);

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function str(value: unknown, name: string, { required = false }: { required?: boolean } = {}): string | undefined {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    if (required) throw new Error(`${name} is required`);
    return undefined;
  }
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value;
}

/** A whole number, 0 or more, or undefined if not given. */
function optionalCount(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, 0 or more`);
  return n;
}

function partValue(part: Part): string {
  if (typeof part.text === 'string') return part.text;
  if (typeof part.url === 'string') return part.url;
  if (part.data !== undefined) return JSON.stringify(part.data);
  return part.raw !== undefined ? '(binary)' : '';
}

function partView(part: Part): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (part.text !== undefined) out.text = part.text;
  if (part.url !== undefined) out.url = part.url;
  if (part.data !== undefined) out.data = part.data;
  if (part.raw !== undefined) out.raw = part.raw;
  if (part.filename) out.filename = part.filename;
  if (part.mediaType) out.mediaType = part.mediaType;
  return out;
}

function lastMessageText(task: Task): string {
  const last = task.history?.length ? task.history[task.history.length - 1] : task.status.message;
  return cut(messageText(last), LAST_MESSAGE_MAX);
}

function writer(task: Task, message: Message): string {
  const meta = message.metadata?.[ITERM_META] as Partial<ItermMessageMeta> | undefined;
  if (meta?.from) return meta.from;
  const t = itermMeta(task);
  return message.role === 'ROLE_AGENT' ? t.to : t.from;
}

/** The compact form task_wait returns per task: no history. */
export function compactTask(task: Task) {
  const meta = itermMeta(task);
  return {
    id: task.id,
    from: meta.from,
    to: meta.to,
    state: toShortState(task.status.state),
    ...(meta.stalled ? { stalled: true } : {}),
    lastMessage: lastMessageText(task),
    artifacts: (task.artifacts ?? []).map(a => ({
      name: a.name ?? a.artifactId,
      ...(a.parts.length ? { value: cut(partValue(a.parts[0]), ARTIFACT_VALUE_MAX) } : {}),
    })),
  };
}

/** The whole task for task_get: state, history and artifacts, with short state names. */
export function taskView(task: Task, historyLength?: number) {
  const meta = itermMeta(task);
  let history = task.history ?? [];
  if (historyLength !== undefined) history = historyLength === 0 ? [] : history.slice(-historyLength);
  return {
    id: task.id,
    contextId: task.contextId,
    from: meta.from,
    to: meta.to,
    state: toShortState(task.status.state),
    ...(meta.stalled ? { stalled: true } : {}),
    createdAt: meta.createdAt,
    updatedAt: task.status.timestamp,
    history: history.map(m => {
      const nonText = m.parts.filter(p => typeof p.text !== 'string');
      return {
        from: writer(task, m),
        text: messageText(m),
        ...(nonText.length ? { parts: nonText.map(partView) } : {}),
      };
    }),
    artifacts: (task.artifacts ?? []).map(a => ({
      artifactId: a.artifactId,
      name: a.name,
      ...(a.description ? { description: a.description } : {}),
      parts: a.parts.map(partView),
    })),
  };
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

export default class TaskTools {
  readonly store: TaskStore;
  readonly projects: ProjectStore;
  readonly events: EventLog;
  private self: () => string | undefined;
  private send: (messages: OutgoingMessage[]) => Promise<SendResult[]>;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private pollMs: number;
  private remote: RemoteRequester;

  constructor(deps: TaskToolsDeps = {}) {
    this.store = deps.store ?? new TaskStore();
    this.projects = deps.projects ?? new ProjectStore();
    this.events = deps.events ?? new EventLog();
    this.self = deps.self ?? (() => ownSessionId());
    this.send = deps.send ?? (messages => new SessionIO().send(messages));
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.pollMs = deps.pollMs ?? 1000;
    this.remote = deps.remote ?? daemonRequester;
  }

  /** Runs a tool by name. The result is plain data for JSON. */
  async call(name: TaskToolName, args: Args = {}): Promise<unknown> {
    switch (name) {
      case 'task_send': return this.taskSend(args);
      case 'task_get': return this.taskGet(args);
      case 'task_list': return this.taskList(args);
      case 'task_update': return this.taskUpdate(args);
      case 'task_reply': return this.taskReply(args);
      case 'task_cancel': return this.taskCancel(args);
      case 'task_wait': return this.taskWait(args);
    }
  }

  /**
   * Who is calling, from the pane the call comes from. With no projectId, the
   * project the caller belongs to (an error if none or several). A pane that
   * is a project's orchestrator and also one of its sessions counts once, as
   * the orchestrator.
   */
  caller(projectId?: string): Caller {
    const pane = this.self();
    if (!pane) throw new Error("Can't tell which pane this call comes from, so the task tools can't tell who you are. Use them from a pane that is registered in a project.");
    const memberships: Caller[] = [];
    for (const project of this.projects.list()) {
      if (projectId !== undefined && project.id !== projectId) continue;
      if (project.orchestratorSessionId === pane) {
        memberships.push({ project, label: 'orchestrator', pane });
        continue;
      }
      const member = project.sessions.find(s => s.sessionId === pane);
      if (member) memberships.push({ project, label: member.label, pane });
    }
    if (projectId !== undefined) {
      this.projects.requireProject(projectId);
      if (memberships.length === 0) throw new Error(`Your pane (${pane}) is not a member of project ${projectId}.`);
    } else if (memberships.length === 0) {
      throw new Error(`Your pane (${pane}) is not a member of any project, so you can't use the task tools.`);
    } else if (memberships.length > 1) {
      throw new Error(`You are a member of several projects (${memberships.map(m => m.project.id).join(', ')}); pass projectId.`);
    }
    return memberships[0];
  }

  private loadTask(caller: Caller, taskId: string): Task {
    const task = this.store.get(caller.project.id, taskId);
    if (!task) throw new Error(`TaskNotFoundError: no task ${taskId} in project ${caller.project.id}.`);
    return task;
  }

  private canSee(caller: Caller, task: Task): boolean {
    const meta = itermMeta(task);
    return caller.label === 'orchestrator' || caller.label === meta.from || caller.label === meta.to;
  }

  /** The agent pane of a member, or undefined for the orchestrator, shells and unknown labels. */
  private paneOf(project: Project, label: string): string | undefined {
    if (label === 'orchestrator') return undefined;
    const member = project.sessions.find(s => s.label === label && s.kind === 'agent');
    if (!member || member.sessionId === project.orchestratorSessionId) return undefined;
    return member.sessionId;
  }

  /**
   * Types a short line into a member's pane, marked as from the caller. Never
   * the orchestrator's pane (it learns through task_wait and events), and
   * never the caller's own.
   */
  private async nudge(caller: Caller, label: string, text: string): Promise<NudgeResult> {
    const sessionId = this.paneOf(caller.project, label);
    if (!sessionId || sessionId === caller.pane) return { nudged: false };
    try {
      const mark = senderMarkFor(sessionId, this.projects, caller.pane);
      const [r] = await this.send([{ sessionId, text: markMessage(text, mark) }]);
      if (!r?.ok) return { nudged: false, error: `Could not nudge ${label}: ${r?.error ?? 'unknown error'}` };
      return {
        nudged: true,
        ...(r.possiblyUnsent ? { warning: `The nudge may be sitting unsent in ${label}'s input box.` } : {}),
      };
    } catch (error) {
      return { nudged: false, error: `Could not nudge ${label}: ${(error as Error).message}` };
    }
  }

  private isRemote(project: Project, label: string): boolean {
    return project.sessions.some(s => s.label === label && s.kind === 'remote');
  }

  /** Why a remote member can't be given a task, if it can't. */
  private remoteProblem(member: Project['sessions'][number]): string | undefined {
    if (!member.remote?.cardUrl) return `${member.label} is a remote member without a card URL (it can only send tasks); add an agent to call with add_remote_agent.`;
    if (!a2aHttpEnabled()) return `${member.label} is a remote A2A agent; set ITERM_MCP_A2A_HTTP=1 to use remote agents.`;
    return undefined;
  }

  /** Remote members have no pane: the daemon sends the task and mirrors it as R-<n>. They are never nudged. */
  private async sendToRemote(caller: Caller, to: string, message: string, contextId: string | undefined) {
    try {
      const input: RemoteSendInput = { projectId: caller.project.id, from: caller.label, to, message, ...(contextId ? { contextId } : {}) };
      const result = await this.remote('/_admin/remote/send', input) as RemoteSendResult;
      return { taskId: result.taskId, to, nudged: false };
    } catch (error) {
      return { to, nudged: false, error: (error as Error).message };
    }
  }

  /** A reply on a mirrored R-<n> task goes to the remote agent through the daemon, which writes the store. Remote members have no pane, so nobody is nudged. */
  private async replyToRemote(caller: Caller, task: Task, message: MessageContent): Promise<{ task: Task; nudge: NudgeResult }> {
    const text = typeof message === 'string' ? message : messageText({ messageId: '', role: 'ROLE_USER', parts: message });
    const input: RemoteReplyInput = { projectId: caller.project.id, from: caller.label, taskId: task.id, message: text };
    await this.remote('/_admin/remote/reply', input);
    return { task: this.store.get(caller.project.id, task.id) ?? task, nudge: { nudged: false } };
  }

  /** A cancel of a mirrored R-<n> task goes out as CancelTask through the daemon, which writes the store. */
  private async cancelOnRemote(caller: Caller, task: Task, reason: string | undefined): Promise<{ task: Task; nudge: NudgeResult }> {
    const input: RemoteCancelInput = { projectId: caller.project.id, from: caller.label, taskId: task.id, ...(reason ? { reason } : {}) };
    await this.remote('/_admin/remote/cancel', input);
    return { task: this.store.get(caller.project.id, task.id) ?? task, nudge: { nudged: false } };
  }

  private async taskSend(args: Args) {
    const caller = this.caller(str(args.projectId, 'projectId'));
    const { project } = caller;
    const message = str(args.message, 'message', { required: true })!;
    const contextId = str(args.contextId, 'contextId') ?? project.contextId;
    const rawTo = args.to;
    const recipients = [...new Set(Array.isArray(rawTo) ? rawTo.map(String) : rawTo === undefined ? [] : [String(rawTo)])];
    if (recipients.length === 0) throw new Error('to is required: a member label, or a list of them');

    return Promise.all(recipients.map(async to => {
      const problem = this.recipientProblem(caller, to);
      if (problem) return { to, nudged: false, error: problem };
      if (this.isRemote(project, to)) return this.sendToRemote(caller, to, message, contextId);
      const { task, nudged, error, warning } = await this.sendOne(caller, to, message, contextId);
      if (!task) return { to, nudged: false, error };
      return { taskId: task.id, to, nudged, ...(error ? { error } : {}), ...(warning ? { warning } : {}) };
    }));
  }

  /**
   * Creates one task from `caller` to member `to` and nudges its pane. The
   * core of task_send, also used by the A2A server for a remote caller. No
   * `task` in the result means it was not created, and `error` says why.
   */
  async sendOne(caller: Caller, to: string, message: MessageContent, contextId?: string): Promise<{ task?: Task; nudged: boolean; error?: string; warning?: string }> {
    const { project } = caller;
    const problem = this.recipientProblem(caller, to);
    if (problem) return { nudged: false, error: problem };
    const toSessionId = this.paneOf(project, to);
    const context = contextId ?? project.contextId;
    let task: Task;
    try {
      task = this.store.create(project.id, {
        from: caller.label,
        to,
        ...(toSessionId ? { toSessionId } : {}),
        message,
        ...(context ? { contextId: context } : {}),
      });
    } catch (error) {
      return { nudged: false, error: (error as Error).message };
    }
    const brief = typeof message === 'string' ? message : messageText({ messageId: '', role: 'ROLE_USER', parts: message }) || '(no text)';
    const n = await this.nudge(caller, to, `${task.id}: ${summarize(brief)} (task_get "${task.id}" for the full task)`);
    return { task, ...n };
  }

  private recipientProblem(caller: Caller, to: string): string | undefined {
    if (to === caller.label) return `You can't send a task to yourself (${to}).`;
    if (to === 'orchestrator') return undefined;
    const member = caller.project.sessions.find(s => s.label === to);
    if (!member) return `${to} is not a member of project ${caller.project.id}.`;
    if (member.kind === 'remote') return this.remoteProblem(member);
    if (member.kind !== 'agent') return `${to} is a shell pane, not an agent; tasks go to agents.`;
    if (member.sessionId === caller.pane) return `You can't send a task to yourself (${to}).`;
    return undefined;
  }

  private taskGet(args: Args) {
    const caller = this.caller(str(args.projectId, 'projectId'));
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const task = this.readTask(caller, taskId);
    return taskView(task, optionalCount(args.historyLength, 'historyLength'));
  }

  /** The task, if it exists and `caller` may read it: the sender, the assignee or the orchestrator. */
  readTask(caller: Caller, taskId: string): Task {
    const task = this.loadTask(caller, taskId);
    if (!this.canSee(caller, task)) throw new Error(`Not allowed: ${taskId} is between ${itermMeta(task).from} and ${itermMeta(task).to}; only they and the orchestrator may read it.`);
    return task;
  }

  /** A2A ListTasks: the tasks the caller may see, newest update first, one page at a time. */
  private taskList(args: Args) {
    const caller = this.caller(str(args.projectId, 'projectId'));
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
    if (rawState !== undefined && !SHORT_STATES.includes(rawState as ShortState)) throw new Error(`state must be one of ${SHORT_STATES.join(', ')}`);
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
      ...(rawState ? { states: [toTaskState(rawState as ShortState)] } : {}),
      ...(after ? { statusTimestampAfter: after } : {}),
    }).filter(t => this.canSee(caller, t));

    let start = 0;
    if (token) {
      const seenAt = matching.findIndex(t => t.id === token.lastId);
      start = Math.max(token.offset, seenAt + 1);
    }
    const page = matching.slice(start, start + pageSize);
    const end = start + page.length;
    return {
      tasks: page,
      nextPageToken: end < matching.length ? encodePageToken(end, page[page.length - 1].id) : '',
      pageSize,
      totalSize: matching.length,
      ...(historyLength !== undefined ? { historyLength } : {}),
      includeArtifacts,
    };
  }

  private async taskUpdate(args: Args) {
    const caller = this.caller(str(args.projectId, 'projectId'));
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const task = this.loadTask(caller, taskId);
    const meta = itermMeta(task);
    if (caller.label !== meta.to) throw new Error(`Not allowed: only the assignee (${meta.to}) can update ${taskId}.`);
    if (!isOpen(task.status.state)) throw new Error(`UnsupportedOperationError: ${taskId} is already ${toShortState(task.status.state)}; a finished task can't be updated.`);

    const rawState = str(args.state, 'state');
    if (rawState !== undefined && !UPDATE_STATES.includes(rawState as ShortState)) {
      throw new Error(`state must be one of ${UPDATE_STATES.join(', ')}`);
    }
    const state = rawState as ShortState | undefined;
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
    const short = toShortState(updated.status.state);
    const result: Record<string, unknown> = { taskId, state: short };
    if (state && NUDGE_SENDER_STATES.includes(state)) {
      Object.assign(result, await this.nudge(caller, meta.from, `${taskId} ${state}: ${summarize(message!)}`));
    } else {
      result.nudged = false;
    }
    return result;
  }

  private async taskReply(args: Args) {
    const caller = this.caller(str(args.projectId, 'projectId'));
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const message = str(args.message, 'message', { required: true })!;
    const { task, nudge } = await this.replyTo(caller, taskId, message);
    return { taskId, state: toShortState(task.status.state), ...nudge };
  }

  /** Adds `message` to a task as its sender or the orchestrator and nudges the assignee. The core of task_reply, also used by the A2A server. */
  async replyTo(caller: Caller, taskId: string, message: MessageContent): Promise<{ task: Task; nudge: NudgeResult }> {
    const task = this.loadTask(caller, taskId);
    const meta = itermMeta(task);
    if (caller.label !== meta.from && caller.label !== 'orchestrator') throw new Error(`Not allowed: only the sender (${meta.from}) or the orchestrator can reply to ${taskId}.`);
    if (caller.label === meta.to) throw new Error(`You are the assignee of ${taskId}; use task_update to answer.`);
    if (!isOpen(task.status.state)) throw new Error(`UnsupportedOperationError: ${taskId} is already ${toShortState(task.status.state)}; send a new task instead.`);
    if (meta.remote) return this.replyToRemote(caller, task, message);

    const updated = this.store.update(caller.project.id, taskId, {
      by: caller.label,
      message,
      ...(needsClient(task.status.state) ? { state: toTaskState('working') } : {}),
    });
    const text = typeof message === 'string' ? message : messageText({ messageId: '', role: 'ROLE_USER', parts: message }) || '(no text)';
    return { task: updated, nudge: await this.nudge(caller, meta.to, `${taskId} reply: ${summarize(text)} (task_get "${taskId}" for the full text)`) };
  }

  private async taskCancel(args: Args) {
    const caller = this.caller(str(args.projectId, 'projectId'));
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const reason = str(args.reason, 'reason');
    const { task, nudge } = await this.cancelAs(caller, taskId, reason);
    return { taskId, state: toShortState(task.status.state), ...nudge };
  }

  /** Cancels an open task as its sender or the orchestrator and tells the assignee to stop. The core of task_cancel, also used by the A2A server. */
  async cancelAs(caller: Caller, taskId: string, reason?: string): Promise<{ task: Task; nudge: NudgeResult }> {
    const task = this.loadTask(caller, taskId);
    const meta = itermMeta(task);
    if (caller.label !== meta.from && caller.label !== 'orchestrator') throw new Error(`Not allowed: only the sender (${meta.from}) or the orchestrator can cancel ${taskId}.`);
    if (!isOpen(task.status.state)) throw new Error(`TaskNotCancelableError: ${taskId} is already ${toShortState(task.status.state)}.`);
    if (meta.remote) return this.cancelOnRemote(caller, task, reason);

    const updated = this.store.update(caller.project.id, taskId, {
      by: caller.label,
      state: toTaskState('canceled'),
      ...(reason ? { message: reason } : {}),
    });
    return { task: updated, nudge: await this.nudge(caller, meta.to, `${taskId} canceled: ${reason ? summarize(reason) : 'no reason given'}. Stop work on it.`) };
  }

  private async taskWait(args: Args) {
    const caller = this.caller(str(args.projectId, 'projectId'));
    const { project, label } = caller;
    const isOrchestrator = label === 'orchestrator';

    const returnWhen = args.returnWhen === undefined ? 'any' : args.returnWhen;
    if (returnWhen !== 'any' && returnWhen !== 'all') throw new Error('returnWhen must be "any" or "all"');
    const seconds = args.timeoutSeconds === undefined || args.timeoutSeconds === null ? DEFAULT_WAIT_SECONDS : Number(args.timeoutSeconds);
    if (!Number.isFinite(seconds)) throw new Error('timeoutSeconds must be a number');
    const deadline = this.now() + Math.min(MAX_WAIT_SECONDS, Math.max(0, seconds)) * 1000;

    let explicit: Set<string> | undefined;
    if (args.taskIds !== undefined && args.taskIds !== null) {
      if (!Array.isArray(args.taskIds)) throw new Error('taskIds must be an array of task ids');
      if (args.taskIds.length) {
        explicit = new Set(args.taskIds.map(String));
        for (const id of explicit) {
          const task = this.loadTask(caller, id);
          if (!this.canSee(caller, task)) throw new Error(`Not allowed: ${id} is between ${itermMeta(task).from} and ${itermMeta(task).to}.`);
        }
      }
    }

    const watchesByDefault = (from: string, to: string) => isOrchestrator || from === label || to === label;
    /** Open tasks to watch right now: the explicit ones, or by default what the caller sent or was assigned (orchestrator: all). */
    const watchedTasks = (ordered = true): Task[] => explicit
      ? [...explicit].map(id => this.store.get(project.id, id)).filter((t): t is Task => Boolean(t))
      : this.store.list(project.id, ordered ? {} : { unordered: true }).filter(t => watchesByDefault(itermMeta(t).from, itermMeta(t).to));
    const relevant = (d: TaskEventData) => explicit ? explicit.has(d.taskId) : watchesByDefault(d.from, d.to);

    let allSet: Task[] | undefined;
    if (returnWhen === 'all') {
      allSet = watchedTasks().filter(t => explicit || isOpen(t.status.state));
      if (allSet.length === 0) return { changed: [], message: 'No open tasks to wait for.', cursor: encodeCursor({ ...this.positions(args.cursor), [project.id]: this.events.lastSeq(project.id) }) };
    }

    const given = args.cursor !== undefined && args.cursor !== null && args.cursor !== '' ? this.positions(args.cursor) : undefined;
    const positions: Positions = { ...(given ?? {}) };
    if (positions[project.id] === undefined) positions[project.id] = this.baseline(project.id, label);
    const { start, truncated } = this.events.resume([project.id], positions);
    let seen = start[project.id];
    const base = { ...positions };

    const snapshot = !given && explicit
      ? [...explicit].map(id => this.store.get(project.id, id)).filter((t): t is Task => Boolean(t) && settled(t!.status.state))
      : [];

    const changedIds: string[] = snapshot.map(t => t.id);
    let current: Task[] | undefined;
    for (;;) {
      const fresh = this.events.after(project.id, seen);
      const cursor = () => encodeCursor({ ...base, [project.id]: fresh.length ? fresh[fresh.length - 1].seq : seen });
      const extra = truncated ? { truncated: true } : {};

      for (const id of this.changedIds(fresh, relevant, label)) {
        const at = changedIds.indexOf(id);
        if (at >= 0) changedIds.splice(at, 1);
        changedIds.push(id);
      }
      const attention = this.attention(fresh, () => watchedTasks(false), label);

      let ready = false;
      if (returnWhen === 'all') {
        // Every task change appends a task.updated event, so the files are read again only when one arrived.
        if (!current || fresh.some(e => e.name === 'task.updated')) current = allSet!.map(t => this.store.get(project.id, t.id) ?? t);
        ready = current.every(t => settled(t.status.state));
        if (ready) return { changed: current.map(compactTask), ...(attention.length ? { attention } : {}), cursor: cursor(), ...extra };
      }
      if (returnWhen === 'any' ? changedIds.length > 0 || attention.length > 0 : attention.length > 0) {
        const tasks = changedIds.map(id => this.store.get(project.id, id)).filter((t): t is Task => Boolean(t));
        return { changed: tasks.map(compactTask), ...(attention.length ? { attention } : {}), ...this.pending(project.id, returnWhen, explicit, allSet, tasks), cursor: cursor(), ...extra };
      }
      if (this.now() >= deadline) {
        const tasks = changedIds.map(id => this.store.get(project.id, id)).filter((t): t is Task => Boolean(t));
        return { changed: tasks.map(compactTask), timedOut: true, ...this.pending(project.id, returnWhen, explicit, allSet, tasks), cursor: cursor(), ...extra };
      }
      if (fresh.length) seen = fresh[fresh.length - 1].seq;
      await this.sleep(Math.min(this.pollMs, Math.max(0, deadline - this.now())));
    }
  }

  /** Ids of watched tasks with a change by someone else in `events`, oldest change first. */
  private changedIds(events: LoggedEvent[], relevant: (d: TaskEventData) => boolean, label: string): string[] {
    const ids: string[] = [];
    for (const e of events) {
      if (e.name !== 'task.updated') continue;
      const d = e.data as unknown as TaskEventData;
      if (d.by === label || !relevant(d)) continue;
      const at = ids.indexOf(d.taskId);
      if (at >= 0) ids.splice(at, 1);
      ids.push(d.taskId);
    }
    return ids;
  }

  /** worker.attention events for assignees of watched open tasks. */
  private attention(events: LoggedEvent[], watchedTasks: () => Task[], label: string) {
    const raised = events.filter(e => e.name === 'worker.attention');
    if (raised.length === 0) return [];
    const open = watchedTasks().filter(t => isOpen(t.status.state) && itermMeta(t).to !== label);
    const out = new Map<string, { label: string; kind: unknown; reason?: unknown; tasks: string[] }>();
    for (const e of raised) {
      const who = String(e.data.label);
      const tasks = open.filter(t => itermMeta(t).to === who).map(t => t.id);
      if (tasks.length === 0) continue;
      out.set(`${who}/${e.data.kind}`, { label: who, kind: e.data.kind, ...(e.data.reason ? { reason: e.data.reason } : {}), tasks });
    }
    return [...out.values()];
  }

  /** Open watched tasks that did not change, so the caller knows what is still running. */
  private pending(projectId: string, returnWhen: string, explicit: Set<string> | undefined, allSet: Task[] | undefined, changed: Task[]) {
    if (!explicit && returnWhen !== 'all') return {};
    const done = new Set(changed.map(t => t.id));
    const ids = (allSet ? allSet.map(t => t.id) : [...explicit!])
      .filter(id => !done.has(id))
      .filter(id => {
        const t = this.store.get(projectId, id);
        return t && isOpen(t.status.state);
      });
    return ids.length ? { pending: ids } : {};
  }

  private positions(cursor: unknown): Positions {
    if (cursor === undefined || cursor === null || cursor === '') return {};
    const decoded = typeof cursor === 'string' ? decodeCursor(cursor) : undefined;
    if (!decoded) throw new Error('Invalid cursor: pass the cursor a previous task_wait returned.');
    return decoded;
  }

  /** Without a cursor, a wait starts after the caller's own latest change (or from now), so news that came in since is not missed. */
  private baseline(projectId: string, label: string): number {
    const all = this.events.entries(projectId);
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].name === 'task.updated' && all[i].data.by === label) return all[i].seq;
    }
    return all.length ? all[all.length - 1].seq : 0;
  }
}
