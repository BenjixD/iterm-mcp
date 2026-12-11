// A thin wrapper around the opencode CLI and its `api` command: sessions, models and titles. Knows nothing about iTerm panes.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { recordSpawn } from '../shared/index.js';
import { processAncestors, type ProcessEntry } from '../terminal/index.js';
import type { OpencodeModelRef } from './agentKind.js';

const execFilePromise = promisify(execFile);

type ExecOptions = { timeout?: number; cwd?: string; maxBuffer?: number };

const opencodeCli = (args: string[], options: ExecOptions = {}) => {
  recordSpawn('opencode');
  return execFilePromise(opencodeExecutable(), args, options);
};


/** A fresh opencode session id, shaped like opencode's own. */
export function newOpencodeSessionId(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const bytes = randomBytes(26);
  return 'ses_' + Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}

let executable: string | undefined;

/**
 * The opencode CLI that started this server, so `api` reaches the same
 * service. Looked up once: listing the processes blocks for about 120 ms, and
 * the parent process does not change while the server runs.
 */
export function opencodeExecutable(ancestors: () => ProcessEntry[] = processAncestors): string {
  if (executable !== undefined) return executable;
  try {
    const own = ancestors().find(p => /^opencode(-cli)?$/.test(basename(p.comm)));
    executable = own?.comm ?? 'opencode';
  } catch {
    return 'opencode'; // PATH; not remembered, so a failed listing is tried again
  }
  return executable;
}

/** One opencode permission rule: an action (`shell`, `edit`, `external_directory`, `<server>_<tool>`, `*`), a resource glob and what to do. The last matching rule wins. */
export interface PermissionRule {
  action: string;
  resource: string;
  effect: 'allow' | 'deny' | 'ask';
}

/** The POST /api/session body: with a title, opencode keeps it instead of naming the session after its first message. */
export function createSessionBody(agentSessionId: string, directory: string, model: OpencodeModelRef | undefined, title?: string, permissions?: PermissionRule[]) {
  return {
    id: agentSessionId,
    ...(model ? { model } : {}),
    location: { directory },
    ...(title ? { title } : {}),
    ...(permissions?.length ? { permissions } : {}),
  };
}

/**
 * Creates the opencode session an agent will be started on, so it can be given
 * a model, a title and permission rules: the TUI has no --model flag, but
 * `opencode --session <id>` opens a session that already exists with what it
 * was created with. Without a model the session gets opencode's default.
 * Throws if opencode does not report back the model or rules asked for, so a
 * caller that needs them can refuse to start the agent.
 */
export async function createOpencodeSession(
  agentSessionId: string, directory: string, model: OpencodeModelRef | undefined, title?: string, permissions?: PermissionRule[],
): Promise<void> {
  const body = JSON.stringify(createSessionBody(agentSessionId, directory, model, title, permissions));
  const { stdout } = await opencodeCli(['api', 'post', '/api/session', '--data', body], { timeout: 15_000 });
  const created = JSON.parse(stdout)?.data;
  if (created?.id !== agentSessionId) throw new Error(`unexpected reply: ${stdout.slice(0, 200)}`);
  if (model && (created.model?.id !== model.id || created.model?.providerID !== model.providerID)) {
    throw new Error(`the session got ${created.model?.providerID}/${created.model?.id} instead`);
  }
  if (permissions?.length && !sameRules(created.permissions, permissions)) {
    throw new Error('the session did not keep the permission rules');
  }
}

/** Are `actual` (as the session reports them) exactly the rules asked for, in order? */
export function sameRules(actual: unknown, wanted: PermissionRule[]): boolean {
  return Array.isArray(actual) && actual.length === wanted.length
    && wanted.every((rule, i) => actual[i]?.action === rule.action && actual[i]?.resource === rule.resource && actual[i]?.effect === rule.effect);
}

/**
 * The models opencode will use in a directory ("provider/model" per line), as
 * `opencode models` lists them there, after that directory's config and
 * policies are applied.
 */
export async function listOpencodeModels(directory: string): Promise<string[]> {
  const { stdout } = await opencodeCli(['models'], { cwd: directory, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
  return stdout.split('\n').map(l => l.trim()).filter(l => /^[\w.~-]+\/\S+$/.test(l));
}

export interface OpencodeSessionInfo {
  model?: OpencodeModelRef;
  directory?: string;
}

export async function getOpencodeSession(agentSessionId: string): Promise<OpencodeSessionInfo> {
  const { stdout } = await opencodeCli(['api', 'get', `/api/session/${agentSessionId}`], { timeout: 10_000 });
  const data = JSON.parse(stdout)?.data ?? {};
  return { model: data.model, directory: data.location?.directory };
}

/** Switches a live opencode session to another model; its next turn uses it. */
export async function switchOpencodeModel(agentSessionId: string, model: OpencodeModelRef): Promise<void> {
  await opencodeCli(['api', 'post', `/api/session/${agentSessionId}/model`, '--data', JSON.stringify({ model })], { timeout: 15_000 });
}

/** Ids of the opencode sessions that are running a turn right now. */
export async function activeOpencodeSessions(): Promise<Set<string>> {
  const { stdout } = await opencodeCli(['api', 'get', '/api/session/active'], { timeout: 10_000 });
  return new Set(Object.keys(JSON.parse(stdout)?.data ?? {}));
}

/**
 * Gives an opencode session a message the model reads as input the user did
 * not type: it appears in the transcript as `label`, not as `text`. It is
 * queued behind the turn that is running, and starts a turn if the session is
 * idle. Throws if opencode refuses (no such session).
 */
export async function postOpencodeSynthetic(agentSessionId: string, text: string, label: string): Promise<void> {
  const body = JSON.stringify({ text, description: label, delivery: 'queue', resume: true });
  await opencodeCli(['api', 'post', `/api/session/${agentSessionId}/synthetic`, '--data', body], { timeout: 15_000 });
}

/**
 * Sets an opencode session's title; a running TUI shows it in its tab and
 * terminal title ("OC | <title>"). Throws if opencode refuses (no such session).
 */
export async function renameOpencodeSession(agentSessionId: string, title: string): Promise<void> {
  await opencodeCli(['api', 'patch', `/api/session/${agentSessionId}`, '--data', JSON.stringify({ title })], { timeout: 15_000 });
  titles.set(agentSessionId, { title, at: Date.now() });
}

/** Deletes an opencode session, e.g. one a worker was started on that never got going. */
export async function deleteOpencodeSession(agentSessionId: string): Promise<void> {
  await opencodeCli(['api', 'delete', `/api/session/${agentSessionId}`], { timeout: 15_000 });
}

const TITLE_TTL_MS = 60_000;
const titles = new Map<string, { title: string | undefined; at: number }>();

export function clearTitleCache(): void {
  titles.clear();
}

/**
 * A session's title from `opencode api get`, kept for a minute: every wait
 * checks each worker's tab against its title, and each lookup starts the
 * opencode CLI (about 300 ms). A title changes at most once or twice, when
 * opencode names the session. A failed lookup is not kept.
 */
export async function opencodeSessionTitle(
  agentSessionId: string,
  fetch: (id: string) => Promise<string | undefined> = fetchOpencodeSessionTitle,
  now: () => number = Date.now,
): Promise<string | undefined> {
  const hit = titles.get(agentSessionId);
  if (hit && now() - hit.at < TITLE_TTL_MS) return hit.title;
  const title = await fetch(agentSessionId);
  titles.set(agentSessionId, { title, at: now() });
  return title;
}

async function fetchOpencodeSessionTitle(agentSessionId: string): Promise<string | undefined> {
  const { stdout } = await opencodeCli(['api', 'get', `/api/session/${agentSessionId}`], { timeout: 10_000 });
  const parsed = JSON.parse(stdout);
  const title = parsed?.data?.title ?? parsed?.title;
  return typeof title === 'string' && title.trim() ? title.trim() : undefined;
}
