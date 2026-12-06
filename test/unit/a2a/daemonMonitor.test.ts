import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/ProjectStore.js';
import TaskStore from '../../../src/TaskStore.js';
import EventLog from '../../../src/EventLog.js';
import WorkerMonitor, { stallNudgeText } from '../../../src/WorkerMonitor.js';
import { ITERM_META } from '../../../src/A2ATypes.js';
import { startDaemon } from '../../../src/a2a/daemon.js';

const box = (body: string[], opts: { busy?: boolean } = {}) => [
  ...body.map(l => `     ${l}`),
  '',
  '  ┃',
  '  ┃  Build · Claude Sonnet 5.5 Anthropic',
  '  ╹' + '▀'.repeat(80),
  opts.busy ? '   ⬝■■■⬝ esc interrupt   ctrl+p commands' : '  …/repo  ctrl+p commands',
].join('\n');
const approvalScreen = [
  '     Running the build',
  '  △ Permission required',
  '    $ git push origin feature',
  '    Allow once   Always allow   Reject',
  '  ┃',
  '  ┃  Build · Claude Sonnet 5.5 Anthropic',
  '  ╹' + '▀'.repeat(80),
  '  …/repo  ctrl+p commands',
].join('\n');

const noGateway = () => ({
  send: async () => { throw new Error('fake'); }, reply: async () => {}, cancel: async () => {}, refreshCard: async () => {},
  resume: async () => {}, following: () => 0, stop: async () => {},
});

let home: string;
let projects: ProjectStore;
let store: TaskStore;
let log: EventLog;
let daemons: Array<Awaited<ReturnType<typeof startDaemon>>>;
let savedEnv: { s: string | undefined };

const start = async (options: Partial<Parameters<typeof startDaemon>[0]> = {}) => {
  const d = await startDaemon({ home, port: 0, createGateway: noGateway, liveMembers: async () => false, idleMs: 60_000, ...options });
  daemons.push(d);
  return d;
};
const until = async (f: () => unknown, ms = 3_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise(r => setTimeout(r, 10)); return f(); };
const attention = () => log.entries('team').filter(e => e.name === 'worker.attention').map(e => e.data);

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-dmon-'));
  daemons = [];
  savedEnv = { s: process.env.ITERM_MCP_TEST_SCREENS };
  projects = new ProjectStore(home);
  store = new TaskStore(home);
  log = new EventLog(home);
  projects.create({ name: 'Team', orchestratorSessionId: 'ORCH' });
  projects.addSession('team', { sessionId: 'W1', label: 'api', kind: 'agent' });
});
afterEach(async () => {
  await Promise.all(daemons.map(d => d.stop()));
  if (savedEnv.s === undefined) delete process.env.ITERM_MCP_TEST_SCREENS; else process.env.ITERM_MCP_TEST_SCREENS = savedEnv.s;
  rmSync(home, { recursive: true, force: true });
});

describe('the monitor in the daemon', () => {
  test('reads the panes and writes worker.attention (the default monitor, with panes as files)', async () => {
    const screens = join(home, 'screens');
    mkdirSync(screens);
    writeFileSync(join(screens, 'W1'), approvalScreen);
    process.env.ITERM_MCP_TEST_SCREENS = screens;
    await start({ monitorPollMs: 20 });
    expect(await until(() => attention().length > 0)).toBe(true);
    expect(attention()).toEqual([expect.objectContaining({ projectId: 'team', label: 'api', sessionId: 'W1', kind: 'approval', confidence: 'confirmed' })]);
    await new Promise(r => setTimeout(r, 150));
    expect(attention()).toHaveLength(1);
  });

  test('nudges an idle agent with an unchanged task, then flags it stalled and reports it', async () => {
    const task = store.create('team', { from: 'orchestrator', to: 'api', toSessionId: 'W1', message: 'build it' });
    const typed: Array<{ sessionId: string; text: string }> = [];
    const monitor = new WorkerMonitor({
      store: projects, log, tasks: store,
      livePanes: async () => new Set(['W1']),
      readScreens: async ids => new Map(ids.map(id => [id, { contents: box(['Hi, on it.']) }])),
      send: async (sessionId, text) => { typed.push({ sessionId, text }); return true; },
    }, { taskIdleMs: 30, stallMs: 60 });
    await start({ monitor, monitorPollMs: 10 });
    const flagged = () => (store.get('team', task.id)!.metadata![ITERM_META] as { stalled?: boolean }).stalled === true;
    expect(await until(flagged)).toBe(true);
    expect(typed).toEqual([{ sessionId: 'W1', text: stallNudgeText(task.id) }]);
    expect(attention()).toEqual([expect.objectContaining({ kind: 'stalled', label: 'api', reason: task.id })]);
    expect(log.entries('team').filter(e => e.name === 'task.updated').at(-1)!.data).toMatchObject({ taskId: task.id, by: 'system', stalled: true });
  });

  test('rounds never overlap, and a failing round does not stop the next ones', async () => {
    let running = 0;
    let peak = 0;
    let polls = 0;
    const monitor = {
      poll: async () => {
        polls++;
        peak = Math.max(peak, ++running);
        await new Promise(r => setTimeout(r, 40));
        running--;
        if (polls === 2) throw new Error('iTerm busy');
        return 0;
      },
    };
    await start({ monitor, monitorPollMs: 5 });
    expect(await until(() => polls >= 4, 5_000)).toBe(true);
    expect(peak).toBe(1);
  });

  test('stops polling when the daemon stops', async () => {
    let polls = 0;
    const d = await start({ monitor: { poll: async () => { polls++; return 0; } }, monitorPollMs: 5 });
    expect(await until(() => polls >= 2)).toBe(true);
    await d.stop();
    const after = polls;
    await new Promise(r => setTimeout(r, 60));
    expect(polls).toBe(after);
  });
});
