import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/ProjectStore.js';
import { EventEmitter } from 'node:events';
import type { RemoteGateway } from '../../../src/a2a/contracts.js';
import { AlreadyRunningError, guardAgainstCrashes, startDaemon } from '../../../src/a2a/daemon.js';
import { daemonInfoPath, daemonRequest, ensureDaemon, pidAlive, pingDaemon, readDaemonInfo } from '../../../src/a2a/daemonClient.js';

let home: string;
let daemons: Array<Awaited<ReturnType<typeof startDaemon>>>;
let gatewayState: { resumed: number; stopped: number; following: number };

const fakeGateway = (): RemoteGateway => ({
  send: async (input: { to: string }) => { if (input.to === 'bad') throw new Error('TaskNotFoundError: no such remote'); return { taskId: 'R-1', remoteTaskId: 'x' }; },
  reply: async () => {},
  cancel: async () => {},
  refreshCard: async () => {},
  resume: async () => { gatewayState.resumed++; },
  following: () => gatewayState.following,
  stop: async () => { gatewayState.stopped++; },
});

const start = async (options: Partial<Parameters<typeof startDaemon>[0]> = {}) => {
  const d = await startDaemon({ home, port: 0, createGateway: fakeGateway, liveMembers: async () => false, monitor: false, idleCheckMs: 5, idleMs: 60_000, ...options });
  daemons.push(d);
  return d;
};

/** A pid that is not running. */
const deadPid = () => {
  const child = spawnSync(process.execPath, ['-e', '0']);
  return child.pid;
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-daemon-'));
  daemons = [];
  gatewayState = { resumed: 0, stopped: 0, following: 0 };
});
afterEach(async () => {
  await Promise.all(daemons.map(d => d.stop()));
  rmSync(home, { recursive: true, force: true });
});

describe('daemon.json', () => {
  test('is written with mode 0600 once the daemon listens, and answers ping', async () => {
    const d = await start();
    const info = readDaemonInfo(home)!;
    expect(info).toEqual(d.info);
    expect(info).toMatchObject({ pid: process.pid, port: d.server.port });
    expect(info.adminToken).toMatch(/^[0-9a-f]{48}$/);
    expect(new Date(info.startedAt).toString()).not.toBe('Invalid Date');
    expect(statSync(daemonInfoPath(home)).mode & 0o777).toBe(0o600);
    expect(await pingDaemon(info)).toBe(true);
    expect(await pingDaemon({ ...info, adminToken: 'wrong' })).toBe(false);
  });

  test('listens on loopback only', async () => {
    const d = await start();
    expect(d.server.port).toBeGreaterThan(0);
    const res = await fetch(`http://127.0.0.1:${d.server.port}/nothing`);
    expect(res.status).toBe(404);
  });

  test('resumes the gateway at start, and stops it and removes the file on stop', async () => {
    const d = await start();
    expect(gatewayState.resumed).toBe(1);
    await d.stop();
    await d.done;
    expect(gatewayState.stopped).toBe(1);
    expect(existsSync(daemonInfoPath(home))).toBe(false);
    expect(existsSync(join(home, 'a2a', 'daemon.lock'))).toBe(false);
  });

  test('a second daemon for the same home refuses to start', async () => {
    await start();
    await expect(start()).rejects.toBeInstanceOf(AlreadyRunningError);
    expect(readDaemonInfo(home)!.pid).toBe(process.pid);
  });

  test('a stale daemon.json and lock from a dead pid are replaced', async () => {
    const pid = deadPid();
    expect(pidAlive(pid)).toBe(false);
    mkdirSync(join(home, 'a2a'), { recursive: true });
    writeFileSync(daemonInfoPath(home), JSON.stringify({ pid, port: 1, startedAt: 'x', adminToken: 'old' }));
    writeFileSync(join(home, 'a2a', 'daemon.lock'), String(pid));
    const d = await start();
    expect(readDaemonInfo(home)).toMatchObject({ pid: process.pid, port: d.server.port });
    expect(readDaemonInfo(home)!.adminToken).not.toBe('old');
  });

  test('a lock held by a live process stops a second start', async () => {
    mkdirSync(join(home, 'a2a'), { recursive: true });
    writeFileSync(join(home, 'a2a', 'daemon.lock'), String(process.ppid));
    await expect(start()).rejects.toBeInstanceOf(AlreadyRunningError);
  });

  test('keeps its port across restarts when it is free; an explicit port that is taken is an error', async () => {
    const first = await start();
    const port = first.server.port;
    await first.stop();
    const second = await start({ port: undefined });
    expect(second.server.port).toBe(port);
    await second.stop();
    const blocker = await start({ port });
    await expect(startDaemon({ home: mkdtempSync(join(tmpdir(), 'iterm-mcp-daemon2-')), port, createGateway: fakeGateway, liveMembers: async () => false, monitor: false })).rejects.toThrow(/EADDRINUSE/);
    expect(blocker.server.port).toBe(port);
  });

  test('a remembered port that is taken falls back to a free one', async () => {
    const other = await start();
    const home2 = mkdtempSync(join(tmpdir(), 'iterm-mcp-daemon2-'));
    mkdirSync(join(home2, 'a2a'), { recursive: true });
    writeFileSync(join(home2, 'a2a', 'port'), `${other.server.port}\n`);
    const d = await startDaemon({ home: home2, createGateway: fakeGateway, liveMembers: async () => false, monitor: false });
    daemons.push(d);
    expect(d.server.port).not.toBe(other.server.port);
    rmSync(home2, { recursive: true, force: true });
  });
});

describe('idle exit', () => {
  const exited = async (d: { done: Promise<unknown> }, ms: number) => {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
    return Promise.race([d.done.then(() => true), timeout]).finally(() => clearTimeout(timer));
  };

  test('exits when nothing is going on', async () => {
    const d = await start({ idleMs: 40 });
    expect(await exited(d, 1500)).toBe(true);
    expect(existsSync(daemonInfoPath(home))).toBe(false);
  });

  test('stays up while a project has live members', async () => {
    let live = true;
    const d = await start({ idleMs: 40, liveMembers: async () => live });
    expect(await exited(d, 300)).toBe(false);
    live = false;
    expect(await exited(d, 1500)).toBe(true);
  });

  test('stays up while the gateway follows a remote task', async () => {
    gatewayState.following = 1;
    const d = await start({ idleMs: 40 });
    expect(await exited(d, 300)).toBe(false);
    gatewayState.following = 0;
    expect(await exited(d, 1500)).toBe(true);
  });

  test('stays up while a stream is open', async () => {
    const projects = new ProjectStore(home);
    projects.create({ name: 'Team', orchestratorSessionId: 'O' });
    const { issueRemoteToken, TokenStore } = await import('../../../src/a2a/tokens.js');
    const token = issueRemoteToken(projects, new TokenStore(home), 'team', 'guest').token;
    const d = await start({ idleMs: 400, pollMs: 10 });
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
    const created = await fetch(`http://127.0.0.1:${d.server.port}/p/team/agents/orchestrator/`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { messageId: 'm', role: 'ROLE_USER', parts: [{ text: 'hi' }] }, configuration: { returnImmediately: true } } }) });
    expect((await created.json()).result.task.id).toBe('T-1');
    const res = await fetch(`http://127.0.0.1:${d.server.port}/p/team/agents/orchestrator/`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'SubscribeToTask', params: { id: 'T-1' } }) });
    const reader = res.body!.getReader();
    await reader.read();
    expect(await exited(d, 800)).toBe(false);
    await reader.cancel();
    expect(await exited(d, 3000)).toBe(true);
  });
});

describe('daemonClient', () => {
  const spawnInProcess = (calls: string[]) => async (h: string) => {
    calls.push(h);
    await start({ home: h });
  };

  test('starts the daemon when daemon.json is missing, and reuses it afterwards', async () => {
    const calls: string[] = [];
    const options = { home, spawnDaemon: (h: string) => void spawnInProcess(calls)(h) };
    const info = await ensureDaemon(options);
    expect(info.pid).toBe(process.pid);
    expect(calls).toHaveLength(1);
    const again = await ensureDaemon(options);
    expect(again).toEqual(info);
    expect(calls).toHaveLength(1);
  });

  test('starts a new daemon when daemon.json has a dead pid', async () => {
    const pid = deadPid();
    mkdirSync(join(home, 'a2a'), { recursive: true });
    writeFileSync(daemonInfoPath(home), JSON.stringify({ pid, port: 9, startedAt: 'x', adminToken: 'old' }));
    const calls: string[] = [];
    const info = await ensureDaemon({ home, spawnDaemon: (h: string) => void spawnInProcess(calls)(h) });
    expect(calls).toHaveLength(1);
    expect(info.pid).toBe(process.pid);
    expect(info.adminToken).not.toBe('old');
  });

  test('starts a new daemon when the pid is alive but does not answer', async () => {
    mkdirSync(join(home, 'a2a'), { recursive: true });
    writeFileSync(daemonInfoPath(home), JSON.stringify({ pid: process.pid, port: 9, startedAt: 'x', adminToken: 'old' }));
    const calls: string[] = [];
    const info = await ensureDaemon({ home, spawnDaemon: (h: string) => void spawnInProcess(calls)(h) });
    expect(calls).toHaveLength(1);
    expect(info.port).not.toBe(9);
  });

  test('concurrent callers start one daemon', async () => {
    const calls: string[] = [];
    const options = { home, spawnDaemon: (h: string) => void spawnInProcess(calls)(h) };
    const infos = await Promise.all([ensureDaemon(options), ensureDaemon(options), ensureDaemon(options)]);
    expect(calls).toHaveLength(1);
    expect(new Set(infos.map(i => i.port)).size).toBe(1);
  });

  test('gives up if the daemon never answers', async () => {
    await expect(ensureDaemon({ home, startTimeoutMs: 200, spawnDaemon: () => {} })).rejects.toThrow(/did not start/);
  });

  test('daemonRequest returns the JSON answer, and throws "<a2aError>: <message>" on failure', async () => {
    const options = { home, spawnDaemon: (h: string) => void spawnInProcess([])(h) };
    expect(await daemonRequest('/_admin/ping', {}, options)).toEqual({ ok: true, pid: process.pid });
    expect(await daemonRequest('/_admin/remote/send', { projectId: 'p', from: 'a', to: 'c', message: 'hi' }, options)).toEqual({ taskId: 'R-1', remoteTaskId: 'x' });
    await expect(daemonRequest('/_admin/remote/send', { projectId: 'p', from: 'a', to: 'bad', message: 'hi' }, options)).rejects.toThrow('TaskNotFoundError: no such remote');
    await expect(daemonRequest('/_admin/remote/send', { projectId: 'p' }, options)).rejects.toThrow(/^Error: from is required|^Error: .*required/);
    await expect(daemonRequest('/_admin/nope', {}, options)).rejects.toThrow(/^Error: Unknown admin endpoint/);
  });
});

describe('guardAgainstCrashes', () => {
  test('a stray rejection is logged and the daemon keeps serving; an uncaught exception stops it cleanly', async () => {
    const proc = new EventEmitter();
    const stop = jest.fn(async () => {});
    const exit = jest.fn();
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    guardAgainstCrashes({ stop }, proc as never, exit);

    proc.emit('unhandledRejection', new Error('a store error'));
    expect(stop).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('a store error'));

    proc.emit('uncaughtException', new Error('boom'));
    await new Promise(r => setTimeout(r, 10));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(1);
    log.mockRestore();
  });
});
