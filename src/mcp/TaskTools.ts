// The task_* MCP tools: thin clients of the A2A daemon, acting as the member whose pane makes the call.
import { randomUUID } from 'node:crypto';
import { findMemberBySessionId, type Member, membersOf, type Project, ProjectStore } from '../projects/index.js';
import { callerAgentSessionId, callerSessionId, processAncestors, type ProcessEntry } from '../terminal/index.js';
import { A2A_ERROR_CODES, A2A_PROTOCOL_VERSION, DaemonInfo, type ExecutorMethod, memberExecutorUrl, memberHttpUrl, Task, TaskStateName, toTaskStateName } from '../protocol/index.js';
import { Args, str, textOrFile } from '../shared/index.js';
import { ensureDaemon, errorNameFor } from '../a2a/index.js';
import { type Caller, listView, type NudgeResult, updateView } from '../tasks/index.js';
import { ensureMemberToken } from '../auth/index.js';

/**
 * The caller is the member whose pane makes the call, never a label from the
 * arguments; its member token tells the daemon who is calling. Sending,
 * replying and cancelling are A2A calls to the assignee's URL; the rest use the
 * executor API. The daemon holds every rule and writes every task.
 */

export const TASK_TOOL_NAMES = ['task_send', 'task_get', 'task_list', 'task_update', 'task_reply', 'task_cancel', 'task_wait'] as const;
export type TaskToolName = (typeof TASK_TOOL_NAMES)[number];

/** Messages task_get returns unless historyLength says otherwise: the whole history is re-read on every turn of the caller. */
export const TASK_GET_HISTORY = 2;

export function isTaskTool(name: string): name is TaskToolName {
  return (TASK_TOOL_NAMES as readonly string[]).includes(name);
}

/** For the tool schemas (toolSchemas.ts); the daemon enforces them. */
export { MAX_WAIT_SECONDS, UPDATE_STATES } from '../protocol/index.js';

interface TaskToolsDeps {
  projects?: ProjectStore;
  /** The caller's pane. Default: callerSessionId(). */
  self?: () => string | undefined;
  /** The caller's opencode session id. Default: callerAgentSessionId(). */
  agentSession?: () => string | undefined;
  /** This process's ancestors, nearest first. Default: processAncestors. */
  ancestors?: () => ProcessEntry[];
  /** Finds the daemon, starting it if needed. Default: ensureDaemon. */
  ensure?: () => Promise<DaemonInfo>;
  fetch?: typeof fetch;
}

type Json = Record<string, any>;

/** The conversation id Claude Code was launched with (`--session-id` at launch, `--resume` on relaunch). */
const CLAUDE_SESSION_FLAG = /--(?:session-id|resume)[ =]'?([0-9a-f-]{36})/;

/** Without the arguments that are not the daemon's: projectId, and unset values. */
function params(args: Args, rename: Record<string, string> = {}): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'projectId' || value === undefined || value === null) continue;
    out[rename[key] ?? key] = value;
  }
  return out;
}

/** The assignee labels in `to`: a label, a list of labels, or either one JSON-encoded in a string ("\"p1\"" or "[\"p1\",\"p2\"]"). */
function assigneeLabels(raw: unknown): string[] {
  let value = raw;
  if (typeof value === 'string' && /^\s*(["[])/.test(value)) {
    try {
      value = JSON.parse(value);
    } catch {
      // not JSON: a label that happens to start with a bracket or quote
    }
  }
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  return list.map(v => String(v).trim()).filter(Boolean);
}

/** The error the daemon answered with, as the text the tool throws: the old rule text, with the A2A error name in front for the named errors. */
function rpcFailure(error: { code?: number; message?: string }): Error {
  const message = error.message || `JSON-RPC error ${error.code}`;
  const name = typeof error.code === 'number' ? errorNameFor(error.code) : undefined;
  return new Error(name && name in A2A_ERROR_CODES ? `${name}: ${message}` : message);
}

interface SessionIds {
  agent?: string;
  claude?: string;
}

/**
 * The member of `project` a session id names. The pane is only a way to find
 * a member; the registry has the session ids already, and the pane lookup can
 * fail (opencode's title and focus guesses, an ITERM_SESSION_ID that did not
 * reach this server) where these cannot.
 */
function memberBySession(project: Project, { agent, claude }: SessionIds): Member | undefined {
  return membersOf(project).find(m => (agent && m.agentSessionId === agent) || (claude && m.claudeSessionId === claude));
}

export default class TaskTools {
  readonly projects: ProjectStore;
  private self: () => string | undefined;
  private agentSession: () => string | undefined;
  private ancestors: () => ProcessEntry[];
  private ensure: () => Promise<DaemonInfo>;
  private fetchFn: typeof fetch;

  constructor(deps: TaskToolsDeps = {}) {
    this.projects = deps.projects ?? new ProjectStore();
    this.self = deps.self ?? (() => callerSessionId());
    this.agentSession = deps.agentSession ?? (() => callerAgentSessionId());
    this.ancestors = deps.ancestors ?? processAncestors;
    this.ensure = deps.ensure ?? (() => ensureDaemon({ home: this.projects.home }));
    this.fetchFn = deps.fetch ?? fetch;
  }

  /** Runs a tool by name. The result is plain data for JSON. */
  async call(name: TaskToolName, args: Args = {}): Promise<unknown> {
    switch (name) {
      case 'task_send': return this.taskSend(args);
      case 'task_get': return this.executor(args, 'agent/getTask', { historyLength: TASK_GET_HISTORY, ...params(args, { taskId: 'id' }) }, ['taskId']);
      case 'task_list': return listView(await this.executor(args, 'agent/listTasks', { historyLength: 1, ...params(args) }));
      case 'task_update': return updateView(await this.executor(args, 'agent/updateTask', params(args, { taskId: 'id' }), ['taskId']));
      case 'task_reply': return this.taskReply(args);
      case 'task_cancel': return this.taskCancel(args);
      case 'task_wait': return this.executor(args, 'agent/wait', params(args));
    }
  }

  /**
   * Who is calling, from the pane the call comes from. With no projectId, the
   * project the caller belongs to (an error if none or several). A pane that
   * is a project's orchestrator and also one of its sessions counts once, as
   * the orchestrator. Without a pane, the caller's own session id says who it
   * is (see memberBySession).
   */
  caller(projectId?: string): Caller {
    const pane = this.self();
    const ids = pane ? {} : this.sessionIds();
    if (!pane && !ids.agent && !ids.claude) throw new Error("Can't tell which pane this call comes from, so the task tools can't tell who you are. Use them from a pane that is registered in a project.");
    const memberships: Caller[] = [];
    for (const project of this.projects.list()) {
      if (projectId !== undefined && project.id !== projectId) continue;
      const member = pane ? findMemberBySessionId(project, pane) : memberBySession(project, ids);
      if (member) memberships.push({ project, label: member.label });
    }
    const where = pane ? `Your pane (${pane})` : 'Your session';
    if (projectId !== undefined) {
      this.projects.requireProject(projectId);
      if (memberships.length === 0) throw new Error(`${where} is not a member of project ${projectId}.`);
    } else if (memberships.length === 0) {
      throw new Error(`${where} is not a member of any project, so you can't use the task tools.`);
    } else if (memberships.length > 1) {
      throw new Error(`You are a member of several projects (${memberships.map(m => m.project.id).join(', ')}); pass projectId.`);
    }
    return memberships[0];
  }

  /** The session id that names the caller without its pane: opencode's, sent with every call, or Claude's, from the process above this server. */
  private sessionIds(): SessionIds {
    const agent = this.agentSession();
    if (agent) return { agent };
    try {
      const claude = this.ancestors().map(p => CLAUDE_SESSION_FLAG.exec(p.args)?.[1]).find(Boolean);
      return claude ? { claude } : {};
    } catch {
      return {};
    }
  }

  /** The caller and what it needs to reach the daemon: its member token, and the daemon's port (the daemon is started if it is down). */
  private async session(args: Args): Promise<{ caller: Caller; token: string; port: number }> {
    const caller = this.caller(str(args.projectId, 'projectId'));
    const token = ensureMemberToken(caller.project.id, caller.label, this.projects.home);
    const { port } = await this.ensure();
    return { caller, token, port };
  }

  /** One JSON-RPC 2.0 call. Returns the result, or throws the daemon's error text. */
  private async rpc(url: string, token: string, method: string, body: Json): Promise<Json> {
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'A2A-Version': A2A_PROTOCOL_VERSION, Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params: body }),
      });
    } catch (error) {
      const cause = (error as { cause?: { code?: string; message?: string } }).cause;
      throw new Error(`Could not reach the A2A daemon: ${cause?.code ?? cause?.message ?? (error as Error).message}`);
    }
    const text = await res.text();
    let payload: Json | undefined;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      // answered below
    }
    if (payload?.error && typeof payload.error === 'object') throw rpcFailure(payload.error);
    if (res.status === 401 || res.status === 403) throw new Error(`The A2A daemon refused your member token (HTTP ${res.status}).`);
    if (!res.ok) throw new Error(`The A2A daemon answered HTTP ${res.status}${typeof payload?.error === 'string' ? `: ${payload.error}` : ''}.`);
    if (!payload || payload.result === undefined || payload.result === null) throw new Error(`The A2A daemon returned no result for ${method}.`);
    return payload.result;
  }

  /** An executor API call (agent/*) as the caller. */
  private async executor(args: Args, method: ExecutorMethod, body: Json, required: string[] = []): Promise<Json> {
    for (const name of required) str(args[name], name, { required: true });
    const { caller, token, port } = await this.session(args);
    return this.rpc(memberExecutorUrl(port, caller.project.id, caller.label), token, method, body);
  }

  /** SendMessage to a member's A2A endpoint as the caller: a new task, or with taskId a message on an existing one. */
  private send(port: number, projectId: string, token: string, to: string, text: string, extra: { taskId?: string; contextId?: string } = {}): Promise<Json> {
    return this.rpc(memberHttpUrl(port, projectId, to), token, 'SendMessage', {
      message: {
        messageId: randomUUID(),
        role: 'ROLE_USER',
        parts: [{ text }],
        ...(extra.taskId ? { taskId: extra.taskId } : {}),
        ...(extra.contextId ? { contextId: extra.contextId } : {}),
      },
      configuration: { returnImmediately: true },
    });
  }

  /** The member a task is assigned to, which is whose endpoint a reply or cancel goes to. */
  private async assignee(port: number, caller: Caller, token: string, taskId: string): Promise<string> {
    const task = await this.rpc(memberExecutorUrl(port, caller.project.id, caller.label), token, 'agent/getTask', { id: taskId, historyLength: 0 });
    if (typeof task.to !== 'string' || !task.to) throw new Error(`TaskNotFoundError: no task ${taskId} in project ${caller.project.id}.`);
    return task.to;
  }

  private async taskSend(args: Args) {
    const entries: Array<{ to: string; message: string }> = [];
    const seen = new Set<string>();
    const add = (to: string[], message: string) => {
      for (const label of to) {
        const key = JSON.stringify([label, message]);
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({ to: label, message });
      }
    };
    if (args.messages !== undefined && args.messages !== null) {
      if (!Array.isArray(args.messages)) throw new Error('messages must be an array of { to, message }');
      args.messages.forEach((raw, i) => {
        const entry = raw as Args | null;
        if (!entry || typeof entry !== 'object') throw new Error(`messages[${i}] must be an object with to and message`);
        const to = assigneeLabels(entry.to);
        if (to.length === 0) throw new Error(`messages[${i}].to is required: a member label, or a list of them`);
        add(to, textOrFile(entry, 'message', { prefix: `messages[${i}].`, required: true })!);
      });
    }
    const single = assigneeLabels(args.to);
    if (single.length > 0) add(single, textOrFile(args, 'message', { required: true })!);
    if (entries.length === 0) throw new Error('to is required: a member label, or a list of them (or pass messages: [{ to, message }])');

    const contextId = str(args.contextId, 'contextId');
    const { caller, token, port } = await this.session(args);
    return Promise.all(entries.map(async ({ to, message }) => {
      try {
        const result = await this.send(port, caller.project.id, token, to, message, { contextId });
        const task = result.task as Task | undefined;
        if (!task?.id) throw new Error(`The A2A daemon did not return a task for ${to}.`);
        return { taskId: task.id, to, ...nudgeOf(result) };
      } catch (error) {
        return { to, nudged: false, error: (error as Error).message };
      }
    }));
  }

  private async taskReply(args: Args) {
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const message = str(args.message, 'message', { required: true })!;
    const { caller, token, port } = await this.session(args);
    const to = await this.assignee(port, caller, token, taskId);
    const result = await this.send(port, caller.project.id, token, to, message, { taskId });
    return { taskId, state: stateOf(result.task, taskId), ...nudgeOf(result) };
  }

  private async taskCancel(args: Args) {
    const taskId = str(args.taskId, 'taskId', { required: true })!;
    const reason = str(args.reason, 'reason');
    const { caller, token, port } = await this.session(args);
    const to = await this.assignee(port, caller, token, taskId);
    const result = await this.rpc(memberHttpUrl(port, caller.project.id, to), token, 'CancelTask', { id: taskId, ...(reason ? { metadata: { reason } } : {}) });
    return { taskId, state: stateOf(result.task ?? result, taskId), ...nudgeOf(result) };
  }
}

/** The nudge outcome the daemon reports next to a task. */
function nudgeOf(result: Json): NudgeResult {
  const nudge = (result.nudge ?? {}) as Json;
  return {
    nudged: nudge.nudged === true,
    ...(nudge.queued === true ? { queued: true as const } : {}),
    ...(typeof nudge.error === 'string' ? { error: nudge.error } : {}),
    ...(typeof nudge.warning === 'string' ? { warning: nudge.warning } : {}),
    ...(typeof nudge.reason === 'string' ? { reason: nudge.reason } : {}),
    ...(nudge.exited === true ? { exited: true as const } : {}),
    ...(nudge.delivered === 'events' ? { delivered: 'events' as const, ...(typeof nudge.note === 'string' ? { note: nudge.note } : {}) } : {}),
  };
}

function stateOf(task: Json | undefined, taskId: string): TaskStateName {
  const state = task?.status?.state;
  if (typeof state !== 'string') throw new Error(`The A2A daemon did not return the state of ${taskId}.`);
  return toTaskStateName(state as Task['status']['state']);
}
