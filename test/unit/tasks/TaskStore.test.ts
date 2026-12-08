import { describe, expect, test, beforeAll, beforeEach, afterEach, afterAll } from '@jest/globals';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import TaskStore, { summarize } from '../../../src/tasks/TaskStore.js';
import EventLog from '../../../src/events/EventLog.js';
import { withProjectLock } from '../../../src/shared/lock.js';
import { TERMINAL_STATES, messageText, type Message, type Task } from '../../../src/protocol/types.js';
import { TEAM_EXTENSION_URI } from '../../../src/protocol/itermMeta.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const P = 'proj';

let home: string;
let store: TaskStore;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'task-store-'));
  store = new TaskStore(home);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** The iterm-mcp metadata of a task or message. */
const meta = (x: Task | Message | undefined) => x!.metadata![TEAM_EXTENSION_URI] as Record<string, unknown>;

const brief = (text = 'Add retry to the billing client') => ({ from: 'orchestrator', to: 'p1', toSessionId: 'S1', message: text });
const events = () => new EventLog(home).entries(P);
const logLines = () => readFileSync(store.logPath(P), 'utf8').trimEnd().split('\n');
const lockDir = () => join(home, 'projects', P, 'tasks.lock');

/** Every key at every depth, to check that no `kind` discriminator sneaks in. */
const keysDeep = (v: unknown, out: string[] = []): string[] => {
  if (Array.isArray(v)) v.forEach(x => keysDeep(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (out.push(k), keysDeep(x, out));
  return out;
};

describe('summarize', () => {
  test('first line, cut with an ellipsis', () => {
    expect(summarize('hello\nworld')).toBe('hello');
    expect(summarize('\n  padded  \nnext')).toBe('padded');
    expect(summarize('')).toBe('');
    expect(summarize('x'.repeat(120))).toBe('x'.repeat(120));
    const cut = summarize('y'.repeat(300));
    expect(cut).toHaveLength(120);
    expect(cut.endsWith('…')).toBe(true);
    expect(summarize('abcdefghij', 5)).toBe('abcd…');
  });
});

describe('create', () => {
  test('makes a valid A2A v1.0 Task', () => {
    const t = store.create(P, brief());
    expect(t.id).toBe('T-1');
    expect(t.contextId).toMatch(UUID);
    expect(t.status.state).toBe('TASK_STATE_SUBMITTED');
    expect(t.status.timestamp).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(t.history).toHaveLength(1);
    const m = t.history![0];
    expect(m.messageId).toMatch(UUID);
    expect(m.role).toBe('ROLE_USER');
    expect(m.taskId).toBe('T-1');
    expect(m.contextId).toBe(t.contextId);
    expect(m.parts).toEqual([{ text: 'Add retry to the billing client' }]);
    expect(meta(m)).toEqual({ from: 'orchestrator' });
    expect(meta(t)).toEqual({
      projectId: P, from: 'orchestrator', to: 'p1', toSessionId: 'S1', createdAt: t.status.timestamp,
    });
    expect(keysDeep(t)).not.toContain('kind');
    expect(store.get(P, 'T-1')).toEqual(t);
  });

  test('ids count up, contextId can be given, referenceTaskIds and parts are kept', () => {
    store.create(P, brief());
    const t = store.create(P, {
      from: 'p1', to: 'p2', contextId: 'ctx-1', referenceTaskIds: ['T-1'],
      message: [{ text: 'see' }, { url: 'https://example.com/x', filename: 'x', mediaType: 'text/html' }],
    });
    expect(t.id).toBe('T-2');
    expect(t.contextId).toBe('ctx-1');
    expect(t.history![0].referenceTaskIds).toEqual(['T-1']);
    expect(t.history![0].parts).toHaveLength(2);
    expect(meta(t).toSessionId).toBeUndefined();
    expect('toSessionId' in meta(t)).toBe(false);
  });

  test('ids are per project and skip ids of other shapes', () => {
    store.create('a', brief());
    store.create('a', brief());
    expect(store.create('b', brief()).id).toBe('T-1');
    writeFileSync(join(home, 'projects', 'a', 'tasks', 'remote-xyz.json'), JSON.stringify({ id: 'remote-xyz', status: { state: 'TASK_STATE_WORKING' } }));
    expect(store.create('a', brief()).id).toBe('T-3');
  });

  test('each part has exactly one content field', () => {
    expect(() => store.create(P, { ...brief(), message: [{ text: 'a', url: 'u' }] })).toThrow(/exactly one/);
    expect(() => store.create(P, { ...brief(), message: [{ filename: 'x' }] })).toThrow(/exactly one/);
    expect(() => store.create(P, { ...brief(), message: [] })).toThrow(/at least one part/);
    expect(store.list(P)).toEqual([]);
    const t = store.create(P, { ...brief(), message: [{ data: { a: 1 } }, { raw: 'aGk=' }, { text: '' }] });
    for (const part of t.history![0].parts) {
      expect(['text', 'raw', 'url', 'data'].filter(f => f in part)).toHaveLength(1);
    }
  });

  test('rejects ids that would leave the project folder', () => {
    expect(() => store.create('../x', brief())).toThrow(/Invalid project id/);
    expect(store.get(P, '../../projects.json')).toBeUndefined();
    expect(() => store.update(P, '../x', { by: 'p1', state: 'TASK_STATE_WORKING' })).toThrow(/TaskNotFoundError/);
  });
});

describe('get and update', () => {
  test('get of an unknown task is undefined, update throws TaskNotFoundError', () => {
    expect(store.get(P, 'T-9')).toBeUndefined();
    store.create(P, brief());
    expect(() => store.update(P, 'T-9', { by: 'p1', state: 'TASK_STATE_WORKING' })).toThrow(/TaskNotFoundError.*T-9/);
  });

  test('a state change by the assignee sets the timestamp and status.message', async () => {
    const t0 = store.create(P, brief());
    await new Promise(r => setTimeout(r, 5));
    const t = store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_INPUT_REQUIRED', message: 'Backoff cap: 30s or 60s?' });
    expect(t.status.state).toBe('TASK_STATE_INPUT_REQUIRED');
    expect(Date.parse(t.status.timestamp!)).toBeGreaterThan(Date.parse(t0.status.timestamp!));
    expect(t.history).toHaveLength(2);
    const m = t.history![1];
    expect(m.role).toBe('ROLE_AGENT');
    expect(m.taskId).toBe('T-1');
    expect(m.contextId).toBe(t.contextId);
    expect(m.messageId).toMatch(UUID);
    expect(meta(m)).toEqual({ from: 'p1' });
    expect(t.status.message).toEqual(m);
    expect(store.get(P, 'T-1')).toEqual(t);
  });

  test('a message without a state keeps the status; the sender writes ROLE_USER', () => {
    const t0 = store.create(P, brief());
    store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_INPUT_REQUIRED', message: 'q?' });
    const before = store.get(P, 'T-1')!;
    const t = store.update(P, 'T-1', { by: 'orchestrator', message: [{ text: '60s' }, { data: { cap: 60 } }] });
    expect(t.status).toEqual(before.status);
    expect(t.history![2].role).toBe('ROLE_USER');
    expect(meta(t.history![2])).toEqual({ from: 'orchestrator' });
    expect(t.history![2].parts).toHaveLength(2);
    expect(t.contextId).toBe(t0.contextId);
  });

  test('artifacts get UUID ids, parts are checked, ids stay unique', () => {
    store.create(P, brief());
    const t = store.update(P, 'T-1', {
      by: 'p1', state: 'TASK_STATE_COMPLETED', message: 'done',
      artifacts: [
        { name: 'branch', parts: [{ text: 'feat/retry' }] },
        { artifactId: 'custom', name: 'tests', description: '14 pass', parts: [{ data: { pass: 14 } }] },
      ],
    });
    expect(t.artifacts).toHaveLength(2);
    expect(t.artifacts![0].artifactId).toMatch(UUID);
    expect(t.artifacts![1].artifactId).toBe('custom');
    expect(keysDeep(t)).not.toContain('kind');
    expect(TERMINAL_STATES).toContain(t.status.state);

    store.create(P, brief());
    expect(() => store.update(P, 'T-2', { by: 'p1', artifacts: [{ parts: [] }] })).toThrow(/at least one part/);
    store.update(P, 'T-2', { by: 'p1', artifacts: [{ artifactId: 'a', parts: [{ text: 'x' }] }] });
    expect(() => store.update(P, 'T-2', { by: 'p1', artifacts: [{ artifactId: 'a', parts: [{ text: 'y' }] }] })).toThrow(/already exists/);
    expect(store.get(P, 'T-2')!.artifacts).toHaveLength(1);
  });

  test.each(TERMINAL_STATES)('terminal %s rejects changes with UnsupportedOperationError', state => {
    store.create(P, brief());
    store.update(P, 'T-1', { by: 'p1', state, message: 'end' });
    const before = JSON.stringify(store.get(P, 'T-1'));
    const eventsBefore = events().length;
    expect(() => store.update(P, 'T-1', { by: 'orchestrator', message: 'one more thing' })).toThrow(/UnsupportedOperationError/);
    expect(() => store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_WORKING' })).toThrow(/UnsupportedOperationError/);
    expect(() => store.update(P, 'T-1', { by: 'p1', artifacts: [{ parts: [{ text: 'x' }] }] })).toThrow(/UnsupportedOperationError/);
    expect(JSON.stringify(store.get(P, 'T-1'))).toBe(before);
    expect(events()).toHaveLength(eventsBefore);
    expect(existsSync(lockDir())).toBe(false);
  });

  test('stalled flags may still be set on a terminal task', () => {
    store.create(P, brief());
    store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_COMPLETED', message: 'done' });
    const t = store.update(P, 'T-1', { by: 'system', stalled: true });
    expect(meta(t).stalled).toBe(true);
    expect(t.status.state).toBe('TASK_STATE_COMPLETED');
  });

  test('stalled flags are cleared by any other update', () => {
    store.create(P, brief());
    store.update(P, 'T-1', { by: 'system', stallNudged: true });
    expect(meta(store.get(P, 'T-1'))).toMatchObject({ stallNudged: true });
    store.update(P, 'T-1', { by: 'system', stalled: true });
    // The monitor's flag-only updates keep each other.
    expect(meta(store.get(P, 'T-1'))).toMatchObject({ stalled: true, stallNudged: true });
    expect(store.get(P, 'T-1')!.status.state).toBe('TASK_STATE_SUBMITTED');
    expect(store.get(P, 'T-1')!.history).toHaveLength(1);

    store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_WORKING' });
    const flags = meta(store.get(P, 'T-1'));
    expect('stalled' in flags).toBe(false);
    expect('stallNudged' in flags).toBe(false);

    store.update(P, 'T-1', { by: 'system', stalled: true, stallNudged: true });
    store.update(P, 'T-1', { by: 'p1', message: 'still on it' });
    expect(meta(store.get(P, 'T-1')).stalled).toBeUndefined();
    store.update(P, 'T-1', { by: 'system', stalled: true });
    store.update(P, 'T-1', { by: 'system', stalled: false });
    expect(meta(store.get(P, 'T-1')).stalled).toBeUndefined();
  });
});

describe('extensions', () => {
  test('every message lists the team extension: the brief, updates, status messages', () => {
    store.create(P, brief());
    store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_INPUT_REQUIRED', message: 'which?' });
    store.update(P, 'T-1', { by: 'orchestrator', state: 'TASK_STATE_WORKING', message: 'this one' });
    store.update(P, 'T-1', { by: 'system', message: 'note' });
    const t = store.get(P, 'T-1')!;
    expect(t.history).toHaveLength(4);
    for (const m of t.history!) expect(m.extensions).toEqual([TEAM_EXTENSION_URI]);
    expect(t.status.message!.extensions).toEqual([TEAM_EXTENSION_URI]);
  });
});

describe('list', () => {
  test('newest update first, and filters', async () => {
    const tick = () => new Promise(r => setTimeout(r, 8));
    store.create(P, { from: 'orchestrator', to: 'p1', message: 'one', contextId: 'c1' });
    await tick();
    store.create(P, { from: 'orchestrator', to: 'p2', message: 'two', contextId: 'c2' });
    await tick();
    store.create(P, { from: 'p1', to: 'orchestrator', message: 'three', contextId: 'c1' });
    expect(store.list(P).map(t => t.id)).toEqual(['T-3', 'T-2', 'T-1']);

    await tick();
    store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_WORKING' });
    expect(store.list(P).map(t => t.id)).toEqual(['T-1', 'T-3', 'T-2']);
    await tick();
    store.update(P, 'T-2', { by: 'orchestrator', message: 'ping' });
    expect(store.list(P).map(t => t.id)).toEqual(['T-2', 'T-1', 'T-3']);

    expect(store.list(P, { from: 'orchestrator' }).map(t => t.id)).toEqual(['T-2', 'T-1']);
    expect(store.list(P, { to: 'orchestrator' }).map(t => t.id)).toEqual(['T-3']);
    expect(store.list(P, { states: ['TASK_STATE_WORKING'] }).map(t => t.id)).toEqual(['T-1']);
    expect(store.list(P, { states: ['TASK_STATE_WORKING', 'TASK_STATE_SUBMITTED'] })).toHaveLength(3);
    expect(store.list(P, { contextId: 'c1' }).map(t => t.id)).toEqual(['T-1', 'T-3']);
    expect(store.list(P, { from: 'orchestrator', states: ['TASK_STATE_SUBMITTED'] }).map(t => t.id)).toEqual(['T-2']);
    expect(store.list('nothing')).toEqual([]);

    const working = store.get(P, 'T-1')!.status.timestamp!;
    expect(store.list(P, { statusTimestampAfter: working }).map(t => t.id)).toEqual(['T-1']);
    expect(store.list(P, { statusTimestampAfter: '2000-01-01T00:00:00Z' })).toHaveLength(3);
    expect(store.list(P, { statusTimestampAfter: '2999-01-01T00:00:00Z' })).toEqual([]);
  });

  test('unordered returns the same tasks as the ordered list, in any order', async () => {
    store.create(P, brief());
    store.create(P, { from: 'orchestrator', to: 'p2', message: 'two' });
    store.create(P, { from: 'p1', to: 'orchestrator', message: 'three' });
    const sorted = (list: Task[]) => list.map(t => t.id).sort();
    expect(sorted(store.list(P, { unordered: true }))).toEqual(['T-1', 'T-2', 'T-3']);
    expect(sorted(store.list(P, { unordered: true, to: 'p2' }))).toEqual(['T-2']);
    expect(sorted(store.list(P, { unordered: true, states: ['TASK_STATE_WORKING'] }))).toEqual([]);
  });

  test('ignores stray files in tasks/', () => {
    store.create(P, brief());
    writeFileSync(join(home, 'projects', P, 'tasks', 'T-2.json.123.abc.tmp'), '{');
    writeFileSync(join(home, 'projects', P, 'tasks', 'broken.json'), '{');
    expect(store.list(P).map(t => t.id)).toEqual(['T-1']);
  });
});

describe('files, log and events', () => {
  test('layout under the project folder', () => {
    store.create(P, brief());
    const dir = join(home, 'projects', P);
    expect(readdirSync(join(dir, 'tasks'))).toEqual(['T-1.json']);
    expect(JSON.parse(readFileSync(join(dir, 'tasks', 'T-1.json'), 'utf8')).id).toBe('T-1');
    expect(store.logPath(P)).toBe(join(dir, 'a2a-log.md'));
    expect(existsSync(join(dir, 'events.jsonl'))).toBe(true);
    expect(existsSync(lockDir())).toBe(false);
  });

  test('every create and update appends a task.updated event', () => {
    const t = store.create(P, brief('Add retry\nsecond line'));
    store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_WORKING' });
    store.update(P, 'T-1', {
      by: 'p1', state: 'TASK_STATE_COMPLETED', message: 'branch feat/retry, 14 tests pass',
      artifacts: [{ name: 'branch', parts: [{ text: 'feat/retry' }] }, { parts: [{ text: 'x' }] }],
    });
    const e = events();
    expect(e.map(x => x.seq)).toEqual([1, 2, 3]);
    expect(e.every(x => x.name === 'task.updated' && x.projectId === P)).toBe(true);
    expect(e[0].data).toEqual({
      projectId: P, taskId: 'T-1', contextId: t.contextId,
      status: { state: 'TASK_STATE_SUBMITTED', timestamp: t.status.timestamp },
      from: 'orchestrator', to: 'p1', by: 'orchestrator', summary: 'Add retry',
    });
    expect(e[1].data).toMatchObject({ by: 'p1', status: { state: 'TASK_STATE_WORKING' } });
    expect(e[1].data.summary).toBeUndefined();
    const done = store.get(P, 'T-1')!;
    expect(e[2].data).toMatchObject({
      by: 'p1', summary: 'branch feat/retry, 14 tests pass',
      status: { state: 'TASK_STATE_COMPLETED', timestamp: done.status.timestamp },
      artifacts: [{ artifactId: done.artifacts![0].artifactId, name: 'branch' }, { artifactId: done.artifacts![1].artifactId }],
    });
    expect((e[2].data.artifacts as Array<{ name?: string }>)[1].name).toBeUndefined();
  });

  test('stalled flags produce events with the flag', () => {
    store.create(P, brief());
    store.update(P, 'T-1', { by: 'system', stalled: true });
    store.update(P, 'T-1', { by: 'p1', message: 'back' });
    const e = events();
    expect(e[1].data.stalled).toBe(true);
    expect(e[2].data.stalled).toBeUndefined();
  });

  test('one log line per change, in the design format', () => {
    store.create(P, brief('Add retry to the billing client'));
    store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_WORKING' });
    store.update(P, 'T-1', { by: 'p1', state: 'TASK_STATE_INPUT_REQUIRED', message: 'Backoff cap: 30s or 60s?' });
    store.update(P, 'T-1', { by: 'orchestrator', state: 'TASK_STATE_WORKING', message: '60s' });
    store.update(P, 'T-1', { by: 'system', stalled: true });
    store.update(P, 'T-1', {
      by: 'p1', state: 'TASK_STATE_COMPLETED', message: 'branch feat/retry, 14 tests pass',
      artifacts: [{ name: 'branch', parts: [{ text: 'b' }] }, { name: 'test-summary', parts: [{ text: 't' }] }],
    });
    const lines = logLines();
    expect(lines).toHaveLength(6);
    const time = '\\d\\d:\\d\\d:\\d\\d';
    expect(lines[0]).toMatch(new RegExp(`^${time}  orchestrator → p1  T-1 submitted       Add retry to the billing client$`));
    expect(lines[1]).toMatch(new RegExp(`^${time}  p1                 T-1 working$`));
    expect(lines[2]).toMatch(new RegExp(`^${time}  p1 → orchestrator  T-1 input-required  Backoff cap: 30s or 60s\\?$`));
    expect(lines[3]).toMatch(new RegExp(`^${time}  orchestrator → p1  T-1 reply           60s$`));
    expect(lines[4]).toMatch(new RegExp(`^${time}  system             T-1 stalled$`));
    expect(lines[5]).toMatch(new RegExp(`^${time}  p1                 T-1 completed       branch feat/retry, 14 tests pass \\[branch, test-summary\\]$`));
  });

  test('a plain reply and a cancel by the sender point at the assignee', () => {
    store.create(P, brief());
    store.update(P, 'T-1', { by: 'orchestrator', message: 'also handle 429' });
    store.update(P, 'T-1', { by: 'orchestrator', state: 'TASK_STATE_CANCELED', message: 'not needed' });
    const lines = logLines();
    expect(lines[1]).toMatch(/orchestrator → p1  T-1 reply {11}also handle 429$/);
    expect(lines[2]).toMatch(/orchestrator → p1  T-1 canceled {8}not needed$/);
  });
});

describe('project lock', () => {
  test('is released after an operation, also when it throws', () => {
    expect(withProjectLock(join(home, 'projects', P), () => existsSync(lockDir()))).toBe(true);
    expect(existsSync(lockDir())).toBe(false);
    expect(() => withProjectLock(join(home, 'projects', P), () => { throw new Error('boom'); })).toThrow('boom');
    expect(existsSync(lockDir())).toBe(false);
  });

  test('is reentrant within a process', () => {
    const dir = join(home, 'projects', P);
    const inner = withProjectLock(dir, () => withProjectLock(dir, () => new EventLog(home).append(P, 'x', {}).seq));
    expect(inner).toBe(1);
    expect(existsSync(lockDir())).toBe(false);
  });

  test('a stale lock (older than ~10 s) is recovered', () => {
    store.create(P, brief());
    mkdirSync(lockDir());
    writeFileSync(join(lockDir(), 'owner'), 'dead-process');
    const old = new Date(Date.now() - 30_000);
    utimesSync(lockDir(), old, old);
    const t = store.create(P, brief());
    expect(t.id).toBe('T-2');
    expect(existsSync(lockDir())).toBe(false);
    expect(readdirSync(join(home, 'projects', P)).filter(n => n.includes('stale'))).toEqual([]);
  });

  test('a fresh lock held by someone else makes the call wait, then throw', () => {
    const dir = join(home, 'projects', P);
    mkdirSync(lockDir(), { recursive: true });
    const started = Date.now();
    expect(() => withProjectLock(dir, () => 1, { timeoutMs: 150 })).toThrow(/Timed out waiting for the project lock/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(existsSync(lockDir())).toBe(true);
  });

  test('a holder whose lock was taken over does not remove the new owner\'s lock', () => {
    const dir = join(home, 'projects', P);
    withProjectLock(dir, () => {
      rmSync(lockDir(), { recursive: true });
      mkdirSync(lockDir());
      writeFileSync(join(lockDir(), 'owner'), 'someone-else');
    });
    expect(existsSync(lockDir())).toBe(true);
  });

  test('EventLog.append waits for the lock too', () => {
    mkdirSync(lockDir(), { recursive: true });
    expect(() => withProjectLock(join(home, 'projects', P), () => 1, { timeoutMs: 50 })).toThrow(/Timed out/);
    const old = new Date(Date.now() - 30_000);
    utimesSync(lockDir(), old, old);
    expect(new EventLog(home).append(P, 'x', {}).seq).toBe(1);
    expect(existsSync(lockDir())).toBe(false);
  });
});

describe('concurrent processes', () => {
  let build: string;

  beforeAll(() => {
    // The children run plain node, so compile the sources they load (through the folder index files, most of src).
    build = mkdtempSync(join(tmpdir(), 'task-store-build-'));
    for (const file of readdirSync(join(process.cwd(), 'src'), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts'))) {
      const src = readFileSync(join(process.cwd(), 'src', file), 'utf8');
      const out = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
      mkdirSync(dirname(join(build, file)), { recursive: true });
      writeFileSync(join(build, file.replace(/\.ts$/, '.js')), out.outputText);
    }
    symlinkSync(join(process.cwd(), 'node_modules'), join(build, 'node_modules'));
    writeFileSync(join(build, 'package.json'), '{"type":"module"}');
    writeFileSync(join(build, 'child.js'), `
      import TaskStore from './tasks/TaskStore.js';
      import EventLog from './events/EventLog.js';
      const [home, project, n, who] = process.argv.slice(2);
      const store = new TaskStore(home);
      const ids = [];
      for (let i = 0; i < Number(n); i++) {
        const t = store.create(project, { from: 'orchestrator', to: who, message: who + ' task ' + i });
        store.update(project, t.id, { by: who, state: 'TASK_STATE_WORKING', message: 'on it' });
        new EventLog(home).append(project, 'worker.attention', { who });
        ids.push(t.id);
      }
      console.log(JSON.stringify(ids));
    `);
  });
  afterAll(() => rmSync(build, { recursive: true, force: true }));

  const run = (who: string, n: number): Promise<string[]> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(build, 'child.js'), home, P, String(n), who], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => (out += d));
    child.stderr.on('data', d => (err += d));
    child.on('exit', code => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child ${who} exited ${code}: ${err}`))));
  });

  test('creates from several processes get distinct ids and event seqs', async () => {
    const workers = ['p1', 'p2', 'p3', 'p4'];
    const per = 8;
    const results = await Promise.all(workers.map(w => run(w, per)));
    const ids = results.flat();
    expect(ids).toHaveLength(workers.length * per);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.slice().sort((a, b) => Number(a.slice(2)) - Number(b.slice(2)))).toEqual(
      Array.from({ length: ids.length }, (_, i) => `T-${i + 1}`),
    );

    const e = events();
    // Per task: created, updated by the assignee, plus one worker.attention event.
    expect(e).toHaveLength(ids.length * 3);
    expect(e.map(x => x.seq)).toEqual(Array.from({ length: e.length }, (_, i) => i + 1));
    expect(new Set(e.map(x => x.eventId)).size).toBe(e.length);
    expect(e.filter(x => x.name === 'task.updated')).toHaveLength(ids.length * 2);

    expect(store.list(P)).toHaveLength(ids.length);
    for (const t of store.list(P)) {
      expect(t.status.state).toBe('TASK_STATE_WORKING');
      expect(t.history).toHaveLength(2);
    }
    expect(logLines()).toHaveLength(ids.length * 2);
    expect(existsSync(lockDir())).toBe(false);
  }, 60_000);

  test('a child recovers a stale lock left by a crashed process', async () => {
    mkdirSync(lockDir(), { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockDir(), old, old);
    expect(await run('p1', 2)).toEqual(['T-1', 'T-2']);
    expect(existsSync(lockDir())).toBe(false);
  }, 30_000);
});

describe('messageText on stored tasks', () => {
  test('round-trips the brief', () => {
    const t = store.create(P, brief('hello\nworld'));
    expect(messageText(store.get(P, t.id)!.history![0])).toBe('hello\nworld');
  });
});
