import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildContextMessage } from '../projects/agentCard.js';
import EventLog from '../events/EventLog.js';
import type { WorkerEventData } from '../events/types.js';
import { findMemberByLabel } from '../projects/members.js';
import ProjectStore from '../projects/ProjectStore.js';
import type { Member } from '../projects/types.js';
import TaskStore from '../tasks/TaskStore.js';
import { isInterruptedState, isTerminalState, messageText } from '../protocol/types.js';
import { TEAM_EXTENSION_URI, itermMeta, type ItermTaskMeta } from '../protocol/itermMeta.js';
import type { Message, Part, SendMessageRequest, Task } from '../protocol/types.js';
import { A2AClient, A2AClientError, fetchAgentCard } from './A2AClient.js';
import type { SendMessageResult } from './A2AClient.js';
import type { RemoteCancelInput, RemoteGateway, RemoteGatewayDeps, RemoteReplyInput, RemoteSendInput, RemoteSendResult } from '../protocol/contracts.js';
import { TaskFollower } from './TaskFollower.js';
import { TaskMirror, mapState, usableParts } from './TaskMirror.js';
import { refreshCard } from './remoteCards.js';
import { createKeychain, credentialRefFor } from './keychain.js';
import type { Keychain } from './keychain.js';
import { ORCHESTRATOR_LABEL } from '../shared/ids.js';

/**
 * Remote A2A agents as assignees: the
 * RemoteGateway the daemon hosts. A task sent to a remote member is posted
 * with SendMessage (returnImmediately), mirrored into the TaskStore as R-<n>,
 * and followed until it is terminal. Every change goes through
 * TaskStore.update by the remote's label.
 */

/** Failures in a row after which a followed task is flagged stalled. */
const FAILURE_LIMIT = 3;
const CLIENT_TTL_MS = 10 * 60 * 1000;

export interface RemoteGatewayExtras {
  projects?: ProjectStore;
  store?: TaskStore;
  events?: EventLog;
  keychain?: Keychain;
  /** Polling delays, for tests. */
  pollMinMs?: number;
  pollMaxMs?: number;
  failureLimit?: number;
}

interface Entry {
  mirror: TaskMirror;
  follower?: TaskFollower;
  failures: number;
  stalled: boolean;
}

const isOpen = (task: Task) => !isTerminalState(task.status.state);

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AddRemoteAgentInput {
  projectId: string;
  label: string;
  cardUrl: string;
  role?: string;
  /** Bearer token or API key for the agent. Goes to the Keychain; never returned or logged. */
  credential?: string;
}

interface AddRemoteAgentDeps {
  projects?: ProjectStore;
  keychain?: Keychain;
  fetch?: typeof fetch;
}

/**
 * add_remote_agent: fetches and checks the agent's card, puts the credential
 * in the Keychain and stores the member with the card as its agent-card.json.
 * The result never holds the credential.
 */
export async function addRemoteAgent(input: AddRemoteAgentInput, deps: AddRemoteAgentDeps = {}) {
  const projects = deps.projects ?? new ProjectStore();
  const keychain = deps.keychain ?? createKeychain();
  const label = input.label?.trim();
  if (!label) throw new Error('label is required');
  if (label === ORCHESTRATOR_LABEL) throw new Error('"orchestrator" is reserved; pick another label.');
  const project = projects.requireProject(input.projectId);
  const clash = findMemberByLabel(project, label);
  if (clash && clash.kind !== 'remote') throw new Error(`${label} is already a member of project ${project.id} (${clash.kind}); pick another label.`);

  const card = await fetchAgentCard(input.cardUrl, { fetch: deps.fetch });
  const existing = findMemberByLabel(project, label)?.remote?.credentialRef;
  let credentialRef = existing;
  if (input.credential) {
    credentialRef = credentialRefFor(project.id, label);
    await keychain.store(credentialRef, input.credential);
  }
  const member = projects.addRemoteMember(project.id, {
    label,
    cardUrl: input.cardUrl,
    card,
    ...(input.role ? { role: input.role } : {}),
    ...(credentialRef ? { credentialRef } : {}),
  });
  const needsAuth = (card.securityRequirements?.length ?? 0) > 0 && !credentialRef;
  return {
    projectId: project.id,
    label,
    sessionId: member.sessionId,
    cardUrl: input.cardUrl,
    agent: card.name,
    description: card.description,
    skills: (card.skills ?? []).map(s => s.name),
    streaming: card.capabilities?.streaming === true,
    credentialStored: Boolean(credentialRef),
    ...(needsAuth ? { warning: `${card.name} declares security requirements but no credential was given; calls may be refused. Run add_remote_agent again with credential.` } : {}),
  };
}

export function createRemoteGateway(deps: RemoteGatewayDeps & RemoteGatewayExtras): RemoteGateway {
  const projects = deps.projects ?? new ProjectStore(deps.home);
  const store = deps.store ?? new TaskStore(deps.home);
  const events = deps.events ?? new EventLog(deps.home);
  const keychain = deps.keychain ?? createKeychain();
  const now = deps.now ?? Date.now;
  const failureLimit = deps.failureLimit ?? FAILURE_LIMIT;
  const entries = new Map<string, Entry>();
  const clients = new Map<string, { client: A2AClient; at: number }>();

  const key = (projectId: string, localId: string) => `${projectId}/${localId}`;

  function remoteMember(projectId: string, label: string): Member & { remote: { cardUrl: string } } {
    const member = findMemberByLabel(projects.requireProject(projectId), label);
    if (!member) throw new Error(`${label} is not a member of project ${projectId}.`);
    if (member.kind !== 'remote' || !member.remote?.cardUrl) throw new Error(`${label} is not a remote agent with a card URL; add it with add_remote_agent.`);
    return member as Member & { remote: { cardUrl: string } };
  }

  async function clientFor(projectId: string, label: string): Promise<A2AClient> {
    const id = `${projectId}/${label}`;
    const cached = clients.get(id);
    if (cached && now() - cached.at < CLIENT_TTL_MS) return cached.client;
    const member = remoteMember(projectId, label);
    const card = await refreshCard(projects, projectId, label, { fetch: deps.fetch, now });
    const ref = member.remote.credentialRef;
    const credential = ref ? await keychain.read(ref) : undefined;
    if (ref && credential === undefined) throw new Error(`The credential for ${label} (${ref}) is not in the Keychain; run add_remote_agent again with the credential.`);
    const client = new A2AClient({ card: card!, cardUrl: member.remote.cardUrl, credential, fetch: deps.fetch });
    clients.set(id, { client, at: now() });
    return client;
  }

  function remoteOf(projectId: string, taskId: string): { task: Task; meta: ItermTaskMeta; remote: NonNullable<ItermTaskMeta['remote']> } {
    const task = store.get(projectId, taskId);
    if (!task) throw new Error(`TaskNotFoundError: no task ${taskId} in project ${projectId}.`);
    const meta = itermMeta(task);
    if (!meta.remote) throw new Error(`${taskId} is not a task on a remote agent.`);
    return { task, meta, remote: meta.remote };
  }

  function entryFor(projectId: string, task: Task, label: string): Entry {
    const k = key(projectId, task.id);
    let entry = entries.get(k);
    if (!entry) {
      entry = { mirror: new TaskMirror(store, projectId, task.id, label), failures: 0, stalled: false };
      entries.set(k, entry);
    }
    return entry;
  }

  /** A failure while talking to the remote agent: after failureLimit in a row, tell the sender and flag the task stalled. */
  function failed(projectId: string, task: Task, label: string, entry: Entry, error: Error): void {
    if (error instanceof A2AClientError && error.name === 'AuthenticationError') clients.delete(`${projectId}/${label}`);
    entry.failures++;
    if (entry.failures < failureLimit || entry.stalled) return;
    entry.stalled = true;
    const current = store.get(projectId, task.id);
    if (!current || !isOpen(current)) return;
    try {
      store.update(projectId, task.id, { by: 'system', message: `Lost contact with ${label} after ${entry.failures} failed attempts: ${describe(error)}` });
      store.update(projectId, task.id, { by: 'system', stalled: true });
      const attention: WorkerEventData = { projectId, label, sessionId: `remote:${label}`, kind: 'stalled', state: 'remote', reason: task.id, confidence: 'confirmed' };
      events.append(projectId, 'worker.attention', { ...attention });
    } catch {
      // The task changed under us; the next failure tries again.
    }
  }

  function recovered(projectId: string, taskId: string, entry: Entry): void {
    entry.failures = 0;
    if (!entry.stalled) return;
    entry.stalled = false;
    const task = store.get(projectId, taskId);
    if (task && itermMeta(task).stalled && isOpen(task)) {
      try {
        store.update(projectId, taskId, { by: 'system', stalled: false });
      } catch {
        // already cleared by a change
      }
    }
  }

  function follow(projectId: string, task: Task, remote: NonNullable<ItermTaskMeta['remote']>): void {
    const entry = entryFor(projectId, task, remote.label);
    if (entry.follower?.active) return;
    entry.follower = new TaskFollower({
      mirror: entry.mirror,
      remoteTaskId: remote.taskId,
      client: () => clientFor(projectId, remote.label),
      onFailure: error => failed(projectId, task, remote.label, entry, error),
      onSuccess: () => recovered(projectId, task.id, entry),
      minDelayMs: deps.pollMinMs,
      maxDelayMs: deps.pollMaxMs,
    });
  }

  /** A failed reply or cancel: a note on the task, counted with the follower's failures. */
  function noteFailure(projectId: string, task: Task, label: string, what: string, error: Error): void {
    try {
      store.update(projectId, task.id, { by: 'system', message: `${what} to ${label} failed: ${describe(error)}` });
    } catch {
      // the task is finished; the caller gets the error
    }
    failed(projectId, task, label, entryFor(projectId, task, label), error);
  }

  function contextParts(projectId: string): Part[] {
    try {
      const message = JSON.parse(readFileSync(join(deps.home, 'projects', projectId, 'context.json'), 'utf8')) as Message;
      if (Array.isArray(message.parts) && message.parts.length) return message.parts;
    } catch {
      // not written yet: build it
    }
    return buildContextMessage(projects.requireProject(projectId)).parts;
  }

  /** Makes sure a result of SendMessage / CancelTask reaches the store. */
  function absorb(entry: Entry, result: SendMessageResult | { task: Task }): void {
    if ('task' in result) entry.mirror.applyTask(result.task);
    else entry.mirror.applyMessage(result.message);
  }

  /** The SendMessage request for a new task: the brief, plus the project context the first time this agent hears of the conversation. */
  function briefRequest(input: RemoteSendInput, contextId: string): SendMessageRequest {
    const earlier = store.list(input.projectId, { to: input.to, contextId, unordered: true }).some(task => itermMeta(task).remote);
    return {
      message: {
        messageId: randomUUID(),
        contextId,
        role: 'ROLE_USER',
        parts: [{ text: input.message }, ...(earlier ? [] : contextParts(input.projectId))],
        metadata: { [TEAM_EXTENSION_URI]: { from: input.from, projectId: input.projectId } },
      },
      configuration: { returnImmediately: true },
    };
  }

  /** Starts mirroring what the remote agent answered to the first message: a task to follow, or a plain Message that ends the work in one turn. */
  function mirrorFirstAnswer(input: RemoteSendInput, local: Task, result: SendMessageResult): void {
    if ('task' in result) {
      entryFor(input.projectId, local, input.to).mirror.applyTask(result.task);
      if (!isTerminalState(mapState(result.task.status.state))) follow(input.projectId, local, itermMeta(local).remote!);
      return;
    }
    const answer = result.message;
    const parts = usableParts(answer.parts);
    store.update(input.projectId, local.id, { by: input.to, state: 'TASK_STATE_COMPLETED', message: parts.length ? parts : [{ text: messageText(answer) || '(no content)' }] });
  }

  const gateway: RemoteGateway = {
    async send(input: RemoteSendInput): Promise<RemoteSendResult> {
      const project = projects.requireProject(input.projectId);
      const member = remoteMember(input.projectId, input.to);
      const contextId = input.contextId ?? project.contextId ?? randomUUID();
      const client = await clientFor(input.projectId, input.to);
      const result = await client.sendMessage(briefRequest(input, contextId));

      const remoteTask = 'task' in result ? result.task : undefined;
      const remoteMessage = 'message' in result ? result.message : undefined;
      const remoteTaskId = remoteTask?.id ?? remoteMessage?.taskId ?? remoteMessage!.messageId;
      const remoteContextId = remoteTask?.contextId ?? remoteMessage?.contextId;
      const local = store.create(input.projectId, {
        from: input.from,
        to: input.to,
        message: input.message,
        contextId,
        idPrefix: 'R',
        remote: {
          label: input.to,
          taskId: remoteTaskId,
          ...(remoteContextId ? { contextId: remoteContextId } : {}),
          cardUrl: member.remote.cardUrl,
        },
      });
      mirrorFirstAnswer(input, local, result);
      return { taskId: local.id, remoteTaskId };
    },

    async reply(input: RemoteReplyInput): Promise<void> {
      const { task, remote } = remoteOf(input.projectId, input.taskId);
      if (!isOpen(task)) throw new Error(`UnsupportedOperationError: ${task.id} is already finished.`);
      const entry = entryFor(input.projectId, task, remote.label);
      let result: SendMessageResult;
      try {
        const client = await clientFor(input.projectId, remote.label);
        result = await client.sendMessage({
          message: {
            messageId: randomUUID(),
            taskId: remote.taskId,
            ...(remote.contextId ? { contextId: remote.contextId } : {}),
            role: 'ROLE_USER',
            parts: [{ text: input.message }],
            metadata: { [TEAM_EXTENSION_URI]: { from: input.from, projectId: input.projectId } },
          },
          configuration: { returnImmediately: true },
        });
      } catch (error) {
        noteFailure(input.projectId, task, remote.label, 'The reply', error as Error);
        throw error;
      }
      entry.failures = 0;
      store.update(input.projectId, task.id, {
        by: input.from,
        message: input.message,
        ...(isInterruptedState(task.status.state) ? { state: 'TASK_STATE_WORKING' as const } : {}),
      });
      absorb(entry, result);
      const current = store.get(input.projectId, task.id)!;
      if (isOpen(current)) {
        follow(input.projectId, current, remote);
        entry.follower?.wake();
      }
    },

    async cancel(input: RemoteCancelInput): Promise<void> {
      const { task, remote } = remoteOf(input.projectId, input.taskId);
      if (!isOpen(task)) throw new Error(`TaskNotCancelableError: ${task.id} is already finished.`);
      const entry = entryFor(input.projectId, task, remote.label);
      let canceled: Task;
      try {
        const client = await clientFor(input.projectId, remote.label);
        canceled = await client.cancelTask(remote.taskId);
      } catch (error) {
        noteFailure(input.projectId, task, remote.label, 'The cancel request', error as Error);
        if ((error as Error).name === 'TaskNotCancelableError') {
          // It finished on its side already: look now, so the mirror says so.
          follow(input.projectId, task, remote);
          entry.follower?.wake();
        }
        throw error;
      }
      entry.failures = 0;
      if (mapState(canceled.status.state) === 'TASK_STATE_CANCELED') {
        store.update(input.projectId, task.id, { by: input.from, state: 'TASK_STATE_CANCELED', ...(input.reason ? { message: input.reason } : {}) });
        entry.follower?.stop();
      } else {
        if (input.reason) store.update(input.projectId, task.id, { by: input.from, message: input.reason });
        entry.mirror.applyTask(canceled);
        const current = store.get(input.projectId, task.id)!;
        if (isOpen(current)) {
          follow(input.projectId, current, remote);
          entry.follower?.wake();
        }
      }
    },

    async resume(): Promise<void> {
      for (const project of projects.list()) {
        if (!project.sessions.some(member => member.kind === 'remote')) continue;
        for (const task of store.list(project.id, { unordered: true })) {
          const remote = itermMeta(task)?.remote;
          if (remote && isOpen(task)) follow(project.id, task, remote);
        }
      }
    },

    following(): number {
      let n = 0;
      for (const entry of entries.values()) if (entry.follower?.active) n++;
      return n;
    },

    async stop(): Promise<void> {
      const followers = [...entries.values()].map(e => e.follower).filter((f): f is TaskFollower => Boolean(f));
      for (const f of followers) f.stop();
      await Promise.all(followers.map(f => f.done));
    },
  };
  return gateway;
}
