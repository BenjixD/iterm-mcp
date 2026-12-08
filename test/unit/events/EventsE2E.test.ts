/**
 * End to end over stdio against the built server and the built daemon: a
 * modern (2026-07-28) client discovers the events extension, subscribes with
 * events/stream, a fake worker pane shows a permission prompt, the daemon's monitor
 * logs it and the event arrives. Then the server is restarted, the worker
 * writes again while it is down, and a new subscription from the last cursor
 * gets the missed event and nothing twice.
 */
import { describe, expect, test, beforeAll, afterAll } from '@jest/globals';
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ProjectStore from '../../../src/projects/ProjectStore.js';
import EventLog from '../../../src/events/EventLog.js';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const V = '2026-07-28';
const meta = {
  'io.modelcontextprotocol/protocolVersion': V,
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } },
  'io.modelcontextprotocol/clientInfo': { name: 'e2e', version: '1' },
};

const screen = (body: string[]) => [
  ...body.map(l => `     ${l}`), '', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(80), '  …/repo  ctrl+p commands',
].join('\n');
const approval = (what: string) => screen([what, '△ Permission required', '  $ git push origin feature', '  Allow once   Always allow   Reject']);

let home: string;
let screens: string;
let daemon: ChildProcess | undefined;

/** A JSON-RPC message from the server; the shape is what each step checks. */
type Message = Record<string, any>;

function startServer() {
  const child = spawn(process.execPath, [join(repo, 'build', 'index.js')], {
    env: { ...process.env, ITERM_MCP_HOME: home, ITERM_MCP_EVENT_TAIL_MS: '50', ITERM_MCP_NO_INSTRUCTIONS: '1', ITERM_SESSION_ID: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages: Message[] = [];
  let buf = '';
  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { messages.push(JSON.parse(line)); } catch { /* not JSON */ }
    }
  });
  let nextId = 1;
  const send = (method: string, params: Record<string, unknown>, id = nextId++) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: meta } }) + '\n'); return id; };
  const waitFor = async (pred: (m: Message) => boolean, ms = 8_000): Promise<Message> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = messages.find(pred);
      if (hit) return hit;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`timed out; got ${JSON.stringify(messages).slice(0, 2000)}`);
  };
  const request = async (method: string, params: Record<string, unknown>) => { const id = send(method, params); return waitFor(m => m.id === id); };
  const stop = () => new Promise<void>(resolve => { child.on('exit', () => resolve()); child.kill('SIGKILL'); });
  return { messages, send, request, waitFor, stop };
}

/** The daemon runs the monitor: its panes are the files in `screens`. */
function startDaemon() {
  return spawn(process.execPath, [join(repo, 'build', 'a2a', 'daemon.js')], {
    env: { ...process.env, ITERM_MCP_HOME: home, ITERM_MCP_TEST_SCREENS: screens, ITERM_MCP_EVENT_POLL_MS: '100' },
    stdio: 'ignore',
  });
}

/** Newest modification time of the files under `dir`, 0 if there are none. */
const newest = (dir: string): number => readdirSync(dir, { withFileTypes: true }).reduce((latest, e) => {
  const path = join(dir, e.name);
  return Math.max(latest, e.isDirectory() ? newest(path) : statSync(path).mtimeMs);
}, 0);

/** The server and daemon run from build/; compile only when it is missing or older than src/. */
function ensureBuild() {
  try {
    const built = Math.min(statSync(join(repo, 'build', 'index.js')).mtimeMs, statSync(join(repo, 'build', 'a2a', 'daemon.js')).mtimeMs);
    if (built >= newest(join(repo, 'src'))) return;
  } catch { /* not built yet */ }
  execSync('npx tsc -p .', { cwd: repo, stdio: 'pipe' });
}

beforeAll(() => {
  ensureBuild();
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-e2e-'));
  screens = join(home, 'screens');
  mkdirSync(screens);
  const store = new ProjectStore(home);
  store.create({ name: 'Team' });
  store.addSession('team', { sessionId: 'W1', label: 'api', kind: 'agent' });
  writeFileSync(join(screens, 'W1'), screen(['Working on it.']));
  daemon = startDaemon();
}, 120_000);
afterAll(() => {
  daemon?.kill('SIGKILL');
  rmSync(home, { recursive: true, force: true });
});

describe('events end to end', () => {
  test('an approval prompt reaches a subscriber, and a restarted server replays from the cursor', async () => {
    let server = startServer();
    const discover = await server.request('server/discover', {});
    expect(discover.result.capabilities.extensions).toHaveProperty(['io.modelcontextprotocol/events']);
    const list = await server.request('events/list', {});
    expect(list.result.events.map((e: { name: string }) => e.name)).toEqual(['worker.attention', 'task.updated']);

    const sub = server.send('events/stream', { name: 'worker.attention', arguments: { projectId: 'team' }, cursor: null });
    await server.waitFor(m => m.method === 'notifications/events/active' && m.params._meta['io.modelcontextprotocol/subscriptionId'] === sub);

    writeFileSync(join(screens, 'W1'), approval('Pushing the first branch'));
    const first = await server.waitFor(m => m.method === 'notifications/events/event');
    expect(first.params).toMatchObject({ name: 'worker.attention', eventId: 'team:1', data: { label: 'api', kind: 'approval', confidence: 'confirmed' } });
    expect(typeof first.params.cursor).toBe('string');
    await server.stop();

    // While no server runs, the worker asks again and the daemon logs it.
    writeFileSync(join(screens, 'W1'), approval('Pushing the second branch'));
    const log = new EventLog(home);
    for (let i = 0; i < 100 && log.lastSeq('team') < 2; i++) await new Promise(r => setTimeout(r, 100));
    expect(log.lastSeq('team')).toBe(2);

    server = startServer();
    await server.request('server/discover', {});
    // The subscription from the cursor gets what was logged while the server was down.
    server.send('events/stream', { name: 'worker.attention', arguments: { projectId: 'team' }, cursor: first.params.cursor, maxAgeMs: 3_600_000 });
    const active = await server.waitFor(m => m.method === 'notifications/events/active');
    expect(active.params.truncated).toBe(false);
    const second = await server.waitFor(m => m.method === 'notifications/events/event');
    expect(second.params).toMatchObject({ eventId: 'team:2', data: { kind: 'approval', reason: expect.stringContaining('second branch') } });
    await new Promise(r => setTimeout(r, 200));
    expect(server.messages.filter(m => m.method === 'notifications/events/event')).toHaveLength(1);

    // Cancelling ends the stream.
    server.send('notifications/cancelled', { requestId: 2 });
    await server.stop();
  }, 60_000);
});
