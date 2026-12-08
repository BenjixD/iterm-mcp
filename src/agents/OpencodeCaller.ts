import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { OpencodeModelRef, ProcessEntry, processAncestors } from './AgentKind.js';
import { recordSpawn } from '../shared/spawns.js';
import { RunAppleScript, defaultRunner, retryTransient, validateSessionId, withSession } from '../terminal/ItermScript.js';
import ProjectStore from '../projects/ProjectStore.js';
import SessionManager from '../terminal/SessionManager.js';

/**
 * Works out which iTerm pane an opencode session is in.
 *
 * Claude Code starts a copy of this server per session, inside the session's
 * pane, so ITERM_SESSION_ID names the caller. opencode starts MCP servers from
 * its background service and shares them between sessions, so the server
 * learns the caller only from the session id opencode sends with each call,
 * and has to map that to a pane:
 *
 * 1. The registry (projects.json): agents this server launched, whose session
 *    id it chose (opencode --session), and orchestrators that confirmed their
 *    pane when creating a project. Certain.
 * 2. Otherwise, e.g. an orchestrator before it has a project: the one pane
 *    running opencode titled "OC | <session title>", which opencode sets.
 * 3. Failing that, the focused pane, if it is running opencode. A guess.
 */

const execFilePromise = promisify(execFile);

type ExecOptions = { timeout?: number; cwd?: string; maxBuffer?: number };

const opencodeCli = (args: string[], options: ExecOptions = {}) => {
  recordSpawn('opencode');
  return execFilePromise(opencodeExecutable(), args, options);
};

const psCli = (args: string[], options: ExecOptions = {}) => {
  recordSpawn('ps');
  return execFilePromise('/bin/ps', args, options);
};

/** Where opencode puts the session id in a tool call's _meta. */
const OPENCODE_SESSION_META = 'ai.opencode/sessionID';

export function opencodeSessionIdOf(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const value = (meta as Record<string, unknown>)[OPENCODE_SESSION_META];
  return typeof value === 'string' && /^ses/.test(value) ? value : undefined;
}

/** A fresh opencode session id, shaped like opencode's own. */
export function newOpencodeSessionId(): string {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const bytes = randomBytes(26);
  return 'ses_' + Array.from(bytes, b => alphabet[b % alphabet.length]).join('');
}

export interface PaneInfo {
  sessionId: string;
  name: string;
  tty: string;
  isCurrent: boolean;
}

export interface CallerDeps {
  store: ProjectStore;
  listPanes: () => Promise<PaneInfo[]>;
  sessionTitle: (agentSessionId: string) => Promise<string | undefined>;
  runsOpencode: (tty: string) => Promise<boolean>;
}

/**
 * How the caller's pane was found. "registry" is certain (an id we chose, or
 * a pane the orchestrator confirmed); "title" is a unique match of the
 * session title; "focus" is a guess.
 */
type CallerSource = 'registry' | 'title' | 'focus' | 'none';

/** The sources `guess` can return; a registry hit never reaches it. */
type GuessedSource = Exclude<CallerSource, 'registry'>;

interface ResolvedCaller {
  pane: string | undefined;
  source: CallerSource;
}

/**
 * Title, focus and miss results are kept only briefly: titles change, focus
 * moves, and a later registry entry must win. Registry hits aren't cached;
 * reading the registry is cheap and always current.
 */
const cache = new Map<string, ResolvedCaller & { source: GuessedSource; at: number }>();
const CACHE_TTL_MS: Record<GuessedSource, number> = { title: 60_000, focus: 10_000, none: 10_000 };

export function clearCallerCache(): void {
  cache.clear();
}

/** The session title in a pane name such as "OC | Fix login (opencode)". */
export function titleFromPaneName(name: string): string | undefined {
  const m = name.match(/^OC \| (.*?)(?: \([^()]*\))?$/);
  return m ? m[1].trim() : undefined;
}

function titlesMatch(paneTitle: string, sessionTitle: string): boolean {
  if (paneTitle === sessionTitle) return true;
  // Allow for a title shortened in the tab, with or without an ellipsis.
  const short = paneTitle.replace(/(…|\.\.\.)$/, '').trim();
  return short.length >= 12 && sessionTitle.startsWith(short);
}

/** The pane the registry has for this session id, if any. */
function registeredPane(agentSessionId: string, store: ProjectStore): string | undefined {
  const agent = store.findAgent(agentSessionId);
  if (agent) return agent.sessionId;
  for (const project of store.list()) {
    if (project.orchestratorAgentSessionId === agentSessionId && project.orchestratorSessionId) return project.orchestratorSessionId;
    const member = project.sessions.find(s => s.agentSessionId === agentSessionId);
    if (member) return member.sessionId;
  }
  return undefined;
}

export async function resolveOpencodeCaller(
  agentSessionId: string,
  deps: CallerDeps = defaultDeps(),
): Promise<ResolvedCaller> {
  const registered = registeredPane(agentSessionId, deps.store);
  if (registered) return { pane: registered, source: 'registry' };

  const hit = cache.get(agentSessionId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS[hit.source]) return { pane: hit.pane, source: hit.source };

  const result = await guess(agentSessionId, deps);
  cache.set(agentSessionId, { ...result, at: Date.now() });
  return result;
}

async function guess(agentSessionId: string, deps: CallerDeps): Promise<ResolvedCaller & { source: GuessedSource }> {
  // Panes that belong to other known opencode sessions can't be this one.
  const claimed = new Set<string>(deps.store.agents().map(a => a.sessionId));
  for (const project of deps.store.list()) {
    if (project.orchestratorAgentSessionId && project.orchestratorSessionId) claimed.add(project.orchestratorSessionId);
    for (const s of project.sessions) if (s.agentSessionId) claimed.add(s.sessionId);
  }

  let panes: PaneInfo[];
  try {
    panes = (await deps.listPanes()).filter(p => !claimed.has(p.sessionId));
  } catch {
    return { pane: undefined, source: 'none' };
  }

  const title = await deps.sessionTitle(agentSessionId).catch(() => undefined);
  if (title) {
    const named = panes.filter(p => {
      const paneTitle = titleFromPaneName(p.name);
      return paneTitle !== undefined && titlesMatch(paneTitle, title);
    });
    const running = [];
    for (const p of named) if (await deps.runsOpencode(p.tty).catch(() => false)) running.push(p);
    if (running.length === 1) return { pane: running[0].sessionId, source: 'title' };
  }

  const focused = panes.find(p => p.isCurrent);
  if (focused && await deps.runsOpencode(focused.tty).catch(() => false)) {
    return { pane: focused.sessionId, source: 'focus' };
  }
  return { pane: undefined, source: 'none' };
}

/**
 * Checks a pane an opencode caller says is its own (from $ITERM_SESSION_ID in
 * its shell). Returns why it can't be accepted, or undefined if it can. A
 * caller the registry already knows keeps its registered pane, so a worker
 * can't take over another pane by claiming it.
 */
export async function checkClaimedPane(agentSessionId: string, pane: string, deps: CallerDeps = defaultDeps()): Promise<string | undefined> {
  const registered = registeredPane(agentSessionId, deps.store);
  if (registered && registered !== pane) return `this session is registered in pane ${registered}`;
  const claimedByOther = deps.store.agents().find(a => a.sessionId === pane && a.agentSessionId !== agentSessionId);
  if (claimedByOther) return `pane ${pane} belongs to agent "${claimedByOther.label ?? claimedByOther.agentSessionId}"`;
  const info = (await deps.listPanes()).find(p => p.sessionId === pane);
  if (!info) return `no pane with id ${pane}`;
  if (!(await deps.runsOpencode(info.tty).catch(() => false))) return `pane ${pane} is not running opencode`;
  return undefined;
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

/**
 * Creates the opencode session an agent will be started on, so it can be given
 * a model: the TUI has no --model flag, but `opencode --session <id>` opens a
 * session that already exists with the model it was created with.
 */
export async function createOpencodeSession(agentSessionId: string, directory: string, model: OpencodeModelRef): Promise<void> {
  const body = JSON.stringify({ id: agentSessionId, model, location: { directory } });
  const { stdout } = await opencodeCli(['api', 'post', '/api/session', '--data', body], { timeout: 15_000 });
  const created = JSON.parse(stdout)?.data;
  if (created?.id !== agentSessionId) throw new Error(`unexpected reply: ${stdout.slice(0, 200)}`);
  if (created.model?.id !== model.id || created.model?.providerID !== model.providerID) {
    throw new Error(`the session got ${created.model?.providerID}/${created.model?.id} instead`);
  }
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

interface OpencodeSessionInfo {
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
async function activeOpencodeSessions(): Promise<Set<string>> {
  const { stdout } = await opencodeCli(['api', 'get', '/api/session/active'], { timeout: 10_000 });
  return new Set(Object.keys(JSON.parse(stdout)?.data ?? {}));
}

export interface TabCheck {
  /** The title of the session the pane shows, from its name. */
  showing: string;
  /** The title of the session the agent was launched on. */
  launched: string;
  /** Whether the launched session is running a turn. */
  running?: boolean;
}

/**
 * Does an opencode pane show a different session (tab) than the one its agent
 * was launched on? opencode names the pane after the session it shows ("OC |
 * <title>"). Returns the mismatch, or undefined if it matches or can't tell.
 */
export async function checkOpencodeTab(
  paneName: string,
  agentSessionId: string,
  deps: { sessionTitle: (id: string) => Promise<string | undefined>; active: () => Promise<Set<string>> } = { sessionTitle: opencodeSessionTitle, active: activeOpencodeSessions },
): Promise<TabCheck | undefined> {
  const showing = titleFromPaneName(paneName);
  if (showing === undefined) return undefined;
  const launched = await deps.sessionTitle(agentSessionId).catch(() => undefined);
  if (!launched || titlesMatch(showing, launched)) return undefined;
  const running = await deps.active().then(ids => ids.has(agentSessionId)).catch(() => undefined);
  return { showing, launched, ...(running !== undefined ? { running } : {}) };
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

/** Is Claude Code or opencode running in this iTerm pane? Undefined if it can't tell. */
export async function paneRunsAgent(sessionId: string, run: RunAppleScript = defaultRunner): Promise<boolean | undefined> {
  let tty: string;
  try {
    tty = (await retryTransient(() => run(withSession(validateSessionId(sessionId), 'return tty')))).trim();
  } catch (error) {
    if (/iTerm session not found/.test(String((error as Error)?.message))) return undefined;
    throw error;
  }
  const name = basename(tty);
  if (!name) return undefined;
  const { stdout } = await psCli(['-t', name, '-o', 'args='], { timeout: 5_000 });
  return stdout.split('\n').some(line => /(^|\/)(claude|opencode(-cli)?)(\s|$)|@anthropic-ai\/claude-code\//.test(line.trim()));
}

async function ttyRunsOpencode(tty: string): Promise<boolean> {
  const name = basename(tty);
  if (!name) return false;
  const { stdout } = await psCli(['-t', name, '-o', 'comm='], { timeout: 5_000 });
  return stdout.split('\n').some(line => /^opencode/.test(basename(line.trim())));
}

function defaultDeps(): CallerDeps {
  return {
    store: new ProjectStore(),
    listPanes: () => new SessionManager().listSessions(),
    sessionTitle: opencodeSessionTitle,
    runsOpencode: ttyRunsOpencode,
  };
}
