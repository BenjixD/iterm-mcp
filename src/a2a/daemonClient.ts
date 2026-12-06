import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultHome } from '../ProjectStore.js';
import { DaemonInfo, a2aHttpEnabled } from './contracts.js';

/**
 * How an iterm-mcp process reaches the A2A daemon (docs/a2a-phase2.md,
 * section 1): find it through $ITERM_MCP_HOME/a2a/daemon.json, start it
 * detached when it is not running, and call its /_admin/* endpoints.
 * Only with ITERM_MCP_A2A=1 and ITERM_MCP_A2A_HTTP=1.
 */

export interface DaemonClientOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** How long to wait for a new daemon to answer. Default 10 s. */
  startTimeoutMs?: number;
  /** Starts the daemon process. Default: node build/a2a/daemon.js, detached. */
  spawnDaemon?: (home: string, env: NodeJS.ProcessEnv) => void;
}

export function daemonInfoPath(home: string = defaultHome()): string {
  return join(home, 'a2a', 'daemon.json');
}

export function readDaemonInfo(home: string = defaultHome()): DaemonInfo | undefined {
  try {
    const info = JSON.parse(readFileSync(daemonInfoPath(home), 'utf8'));
    return typeof info?.pid === 'number' && typeof info?.port === 'number' && typeof info?.adminToken === 'string' ? info : undefined;
  } catch {
    return undefined;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** True if the daemon in `info` answers /_admin/ping as that pid. */
export async function pingDaemon(info: DaemonInfo, timeoutMs = 1000): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/_admin/ping`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${info.adminToken}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok && (await res.json() as { ok?: boolean; pid?: number }).pid === info.pid;
  } catch {
    return false;
  }
}

async function running(home: string): Promise<DaemonInfo | undefined> {
  const info = readDaemonInfo(home);
  return info && pidAlive(info.pid) && await pingDaemon(info) ? info : undefined;
}

function spawnDaemon(home: string, env: NodeJS.ProcessEnv): void {
  const script = fileURLToPath(new URL('./daemon.js', import.meta.url));
  const child = spawn(process.execPath, [script], { detached: true, stdio: 'ignore', env: { ...env, ITERM_MCP_HOME: home } });
  child.on('error', () => { /* reported by the wait below */ });
  child.unref();
}

const starting = new Map<string, Promise<DaemonInfo>>();

/**
 * The running daemon's info. Starts one, detached, if daemon.json is missing
 * or its pid is dead (or does not answer), and waits for it to answer ping.
 */
export function ensureDaemon(options: DaemonClientOptions = {}): Promise<DaemonInfo> {
  const env = options.env ?? process.env;
  if (!a2aHttpEnabled(env)) return Promise.reject(new Error('The A2A daemon needs ITERM_MCP_A2A=1 and ITERM_MCP_A2A_HTTP=1.'));
  const home = options.home ?? env.ITERM_MCP_HOME ?? defaultHome();
  const pending = starting.get(home);
  if (pending) return pending;
  const promise = (async () => {
    const info = await running(home);
    if (info) return info;
    (options.spawnDaemon ?? spawnDaemon)(home, env);
    const deadline = Date.now() + (options.startTimeoutMs ?? 10_000);
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const up = await running(home);
      if (up) return up;
    }
    throw new Error(`The A2A daemon did not start within ${(options.startTimeoutMs ?? 10_000) / 1000} s (see ${daemonInfoPath(home)}).`);
  })().finally(() => starting.delete(home));
  starting.set(home, promise);
  return promise;
}

/**
 * POSTs `body` as JSON to a daemon admin endpoint (contracts.ts) and returns
 * the JSON answer. A failure throws Error(`<a2aError or "Error">: <message>`).
 */
export async function daemonRequest(path: string, body: unknown = {}, options: DaemonClientOptions = {}): Promise<any> {
  const info = await ensureDaemon(options);
  const res = await fetch(`http://127.0.0.1:${info.port}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${info.adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 200) };
  }
  if (!res.ok) throw new Error(`${data?.a2aError ?? 'Error'}: ${data?.error ?? `HTTP ${res.status}`}`);
  return data;
}
