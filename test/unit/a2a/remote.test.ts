import { describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/ProjectStore.js';
import TaskStore from '../../../src/TaskStore.js';
import EventLog from '../../../src/EventLog.js';
import { ITERM_META, messageText, type Message, type Task } from '../../../src/A2ATypes.js';
import { addRemoteAgent, createRemoteGateway, type AddRemoteAgentInput, type RemoteGatewayExtras } from '../../../src/a2a/remote.js';
import type { RemoteGateway, RemoteGatewayDeps } from '../../../src/a2a/contracts.js';
import { createKeychain, type Keychain } from '../../../src/a2a/keychain.js';
import { startFakeRemote, until, type FakeRemoteOptions } from './fakeRemoteAgent.js';

let home: string;
let projects: ProjectStore;
let store: TaskStore;
let events: EventLog;
// Set by the test (addHelper, make) and cleared after it.
let agent: Awaited<ReturnType<typeof startFakeRemote>>;
let gateway: RemoteGateway;
let keychain: Keychain;
let items: Map<string, string>;

const fakeKeychain = () => {
  items = new Map();
  return createKeychain(async (argv: string[], input?: string) => {
    // add goes through `security -i` (stdin: add-generic-password ... -a "<ref>" -w "<secret>")
    if (argv[0] === '-i') {
      const m = /^add-generic-password -U -s \S+ -a "((?:[^"\\]|\\.)*)" -w "((?:[^"\\]|\\.)*)"\n$/.exec(input!)!;
      items.set(m[1].replace(/\\(.)/g, '$1'), m[2].replace(/\\(.)/g, '$1'));
      return { code: 0, stdout: '', stderr: '' };
    }
    const account = argv[argv.indexOf('-a') + 1];
    if (argv[0] === 'find-generic-password') return items.has(account) ? { code: 0, stdout: `${items.get(account)}\n`, stderr: '' } : { code: 44, stdout: '', stderr: '' };
    return { code: items.delete(account) ? 0 : 44, stdout: '', stderr: '' };
  });
};

const FAST = { pollMinMs: 10, pollMaxMs: 40 };
const make = (extra: Partial<RemoteGatewayDeps & RemoteGatewayExtras> = {}) => createRemoteGateway({ home, projects, store, events, keychain, ...FAST, ...extra });
const task = (id = 'R-1') => store.get('team', id)!;
const history = (id = 'R-1') => task(id).history!;
/** The iterm-mcp metadata of a task or message. */
const itermMeta = (x: Task | Message | undefined) => x!.metadata![ITERM_META] as { from: string; [key: string]: unknown };
const state = (id?: string) => task(id).status.state;
const agentTexts = (id = 'R-1') => history(id).filter(m => itermMeta(m).from === 'helper').map(messageText);
const remoteEvents = () => events.entries('team').filter(e => e.name === 'task.updated' && e.data.by === 'helper');
const errorOf = async (promise: Promise<unknown>) => { try { await promise; } catch (e) { return e as Error; } throw new Error('expected an error'); };
const send = (message = 'Find the capital of France', extra: Record<string, unknown> = {}) => gateway.send({ projectId: 'team', from: 'orchestrator', to: 'helper', message, ...extra });

async function addHelper(options: FakeRemoteOptions = {}, input: Partial<AddRemoteAgentInput> = {}) {
  agent = await startFakeRemote(options);
  return addRemoteAgent({ projectId: 'team', label: 'helper', cardUrl: agent.cardUrl, role: 'Researcher', ...input }, { projects, keychain });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-remote-'));
  projects = new ProjectStore(home);
  store = new TaskStore(home);
  events = new EventLog(home);
  keychain = fakeKeychain();
  projects.create({ name: 'Team', orchestratorSessionId: 'ORCH', context: 'We build a thing.' });
});

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined as unknown as RemoteGateway;
  await agent?.close();
  agent = undefined as unknown as typeof agent;
  rmSync(home, { recursive: true, force: true });
});

describe('add_remote_agent', () => {
  test('fetches the card, stores the member and its card, and puts the credential in the Keychain', async () => {
    const result = await addHelper({ token: 'tok' }, { credential: 'tok' });
    expect(result).toMatchObject({ label: 'helper', sessionId: 'remote:helper', agent: 'Remote Researcher', skills: ['Research'], streaming: false, credentialStored: true });
    expect(JSON.stringify(result)).not.toContain('tok"');
    expect(result.warning).toBeUndefined();
    const member = projects.get('team')!.sessions[0];
    expect(member).toMatchObject({ kind: 'remote', label: 'helper', role: 'Researcher', remote: { cardUrl: agent.cardUrl, credentialRef: 'team/helper' } });
    expect(JSON.stringify(member)).not.toContain('tok"');
    expect(items.get('team/helper')).toBe('tok');
    const stored = JSON.parse(readFileSync(join(home, 'projects', 'team', 'agents', 'helper', 'agent-card.json'), 'utf8'));
    expect(stored.name).toBe('Remote Researcher');
  });

  test('warns when the card needs auth and no credential was given; re-adding keeps the credential', async () => {
    const first = await addHelper({ token: 'tok' });
    expect(first.warning).toMatch(/declares security requirements/);
    await addRemoteAgent({ projectId: 'team', label: 'helper', cardUrl: agent.cardUrl, credential: 'tok' }, { projects, keychain });
    const again = await addRemoteAgent({ projectId: 'team', label: 'helper', cardUrl: agent.cardUrl }, { projects, keychain });
    expect(again.credentialStored).toBe(true);
    expect(again.warning).toBeUndefined();
    expect(projects.get('team')!.sessions).toHaveLength(1);
  });

  test('rejects a card without a JSONRPC 1.x interface, a taken label and a reserved one', async () => {
    agent = await startFakeRemote({ interfaces: [{ url: 'http://x', protocolBinding: 'GRPC', protocolVersion: '1.0' }] });
    const e = await errorOf(addRemoteAgent({ projectId: 'team', label: 'helper', cardUrl: agent.cardUrl }, { projects, keychain }));
    expect(e.message).toMatch(/AgentCardError: .*no JSONRPC interface/);
    expect(projects.get('team')!.sessions).toHaveLength(0);
    projects.addSession('team', { sessionId: 'S1', label: 'api', kind: 'agent' });
    await agent.close();
    agent = await startFakeRemote();
    await expect(addRemoteAgent({ projectId: 'team', label: 'api', cardUrl: agent.cardUrl }, { projects, keychain })).rejects.toThrow(/already a member/);
    await expect(addRemoteAgent({ projectId: 'team', label: 'orchestrator', cardUrl: agent.cardUrl }, { projects, keychain })).rejects.toThrow(/reserved/);
    await expect(addRemoteAgent({ projectId: 'nope', label: 'x', cardUrl: agent.cardUrl }, { projects, keychain })).rejects.toThrow(/Unknown project/);
  });
});

describe.each([['polling', false], ['streaming', true]])('mirroring and following (%s)', (_name, streaming) => {
  beforeEach(async () => {
    await addHelper({ streaming });
    gateway = make();
  });

  test('send mirrors the task as R-1 and follows it to completion', async () => {
    const result = await send();
    expect(result).toEqual({ taskId: 'R-1', remoteTaskId: 'rt-1' });
    const t = task();
    expect(itermMeta(t)).toMatchObject({ from: 'orchestrator', to: 'helper', remote: { label: 'helper', taskId: 'rt-1', contextId: 'rc-1', cardUrl: agent.cardUrl } });
    expect(itermMeta(t).toSessionId).toBeUndefined();
    expect(t.contextId).toBe(projects.get('team')!.contextId);
    expect(messageText(t.history![0])).toBe('Find the capital of France');
    expect(t.status.state).toBe('TASK_STATE_WORKING');
    expect(gateway.following()).toBe(1);
    expect(agent.rpc('SendMessage')[0].body.params.configuration.returnImmediately).toBe(true);

    agent.update('rt-1', { message: 'Looking it up' });
    await until(() => agentTexts().includes('Looking it up'));
    agent.update('rt-1', { state: 'TASK_STATE_COMPLETED', message: 'Paris', artifacts: [{ artifactId: 'a1', name: 'answer', parts: [{ text: 'Paris' }] }] });
    await until(() => state('R-1') === 'TASK_STATE_COMPLETED');
    const done = task();
    expect(agentTexts()).toEqual(['Looking it up', 'Paris']);
    expect(done.history!.at(-1)!.role).toBe('ROLE_AGENT');
    expect(itermMeta(done.status.message).from).toBe('helper');
    expect(done.artifacts).toEqual([expect.objectContaining({ artifactId: 'a1', name: 'answer', parts: [{ text: 'Paris' }] })]);
    await until(() => gateway.following() === 0);
    expect(remoteEvents().map(e => (e.data.status as { state: string }).state)).toContain('TASK_STATE_COMPLETED');
    expect(projects.get('team')!.sessions[0].kind).toBe('remote');
  });

  test('a remote agent that answers with a message alone completes the task at once', async () => {
    agent.messageOnly = true;
    await send('Capital of France?');
    expect(state('R-1')).toBe('TASK_STATE_COMPLETED');
    expect(agentTexts()).toEqual(['Paris.']);
    expect(gateway.following()).toBe(0);
  });

  test('input-required, reply, then completed', async () => {
    await send();
    agent.update('rt-1', { state: 'TASK_STATE_INPUT_REQUIRED', message: 'Which country?' });
    await until(() => state('R-1') === 'TASK_STATE_INPUT_REQUIRED');
    expect(messageText(task().status.message)).toBe('Which country?');

    await gateway.reply({ projectId: 'team', from: 'orchestrator', taskId: 'R-1', message: 'France' });
    const reply = agent.rpc('SendMessage')[1].body.params.message;
    expect(reply).toMatchObject({ taskId: 'rt-1', contextId: 'rc-1', role: 'ROLE_USER', parts: [{ text: 'France' }] });
    expect(state('R-1')).toBe('TASK_STATE_WORKING');
    const last = history().at(-1)!;
    expect(last.role).toBe('ROLE_USER');
    expect(messageText(last)).toBe('France');

    agent.update('rt-1', { state: 'TASK_STATE_COMPLETED', message: 'Paris' });
    await until(() => state('R-1') === 'TASK_STATE_COMPLETED');
    expect(history().map(messageText)).toEqual(['Find the capital of France', 'Which country?', 'France', 'Paris']);
  });

  test('cancel goes out as CancelTask and cancels the mirror', async () => {
    await send();
    await gateway.cancel({ projectId: 'team', from: 'orchestrator', taskId: 'R-1', reason: 'not needed' });
    expect(agent.rpc('CancelTask')[0].body.params.id).toBe('rt-1');
    expect(agent.tasks.get('rt-1')!.status.state).toBe('TASK_STATE_CANCELED');
    expect(state('R-1')).toBe('TASK_STATE_CANCELED');
    expect(messageText(task().status.message)).toBe('not needed');
    await until(() => gateway.following() === 0);
  });

  test('a cancel the remote agent refuses is an error and a system note', async () => {
    await send();
    await gateway.stop();
    agent.update('rt-1', { state: 'TASK_STATE_COMPLETED', message: 'done already' });
    const e = await errorOf(gateway.cancel({ projectId: 'team', from: 'orchestrator', taskId: 'R-1' }));
    expect(e.message).toMatch(/TaskNotCancelableError/);
    expect(itermMeta(history().find(m => /cancel request to helper failed/.test(messageText(m)))).from).toBe('system');
    await until(() => state('R-1') === 'TASK_STATE_COMPLETED');
  });
});

describe('contexts (D6)', () => {
  beforeEach(async () => {
    await addHelper();
    gateway = make();
  });

  test('only the first message to the remote member in a context carries context.json parts', async () => {
    await send('first');
    await send('second');
    await send('third, other context', { contextId: 'other-context' });
    const sent = agent.rpc('SendMessage').map(r => r.body.params.message);
    expect(sent[0].parts[0]).toEqual({ text: 'first' });
    expect(sent[0].parts.length).toBeGreaterThan(1);
    expect(sent[0].parts.some((p: { text?: string }) => p.text === 'We build a thing.')).toBe(true);
    expect(sent[0].parts.some((p: { data?: { project?: { id?: string } } }) => p.data?.project?.id === 'team')).toBe(true);
    expect(sent[1].parts).toEqual([{ text: 'second' }]);
    expect(sent[2].parts.length).toBeGreaterThan(1);
    expect(sent[2].contextId).toBe('other-context');
    expect(store.list('team').map(t => t.id).sort()).toEqual(['R-1', 'R-2', 'R-3']);
    expect(messageText(task('R-1').history![0])).toBe('first');
  });

  test('ids: R-<n> counts apart from T-<n>', async () => {
    store.create('team', { from: 'orchestrator', to: 'x', message: 'local' });
    await send();
    expect(store.list('team').map(t => t.id).sort()).toEqual(['R-1', 'T-1']);
  });

  test('send errors: not a remote member, unknown label', async () => {
    projects.addSession('team', { sessionId: 'S1', label: 'api', kind: 'agent' });
    await expect(gateway.send({ projectId: 'team', from: 'orchestrator', to: 'api', message: 'x' })).rejects.toThrow(/not a remote agent/);
    await expect(gateway.send({ projectId: 'team', from: 'orchestrator', to: 'ghost', message: 'x' })).rejects.toThrow(/not a member/);
    expect(store.list('team')).toEqual([]);
  });
});

describe('credentials', () => {
  test('the bearer token from the Keychain goes with every call', async () => {
    await addHelper({ token: 'tok' }, { credential: 'tok' });
    gateway = make();
    await send();
    await until(() => agent.rpc('GetTask').length > 0);
    for (const r of agent.requests.filter(r => r.kind === 'rpc')) expect(r.headers.authorization).toBe('Bearer tok');
    expect(JSON.stringify(store.get('team', 'R-1'))).not.toContain('tok"');
  });

  test('a credential missing from the Keychain is a clear error', async () => {
    await addHelper({ token: 'tok' }, { credential: 'tok' });
    items.clear();
    gateway = make();
    await expect(send()).rejects.toThrow(/not in the Keychain/);
  });
});

describe('failures and stalled', () => {
  beforeEach(async () => {
    await addHelper();
    gateway = make();
    await send();
  });

  test('after 3 failures in a row: a system message, the stalled flag and a worker.attention event; a good poll clears it', async () => {
    agent.failing = true;
    await until(() => itermMeta(task()).stalled === true);
    const last = history().at(-1);
    expect(itermMeta(last).from).toBe('system');
    expect(messageText(last)).toMatch(/Lost contact with helper after 3 failed attempts/);
    const attention = events.entries('team').filter(e => e.name === 'worker.attention');
    expect(attention).toHaveLength(1);
    expect(attention[0].data).toMatchObject({ kind: 'stalled', label: 'helper', sessionId: 'remote:helper', reason: 'R-1' });
    expect(state('R-1')).toBe('TASK_STATE_WORKING');

    await new Promise(r => setTimeout(r, 150));
    expect(events.entries('team').filter(e => e.name === 'worker.attention')).toHaveLength(1);
    expect(gateway.following()).toBe(1);

    agent.failing = false;
    await until(() => !itermMeta(task()).stalled);
    agent.update('rt-1', { state: 'TASK_STATE_COMPLETED', message: 'back' });
    await until(() => state('R-1') === 'TASK_STATE_COMPLETED');
  });

  test('fewer than 3 failures in a row change nothing', async () => {
    agent.failNext = 2;
    await until(() => agent.failNext === 0);
    await until(() => agent.rpc('GetTask').length >= 3);
    expect(itermMeta(task()).stalled).toBeUndefined();
    expect(task().history).toHaveLength(1);
    expect(events.entries('team').filter(e => e.name === 'worker.attention')).toHaveLength(0);
  });

  test('a failed reply is an error to the caller and a note on the task', async () => {
    agent.failing = true;
    const e = await errorOf(gateway.reply({ projectId: 'team', from: 'orchestrator', taskId: 'R-1', message: 'hello?' }));
    expect(e.message).toMatch(/HttpError/);
    const note = history().at(-1);
    expect(itermMeta(note).from).toBe('system');
    expect(messageText(note)).toMatch(/The reply to helper failed/);
  });

  test('a task that vanished on the remote end keeps failing visibly', async () => {
    agent.tasks.delete('rt-1');
    await until(() => itermMeta(task()).stalled === true);
    expect(messageText(history().at(-1)!)).toMatch(/TaskNotFoundError/);
  });
});

describe('resume', () => {
  test('restarts the followers of open R-* tasks without mirroring old messages twice', async () => {
    await addHelper();
    gateway = make();
    await send();
    agent.update('rt-1', { message: 'step one' });
    await until(() => agentTexts().includes('step one'));
    await gateway.stop();
    expect(gateway.following()).toBe(0);

    agent.update('rt-1', { message: 'step two' });
    agent.update('rt-1', { state: 'TASK_STATE_COMPLETED', message: 'finished' });
    gateway = make();
    expect(gateway.following()).toBe(0);
    await gateway.resume();
    expect(gateway.following()).toBe(1);
    await until(() => state('R-1') === 'TASK_STATE_COMPLETED');
    expect(agentTexts()).toEqual(['step one', 'step two', 'finished']);
    await until(() => gateway.following() === 0);
  });

  test('finished tasks and tasks of other agents are not followed', async () => {
    await addHelper();
    gateway = make();
    await send();
    await gateway.cancel({ projectId: 'team', from: 'orchestrator', taskId: 'R-1' });
    store.create('team', { from: 'orchestrator', to: 'api', message: 'local' });
    await gateway.stop();
    gateway = make();
    await gateway.resume();
    expect(gateway.following()).toBe(0);
  });
});

describe('refreshCard', () => {
  test('re-fetches the card on demand and when it is older than a day', async () => {
    await addHelper();
    let clock = Date.now();
    gateway = make({ now: () => clock });
    agent.card = { ...agent.card, description: 'Now with more research' };
    await send();
    const file = join(home, 'projects', 'team', 'agents', 'helper', 'agent-card.json');
    expect(JSON.parse(readFileSync(file, 'utf8')).description).toBe('Looks things up');

    clock += 25 * 3600 * 1000;
    await gateway.stop();
    gateway = make({ now: () => clock });
    await send('again');
    expect(JSON.parse(readFileSync(file, 'utf8')).description).toBe('Now with more research');
    expect(projects.get('team')!.sessions[0].remote!.cardFetchedAt).toBe(new Date(clock).toISOString());

    agent.card = { ...agent.card, description: 'Forced' };
    await gateway.refreshCard('team', 'helper');
    expect(JSON.parse(readFileSync(file, 'utf8')).description).toBe('Forced');
    await expect(gateway.refreshCard('team', 'ghost')).rejects.toThrow(/not a member/);
  });
});

