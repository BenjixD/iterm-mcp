#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { memberToken } from '../auth/index.js';
import { type ExecutorStopCheckResult, memberExecutorUrl } from '../protocol/index.js';
import { pidAlive, readDaemonInfo } from './daemonClient.js';

/**
 * The Stop hook of a Claude worker (iterm-mcp starts claude with it in
 * --settings): `node stopHook.js <home> <projectId> <label>`. Claude runs it
 * when a turn ends and gives it `{ "stop_hook_active": ... }` on stdin. It asks
 * the daemon (as the member, with its token from members.json) whether the
 * agent has unread tasks, or open tasks it did not update. If so it prints
 * `{"decision":"block","reason":...}` and Claude carries on with the reason, as
 * if it had been typed: the pointer arrives without touching the pane.
 *
 * It never gets in the way: no running daemon (it does not start one), a
 * missing token, an error or a slow answer all mean it prints nothing and exits
 * 0, and Claude stops as usual. A continuation the hook itself caused
 * (stop_hook_active) is never blocked again.
 */

const REQUEST_TIMEOUT_MS = 3000;

export interface StopHookDeps {
  stdin: string;
  /** The daemon's port, or undefined if none is running. */
  daemonPort: (home: string) => number | undefined;
  token: (projectId: string, label: string, home: string) => string | undefined;
  fetch: typeof fetch;
}

/** What to print for a stop of `label`: the block decision, or '' to let Claude stop. */
export async function stopHookOutput(home: string, projectId: string, label: string, deps: StopHookDeps): Promise<string> {
  try {
    const input = deps.stdin.trim() ? JSON.parse(deps.stdin) : {};
    if (input?.stop_hook_active === true) return '';
    const port = deps.daemonPort(home);
    const token = deps.token(projectId, label, home);
    if (port === undefined || !token) return '';
    const res = await deps.fetch(memberExecutorUrl(port, projectId, label), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'agent/stopCheck', params: { stopHookActive: false } }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return '';
    const { result } = await res.json() as { result?: ExecutorStopCheckResult };
    return typeof result?.reason === 'string' && result.reason ? JSON.stringify({ decision: 'block', reason: result.reason }) : '';
  } catch {
    return '';
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const [home, projectId, label] = process.argv.slice(2);
  if (!home || !projectId || !label) return;
  const out = await stopHookOutput(home, projectId, label, {
    stdin: await readStdin().catch(() => ''),
    daemonPort: dir => {
      const info = readDaemonInfo(dir);
      return info && pidAlive(info.pid) ? info.port : undefined;
    },
    token: (project, member, dir) => memberToken(project, member, dir),
    fetch,
  });
  if (out) process.stdout.write(out + '\n');
}

const entry = process.argv[1];
if (entry) {
  try {
    if (import.meta.url === pathToFileURL(realpathSync(entry)).href) void main().catch(() => undefined).finally(() => process.exit(0));
  } catch {
    // Not run as a script (imported, or the path is gone).
  }
}
