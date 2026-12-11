import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemoteGateway } from '../../../src/protocol/contracts.js';
import { parseIdleMs, startDaemon } from '../../../src/a2a/daemon.js';
import { BuildWatch, buildFingerprint } from '../../../src/a2a/buildStamp.js';
import { daemonInfoPath, ensureDaemon } from '../../../src/a2a/daemonClient.js';

let home: string;
let daemons: Array<Awaited<ReturnType<typeof startDaemon>>>;
let following: number;

const gateway = (): RemoteGateway => ({
  send: async () => ({ taskId: 'R-1', remoteTaskId: 'x' }),
  reply: async () => {},
  cancel: async () => {},
  resume: async () => {},
  following: () => following,
  stop: async () => {},
});

const start = async (options: Partial<Parameters<typeof startDaemon>[0]> = {}) => {
  const d = await startDaemon({ home, port: 0, createGateway: gateway, liveMembers: async () => false, monitor: false, agentPanes: false, idleCheckMs: 5, idleMs: 60_000, buildFingerprint: false, buildCheckMs: 5, ...options });
  daemons.push(d);
  return d;
};

/** Like start, but with the idle time left to the environment. */
const startFromEnv = async () => {
  const d = await startDaemon({ home, port: 0, createGateway: gateway, liveMembers: async () => false, monitor: false, agentPanes: false, idleCheckMs: 5, buildFingerprint: false });
  daemons.push(d);
  return d;
};

const exited = async (d: { done: Promise<unknown> }, ms: number) => {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  return Promise.race([d.done.then(() => true), timeout]).finally(() => clearTimeout(timer));
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-restart-'));
  daemons = [];
  following = 0;
});
afterEach(async () => {
  await Promise.all(daemons.map(d => d.stop()));
  rmSync(home, { recursive: true, force: true });
  delete process.env.ITERM_MCP_A2A_IDLE_MS;
});

describe('ITERM_MCP_A2A_IDLE_MS', () => {
  test('parses milliseconds and 0, and rejects the rest', () => {
    expect(parseIdleMs(undefined)).toEqual({});
    expect(parseIdleMs('')).toEqual({});
    expect(parseIdleMs('  ')).toEqual({});
    expect(parseIdleMs('0')).toEqual({ value: 0 });
    expect(parseIdleMs('90000')).toEqual({ value: 90000 });
    for (const bad of ['abc', '-1', 'NaN', 'Infinity', '5m']) expect(parseIdleMs(bad)).toEqual({ invalid: true });
  });

  test('sets the idle time of the daemon', async () => {
    process.env.ITERM_MCP_A2A_IDLE_MS = '40';
    expect(await exited(await startFromEnv(), 1500)).toBe(true);
  });

  test('0 never exits when idle', async () => {
    process.env.ITERM_MCP_A2A_IDLE_MS = '0';
    expect(await exited(await startFromEnv(), 300)).toBe(false);
  });

  test('a bad value logs one line and keeps the default (30 min)', async () => {
    process.env.ITERM_MCP_A2A_IDLE_MS = 'soon';
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await exited(await startFromEnv(), 300)).toBe(false);
      expect(log).toHaveBeenCalledTimes(1);
      expect(String(log.mock.calls[0]![0])).toMatch(/ITERM_MCP_A2A_IDLE_MS="soon"/);
    } finally {
      log.mockRestore();
    }
  });

  test('the idleMs option wins over the variable', async () => {
    process.env.ITERM_MCP_A2A_IDLE_MS = '0';
    expect(await exited(await start({ idleMs: 40 }), 1500)).toBe(true);
  });

  test('ensureDaemon hands the environment to the daemon it starts', async () => {
    let seen: NodeJS.ProcessEnv | undefined;
    await expect(ensureDaemon({ home, env: { ITERM_MCP_A2A_IDLE_MS: '0' }, startTimeoutMs: 100, spawnDaemon: (_h, env) => { seen = env; } })).rejects.toThrow();
    expect(seen?.ITERM_MCP_A2A_IDLE_MS).toBe('0');
  });
});

describe('BuildWatch', () => {
  const watchOver = (values: Array<string | undefined>, baseline: string | undefined = 'a') => {
    const queue = [...values];
    return new BuildWatch(() => queue.shift(), baseline);
  };

  test('reports a change only once it is the same at two checks in a row', () => {
    const w = watchOver(['a', 'b', 'c', 'c']);
    expect([w.changed(), w.changed(), w.changed(), w.changed()]).toEqual([false, false, false, true]);
  });

  test('a build that goes back to the running one is not a change', () => {
    const w = watchOver(['b', 'a', 'b', 'a']);
    expect([w.changed(), w.changed(), w.changed(), w.changed()]).toEqual([false, false, false, false]);
  });

  test('an unreadable build is ignored, and so is one with no baseline', () => {
    const w = watchOver(['b', undefined, 'b']);
    expect([w.changed(), w.changed(), w.changed()]).toEqual([false, false, true]);
    expect(watchOver(['b', 'b'], undefined).changed()).toBe(false);
  });
});

describe('buildFingerprint', () => {
  let dir: string;
  beforeEach(() => {
    dir = join(home, 'build');
    mkdirSync(join(dir, 'a2a'), { recursive: true });
    writeFileSync(join(dir, 'index.js'), 'one');
    writeFileSync(join(dir, 'a2a', 'daemon.js'), 'two');
  });

  test('changes with a .js file size or mtime, in any folder, and not with other files', () => {
    const base = buildFingerprint(dir)!;
    expect(buildFingerprint(dir)).toBe(base);
    writeFileSync(join(dir, 'a2a', 'notes.txt'), 'x');
    writeFileSync(join(dir, 'index.d.ts'), 'x');
    expect(buildFingerprint(dir)).toBe(base);
    utimesSync(join(dir, 'a2a', 'daemon.js'), new Date(1e12), new Date(1e12));
    const touched = buildFingerprint(dir)!;
    expect(touched).not.toBe(base);
    writeFileSync(join(dir, 'a2a', 'daemon.js'), 'three!');
    expect(buildFingerprint(dir)).not.toBe(touched);
  });

  test('is undefined for a missing folder or one without .js files', () => {
    expect(buildFingerprint(join(home, 'nope'))).toBeUndefined();
    expect(buildFingerprint(join(home, 'build', 'a2a', 'empty'))).toBeUndefined();
    mkdirSync(join(home, 'plain'));
    expect(buildFingerprint(join(home, 'plain'))).toBeUndefined();
  });
});

describe('restart on a new build', () => {
  /** Records only the home it is called with: the daemon also hands over its environment, which a failing assertion would print. */
  const respawner = () => {
    const homes: string[] = [];
    return { homes, respawn: (h: string) => void homes.push(h) };
  };

  /** A fingerprint the test moves on. */
  const build = () => {
    const state = { value: 'v1' as string | undefined };
    return { state, fingerprint: () => state.value };
  };

  test('stops cleanly once the new build is stable, and removes daemon.json and the lock', async () => {
    const b = build();
    const { homes, respawn } = respawner();
    const d = await start({ buildFingerprint: b.fingerprint, respawn });
    expect(await exited(d, 100)).toBe(false);
    b.state.value = 'v2';
    expect(await exited(d, 1500)).toBe(true);
    expect(existsSync(daemonInfoPath(home))).toBe(false);
    expect(existsSync(join(home, 'a2a', 'daemon.lock'))).toBe(false);
    expect(homes).toEqual([]);
  });

  test('waits while the build keeps changing', async () => {
    let n = 0;
    const d = await start({ buildFingerprint: () => `v${n++}` });
    expect(await exited(d, 300)).toBe(false);
  });

  test('applies with idle 0 too, and starts the new build right away', async () => {
    const b = build();
    const { homes, respawn } = respawner();
    const d = await start({ buildFingerprint: b.fingerprint, respawn, idleMs: 0 });
    b.state.value = 'v2';
    expect(await exited(d, 1500)).toBe(true);
    expect(homes).toEqual([home]);
    expect(existsSync(daemonInfoPath(home))).toBe(false);
  });

  test.each(['members', 'following'] as const)('starts the new build right away while panes are live or remote tasks followed (%s)', async reason => {
    const b = build();
    const { homes, respawn } = respawner();
    if (reason === 'following') following = 1;
    const d = await start({ buildFingerprint: b.fingerprint, respawn, liveMembers: async () => reason === 'members' });
    b.state.value = 'v2';
    expect(await exited(d, 1500)).toBe(true);
    expect(homes).toEqual([home]);
  });

  test('with nothing to run for, it leaves the start to the next call', async () => {
    const b = build();
    const { homes, respawn } = respawner();
    const d = await start({ buildFingerprint: b.fingerprint, respawn });
    b.state.value = 'v2';
    expect(await exited(d, 1500)).toBe(true);
    expect(homes).toEqual([]);
  });

  test('does not stop while a request is open, then does', async () => {
    const b = build();
    let open = 1;
    const d = await start({ buildFingerprint: b.fingerprint, respawn: false });
    jest.spyOn(d.server, 'busy').mockImplementation(() => open);
    b.state.value = 'v2';
    expect(await exited(d, 300)).toBe(false);
    open = 0;
    expect(await exited(d, 1500)).toBe(true);
  });

  test('a daemon stopped by hand is not started again', async () => {
    const b = build();
    const { homes, respawn } = respawner();
    const d = await start({ buildFingerprint: b.fingerprint, respawn, idleMs: 0 });
    await d.stop();
    b.state.value = 'v2';
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(homes).toEqual([]);
  });
});
