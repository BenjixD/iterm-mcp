#!/usr/bin/env node

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { membersOf, ProjectStore } from '../projects/index.js';
import { defaultHome, hiddenRemindersEnabled, writeFileAtomic } from '../shared/index.js';
import { postOpencodeSynthetic } from '../agents/index.js';
import { MailBox, type MonitorDeps, TaskService, TaskStore, WorkerMonitor } from '../tasks/index.js';
import { EventLog } from '../events/index.js';
import { AgentPanes, defaultRunner, type OutgoingMessage, PaneRead, readPanes, type SendResult, SessionManager } from '../terminal/index.js';
import type { CreateRemoteGateway, DaemonInfo, RemoteGateway } from '../protocol/index.js';
import { createRemoteGateway } from './remote.js';
import { BuildWatch, buildFingerprint } from './buildStamp.js';
import { daemonInfoPath, pidAlive, pingDaemon, readDaemonInfo, spawnDaemon } from './daemonClient.js';
import { createA2AServer } from './server.js';
import type { A2AServer } from './server.js';

/**
 * The A2A daemon (bin iterm-mcp-a2a): one process per $ITERM_MCP_HOME, on
 * loopback only. It serves the A2A and executor APIs, hosts the remote
 * gateway, runs the pane monitor, and is the only writer of tasks. It records
 * itself in $ITERM_MCP_HOME/a2a/daemon.json and exits after IDLE_MS idle
 * (ITERM_MCP_A2A_IDLE_MS; 0 never) and when its build on disk has been
 * replaced; daemonClient.ts starts it on demand.
 */

const IDLE_MS = 30 * 60 * 1000;
const IDLE_CHECK_MS = 60 * 1000;
const BUILD_CHECK_MS = 10 * 1000;
const DEFAULT_MONITOR_POLL_MS = 4_000;

export interface DaemonOptions {
  home?: string;
  /** Else ITERM_MCP_A2A_PORT, else the port of the last daemon if free, else any free port. */
  port?: number;
  /** Idle time before the daemon exits; 0 never. Default ITERM_MCP_A2A_IDLE_MS, else 30 min. */
  idleMs?: number;
  idleCheckMs?: number;
  /**
   * Fingerprint of the code on disk, compared every buildCheckMs. When it has
   * changed and stayed the same across two checks, the daemon stops (once no
   * request is open) so the next call starts the new build. Default: the .js
   * files next to this one's parent folder (build/); `false` never looks.
   */
  buildFingerprint?: (() => string | undefined) | false;
  buildCheckMs?: number;
  /**
   * Starts the daemon again after a restart on a new build, when it still has
   * a reason to run (idleMs 0, followed remote tasks, live members). Default:
   * the detached process of daemonClient; `false` starts none.
   */
  respawn?: ((home: string, env: NodeJS.ProcessEnv) => void) | false;
  createGateway?: CreateRemoteGateway;
  /** True while a project still has live members. Default: an agent pane of a project is open in iTerm. */
  liveMembers?: () => Promise<boolean>;
  /** Types the pointers the monitor delivers. Default: SessionIO.send. */
  send?: (messages: OutgoingMessage[]) => Promise<SendResult[]>;
  /**
   * Delivers a pointer to an opencode agent as a hidden message instead of
   * typing it (see WorkerMonitor). Default: opencode's synthetic message,
   * unless ITERM_MCP_HIDDEN_REMINDERS=0; `false` always types.
   */
  deliverHidden?: MonitorDeps['deliverHidden'] | false;
  /**
   * Tells whether the agent of a pane has quit (a shell runs there), for task
   * results and the monitor. Default: looks at the panes in iTerm (none when
   * ITERM_MCP_TEST_SCREENS fakes the panes); `false` never looks.
   */
  agentPanes?: Pick<AgentPanes, 'exited' | 'exitedMany'> | false;
  pollMs?: number;
  holdMs?: number;
  now?: () => number;
  /**
   * The pane monitor (WorkerMonitor), polled every monitorPollMs. Default: one
   * reading the panes of iTerm; `false` runs none.
   */
  monitor?: Pick<WorkerMonitor, 'poll'> | false;
  /** How often the monitor looks at the panes. Default ITERM_MCP_EVENT_POLL_MS, else 4000. */
  monitorPollMs?: number;
}

export interface Daemon {
  info: DaemonInfo;
  server: A2AServer;
  gateway: RemoteGateway;
  /** Resolves once the daemon has stopped, by stop() or after the idle time. */
  done: Promise<void>;
  stop(): Promise<void>;
}

export class AlreadyRunningError extends Error {
  constructor(readonly info?: DaemonInfo) {
    super(info ? `An A2A daemon is already running (pid ${info.pid}, port ${info.port})` : 'Another A2A daemon is starting');
  }
}

/** Homes with a daemon started in this process (the pid checks below can't tell that apart from a stale file). */
const startedHere = new Set<string>();

/** daemon.lock holds the pid of the daemon that is starting or running; a dead pid's lock is taken over. */
function claim(dir: string): void {
  const lock = join(dir, 'daemon.lock');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const owner = Number(readFileSync(lock, 'utf8').trim());
    if (owner && owner !== process.pid && pidAlive(owner)) throw new AlreadyRunningError();
    rmSync(lock, { force: true });
  }
  throw new AlreadyRunningError();
}

async function defaultLiveMembers(projects: ProjectStore): Promise<boolean> {
  const wanted = new Set(projects.list().flatMap(p => membersOf(p).filter(m => m.kind === 'agent').map(m => m.sessionId)).filter(Boolean));
  if (wanted.size === 0) return false;
  try {
    return (await new SessionManager().listSessions()).some(s => wanted.has(s.sessionId));
  } catch {
    return false;
  }
}

/**
 * The monitor of the panes of every project. For end-to-end tests,
 * ITERM_MCP_TEST_SCREENS names a directory whose files are the panes, named by
 * session id.
 */
function defaultMonitor(
  { projects, events, tasks, mail, now, fake, agentPanes, hidden, send }: {
    projects: ProjectStore; events: EventLog; tasks: TaskStore; mail: MailBox; now: () => number;
    /** The directory of fake panes, if any. */
    fake?: string;
    agentPanes?: Pick<AgentPanes, 'exitedMany'>;
    hidden?: MonitorDeps['deliverHidden'];
    send?: DaemonOptions['send'];
  },
): WorkerMonitor {
  return new WorkerMonitor({
    store: projects,
    log: events,
    tasks,
    mail,
    now,
    readScreens: fake
      ? async ids => new Map(ids.map((id): [string, PaneRead] => {
        try {
          return [id, { contents: readFileSync(join(fake, id), 'utf8') }];
        } catch (error) {
          return [id, { error: (error as Error).message }];
        }
      }))
      : (ids, tailLines) => readPanes(defaultRunner, ids, tailLines),
    ...(agentPanes ? { agentsExited: (ids: string[]) => agentPanes.exitedMany(ids) } : {}),
    ...(hidden ? { deliverHidden: hidden } : {}),
    ...(send ? { send: async (sessionId, text) => (await send([{ sessionId, text }]))[0]?.ok === true } : {}),
  }, {
    ...(positiveNumber(process.env.ITERM_MCP_UNREAD_PUSHES) ? { unreadPushes: positiveNumber(process.env.ITERM_MCP_UNREAD_PUSHES) } : {}),
    ...(positiveNumber(process.env.ITERM_MCP_UNREAD_SECS) ? { unreadMs: positiveNumber(process.env.ITERM_MCP_UNREAD_SECS)! * 1000 } : {}),
  });
}

/** An opencode agent takes a pointer as a hidden message; any other agent has none, so it is typed. */
const opencodeHidden: NonNullable<MonitorDeps['deliverHidden']> = async (agent, text, label) => {
  if (!agent.agentSessionId) return false;
  await postOpencodeSynthetic(agent.agentSessionId, text, label);
  return true;
};

/** The idle time of ITERM_MCP_A2A_IDLE_MS in ms (0 never), or undefined if unset or not a number of at least 0. */
export function parseIdleMs(raw: string | undefined): { value?: number; invalid?: boolean } {
  if (raw === undefined || raw.trim() === '') return {};
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? { value: n } : { invalid: true };
}

function resolveIdleMs(option: number | undefined): number {
  if (option !== undefined) return option;
  const raw = process.env.ITERM_MCP_A2A_IDLE_MS;
  const { value, invalid } = parseIdleMs(raw);
  if (invalid) console.error(`[iterm-mcp-a2a] ignoring ITERM_MCP_A2A_IDLE_MS=${JSON.stringify(raw)} (want milliseconds, 0 to never exit); using ${IDLE_MS}`);
  return value ?? IDLE_MS;
}

function positiveNumber(value: string | undefined): number | undefined {
  const n = Number(value);
  return value !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}

function preferredPort(home: string, options: DaemonOptions): { port: number; explicit: boolean } {
  const fromEnv = process.env.ITERM_MCP_A2A_PORT;
  const given = options.port ?? (fromEnv ? Number(fromEnv) : undefined);
  if (given !== undefined) {
    if (!Number.isInteger(given) || given < 0 || given > 65535) throw new Error(`Invalid port: ${options.port ?? fromEnv}`);
    return { port: given, explicit: true };
  }
  try {
    const last = Number(readFileSync(join(home, 'a2a', 'port'), 'utf8').trim());
    if (Number.isInteger(last) && last > 0 && last <= 65535) return { port: last, explicit: false };
  } catch {
    // No earlier daemon: any free port.
  }
  return { port: 0, explicit: false };
}

/** Polls the pane monitor now and then every `intervalMs`, one round at a time. */
function startMonitorPolling(monitor: Pick<WorkerMonitor, 'poll'>, intervalMs: number): NodeJS.Timeout {
  let polling = false;
  const round = async () => {
    if (polling) return;
    polling = true;
    try {
      await monitor.poll();
    } catch {
      // A failed round (iTerm busy, a pane gone) is retried on the next tick.
    } finally {
      polling = false;
    }
  };
  const timer = setInterval(() => void round(), intervalMs);
  timer.unref();
  void round();
  return timer;
}

/** Calls `stop` once `isBusy` has been false for `idleMs`. */
function startIdleWatch(isBusy: () => Promise<boolean>, stop: () => Promise<void>, { idleMs, checkMs, now }: { idleMs: number; checkMs: number; now: () => number }): NodeJS.Timeout {
  let idleSince = now();
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (await isBusy()) idleSince = now();
      else if (now() - idleSince >= idleMs) await stop();
    } catch (error) {
      console.error(`[iterm-mcp-a2a] idle check failed: ${(error as Error).message}`);
    } finally {
      checking = false;
    }
  }, checkMs);
  timer.unref();
  return timer;
}

/** Calls `onChange` at every check where `watch` reports a new build. */
function startBuildWatch(watch: BuildWatch, onChange: () => Promise<void>, checkMs: number): NodeJS.Timeout {
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (watch.changed()) await onChange();
    } catch (error) {
      console.error(`[iterm-mcp-a2a] build check failed: ${(error as Error).message}`);
    } finally {
      checking = false;
    }
  }, checkMs);
  timer.unref();
  return timer;
}

/** Listens on the preferred port, or on any free one if that one is taken and was not asked for explicitly. */
async function listen(server: A2AServer, home: string, options: DaemonOptions): Promise<number> {
  const { port: wanted, explicit } = preferredPort(home, options);
  try {
    return await server.listen(wanted);
  } catch (error) {
    if (explicit || wanted === 0 || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    return server.listen(0);
  }
}

/** Starts the daemon in this process. Throws AlreadyRunningError if another one is up. */
export async function startDaemon(options: DaemonOptions = {}): Promise<Daemon> {
  const home = options.home ?? defaultHome();
  const dir = join(home, 'a2a');
  mkdirSync(dir, { recursive: true });

  if (startedHere.has(home)) throw new AlreadyRunningError(readDaemonInfo(home));
  const existing = readDaemonInfo(home);
  if (existing && existing.pid !== process.pid && pidAlive(existing.pid) && await pingDaemon(existing)) throw new AlreadyRunningError(existing);
  claim(dir);
  startedHere.add(home);

  let gateway: RemoteGateway | undefined;
  let server: A2AServer | undefined;
  let timer: NodeJS.Timeout | undefined;
  let monitorTimer: NodeJS.Timeout | undefined;
  let buildTimer: NodeJS.Timeout | undefined;
  try {
    const projects = new ProjectStore(home);
    const events = new EventLog(home);
    const store = new TaskStore(home);
    gateway = (options.createGateway ?? createRemoteGateway)({ home, ...(options.now ? { now: options.now } : {}) });
    const now = options.now ?? Date.now;
    const mail = new MailBox(home, now);
    const fakeScreens = process.env.ITERM_MCP_TEST_SCREENS;
    const agentPanes = options.agentPanes === false || fakeScreens ? undefined : options.agentPanes ?? new AgentPanes();
    const hidden = options.deliverHidden === false || fakeScreens || !hiddenRemindersEnabled() ? undefined : options.deliverHidden ?? opencodeHidden;
    const service = new TaskService({
      store, projects, events, gateway, mail,
      ...(agentPanes ? { agentExited: (sessionId: string) => agentPanes.exited(sessionId) } : {}),
    });
    const adminToken = randomBytes(24).toString('hex');
    server = createA2AServer({ home, service, gateway, adminToken, pollMs: options.pollMs, holdMs: options.holdMs });

    const port = await listen(server, home, options);

    const info: DaemonInfo = { pid: process.pid, port, startedAt: new Date().toISOString(), adminToken };
    writeFileAtomic(daemonInfoPath(home), JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
    writeFileAtomic(join(dir, 'port'), `${port}\n`, { mode: 0o600 });

    await gateway.resume().catch(error => console.error(`[iterm-mcp-a2a] could not resume followed tasks: ${(error as Error).message}`));

    const liveMembers = options.liveMembers ?? (() => defaultLiveMembers(projects));
    const idleMs = resolveIdleMs(options.idleMs);
    let respawnOnStop = false;
    let stopping: Promise<void> | undefined;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });

    const stop = (): Promise<void> => {
      stopping ??= (async () => {
        if (timer) clearInterval(timer);
        if (monitorTimer) clearInterval(monitorTimer);
        if (buildTimer) clearInterval(buildTimer);
        await gateway!.stop().catch(() => undefined);
        await server!.close();
        if (readDaemonInfo(home)?.pid === process.pid) rmSync(daemonInfoPath(home), { force: true });
        rmSync(join(dir, 'daemon.lock'), { force: true });
        startedHere.delete(home);
        if (respawnOnStop && options.respawn !== false) {
          try {
            (options.respawn ?? spawnDaemon)(home, process.env);
          } catch (error) {
            console.error(`[iterm-mcp-a2a] could not start the new build: ${(error as Error).message}`);
          }
        }
        finish();
      })();
      return stopping;
    };

    if (options.monitor !== false) {
      const monitor = options.monitor ?? defaultMonitor({ projects, events, tasks: store, mail, now, fake: fakeScreens, agentPanes, hidden, send: options.send });
      monitorTimer = startMonitorPolling(monitor, options.monitorPollMs ?? (Number(process.env.ITERM_MCP_EVENT_POLL_MS) || DEFAULT_MONITOR_POLL_MS));
    }

    const isBusy = async () => server!.busy() > 0 || gateway!.following() > 0 || await liveMembers();
    if (idleMs > 0) timer = startIdleWatch(isBusy, stop, { idleMs, checkMs: options.idleCheckMs ?? IDLE_CHECK_MS, now });

    if (options.buildFingerprint !== false) {
      const fingerprint = options.buildFingerprint ?? (() => buildFingerprint(fileURLToPath(new URL('..', import.meta.url))));
      const restartOnNewBuild = async () => {
        if (server!.busy() > 0) return;
        // Panes and followed tasks still need the monitor and the followers: start the new build now, not at the next call.
        const stay = idleMs === 0 || gateway!.following() > 0 || await liveMembers();
        if (server!.busy() > 0 || stopping) return;
        respawnOnStop = stay;
        console.error(`[iterm-mcp-a2a] the build changed on disk, stopping${respawnOnStop ? ' and starting the new one' : ''}`);
        await stop();
      };
      buildTimer = startBuildWatch(new BuildWatch(fingerprint, fingerprint()), restartOnNewBuild, options.buildCheckMs ?? BUILD_CHECK_MS);
    }

    return { info, server, gateway, done, stop };
  } catch (error) {
    if (timer) clearInterval(timer);
    if (monitorTimer) clearInterval(monitorTimer);
    if (buildTimer) clearInterval(buildTimer);
    await gateway?.stop().catch(() => undefined);
    await server?.close().catch(() => undefined);
    rmSync(join(dir, 'daemon.lock'), { force: true });
    startedHere.delete(home);
    throw error;
  }
}

/**
 * A stray rejection (a fire-and-forget call that failed) is logged and the
 * daemon keeps serving. An exception nobody caught leaves it in an unknown
 * state, so it is stopped cleanly (daemon.json and the lock removed): the
 * next task call starts a fresh one. Only messages are logged, never request
 * contents or tokens.
 */
export function guardAgainstCrashes(daemon: Pick<Daemon, 'stop'>, proc: NodeJS.Process = process, exit: (code: number) => void = code => process.exit(code)): void {
  proc.on('unhandledRejection', reason => {
    console.error(`[iterm-mcp-a2a] unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
  proc.on('uncaughtException', error => {
    console.error(`[iterm-mcp-a2a] uncaught exception, stopping: ${error.message}`);
    void daemon.stop().finally(() => exit(1));
  });
}

async function main(): Promise<void> {
  let daemon: Daemon;
  try {
    daemon = await startDaemon();
  } catch (error) {
    if (error instanceof AlreadyRunningError) process.exit(0);
    console.error(`[iterm-mcp-a2a] ${(error as Error).message}`);
    process.exit(1);
  }
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void daemon.stop());
  guardAgainstCrashes(daemon);
  await daemon.done;
  process.exit(0);
}

const entry = process.argv[1];
if (entry) {
  try {
    if (import.meta.url === pathToFileURL(realpathSync(entry)).href) void main();
  } catch {
    // Not run as a script (imported, or the path is gone).
  }
}
