import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { RunAppleScript, conciseError, defaultRunner, escapeAppleScriptLiteral, ownSessionId, retryTransient, sleep, typeAndSubmitBody, withSession } from '../terminal/ItermScript.js';
import ProjectStore from '../projects/ProjectStore.js';
import type { Project, ProjectSession, ProjectSkill } from '../projects/types.js';
import { slugify } from '../shared/ids.js';
import { dropMemberToken, rotateMemberToken } from '../auth/members.js';
import SessionIO, { detectApprovalPrompt } from '../terminal/SessionIO.js';
import {
  AgentKind, DEFAULT_AGENT_COMMAND, agentKindOf, allowedOpencodeModel, choosesModel, claudeModelName, opencodeModelRef, orchestratorAgent, resolveWorkerModel,
} from './AgentKind.js';
import { createOpencodeSession, deleteOpencodeSession, listOpencodeModels, newOpencodeSessionId } from './opencodeApi.js';
import { paneRunsAgent } from './opencodeCaller.js';
import { CLAUDE_UI_PATTERN, contentLines, detectUi, hasAgentReply, readPane } from '../terminal/PaneState.js';

export interface LaunchAgentOptions {
  sessionId: string;
  workingDirectory: string;
  /**
   * Starting context for the agent. Written to a brief file. opencode and other
   * commands get it as their initial prompt; Claude Code is told to read the
   * file once its input box is ready.
   */
  prompt?: string;
  /**
   * An existing file to use as the brief instead of `prompt`, e.g. one brief
   * shared by several agents. Used as is, unless it has {{placeholders}}: then
   * a copy filled in for this pane is written and used instead.
   */
  promptFile?: string;
  /** Short name for the pane / task (e.g. "api-auth"). */
  label?: string;
  /** What this agent is responsible for; listed in the project's team file. */
  role?: string;
  /** What this agent can do, for its Agent Card; saved on the project member. */
  skills?: ProjectSkill[];
  projectId?: string;
  /** Extra CLI flags, e.g. "--permission-mode acceptEdits". */
  extraArgs?: string;
  /**
   * Model for the agent, e.g. "claude-sonnet-5-5" or, for opencode,
   * "provider/model". Defaults to $ITERM_MCP_WORKER_MODEL, then Claude Sonnet
   * 5.5. "default" leaves it to the agent CLI.
   */
  model?: string;
  /**
   * Agent command to run. Defaults to $ITERM_MCP_AGENT_COMMAND, then to the
   * agent this server runs under (claude or opencode), then to "claude".
   */
  command?: string;
}

/** The command a new agent runs: explicit, then env override, then the orchestrator's own CLI. */
export function resolveAgentCommand(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
  detect: () => AgentKind | undefined = orchestratorAgent,
): string {
  return explicit?.trim()
    || env.ITERM_MCP_AGENT_COMMAND?.trim()
    || DEFAULT_AGENT_COMMAND[detect() ?? 'claude'];
}

export interface LaunchAgentResult {
  sessionId: string;
  label: string;
  workingDirectory: string;
  briefPath?: string;
  /** The opencode session id the agent was started with (--session). */
  agentSessionId?: string;
  /** The model the agent was started with, if this launcher chose one. */
  model?: string;
  /** Something that didn't go as asked but didn't stop the launch. */
  warning?: string;
  /** True if the brief had {{placeholders}} that were filled in for this agent. */
  templated?: boolean;
  /** The brief is typed into the agent once its input box is ready, not passed on the command line. */
  briefDelivery?: 'when-ready';
  /** opencode: true once the agent was seen taking its brief. */
  briefSubmitted?: boolean;
  /**
   * The agent started but can't work: its model is unavailable in its
   * directory, or its brief is sitting unsent. launch_agents reports it as
   * not ok, with this reason.
   */
  problem?: { state: 'model-unavailable' | 'unsent'; reason: string };
  commandLine: string;
  projectSession?: ProjectSession;
}

interface RelaunchAgentOptions {
  sessionId: string;
  /** Defaults to the project the pane is registered in. */
  projectId?: string;
  model?: string;
  extraArgs?: string;
  command?: string;
  /** Only needed for a pane that isn't registered in a project, or to override. */
  workingDirectory?: string;
  promptFile?: string;
  label?: string;
  role?: string;
  /** Only to change the skills. */
  skills?: ProjectSkill[];
}

interface RelaunchAgentResult extends LaunchAgentResult {
  /** An agent was running in the pane and was quit first. */
  quitPrevious: boolean;
  /** The old opencode session, deleted because it never got a reply. */
  removedAgentSessionId?: string;
}

const BRIEF_PLACEHOLDERS = ['label', 'role', 'sessionId', 'projectId', 'projectName', 'workingDirectory', 'teamFile'] as const;

/**
 * Fills {{label}}, {{role}}, {{sessionId}}, {{projectId}}, {{projectName}},
 * {{workingDirectory}} and {{teamFile}} in a brief. Unknown {{names}} are an error, so a typo
 * isn't passed to the agent as literal text. Returns null if the brief has
 * no placeholders.
 */
export function renderBrief(template: string, values: Record<(typeof BRIEF_PLACEHOLDERS)[number], string>): string | null {
  // A fresh regex each time: a shared global regex keeps lastIndex between
  // calls, which made matchAll skip the first placeholder.
  const pattern = () => /\{\{\s*([A-Za-z]+)\s*\}\}/g;
  const names = [...template.matchAll(pattern())].map(m => m[1]);
  if (names.length === 0) return null;
  const unknown = names.filter(n => !(BRIEF_PLACEHOLDERS as readonly string[]).includes(n));
  if (unknown.length) {
    throw new Error(`Unknown placeholder(s) in brief: ${[...new Set(unknown)].map(n => `{{${n}}}`).join(', ')}. Supported: ${BRIEF_PLACEHOLDERS.map(n => `{{${n}}}`).join(', ')}`);
  }
  return template.replace(pattern(), (_, name: (typeof BRIEF_PLACEHOLDERS)[number]) => values[name]);
}

/** Quotes a value for POSIX shells (bash, zsh). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * Environment variables passed on to launched agents, so their copy of this
 * server uses the same project registry and trace file as the launcher.
 */
const FORWARDED_ENV = ['ITERM_MCP_HOME', 'ITERM_MCP_TRACE', 'ITERM_MCP_WORKER_MODEL'] as const;

/**
 * Is the pane at Claude Code's empty input box, ready to take a message? False
 * while a trust or permission dialog is up, or before Claude has started.
 */
export function claudeReadyForInput(screen: string): boolean {
  return !detectApprovalPrompt(screen) && CLAUDE_UI_PATTERN.test(screen.split('\n').slice(-12).join('\n'));
}

/**
 * Lines read from the bottom of a pane while a new agent starts: enough for
 * opencode's screen, or for Claude's input box and the dialogs above it, not
 * the whole scrollback.
 */
const START_TAIL_LINES = 200;
const READY_TAIL_LINES = 100;

/** Message typed into a new agent to hand it its brief. */
export function briefMessage(briefPath: string): string {
  return `Your starting brief is in ${briefPath}. Read it now and follow it.`;
}

interface BriefDeliveryOptions {
  /** Give up after this long (a person may take a while to answer a trust prompt). */
  timeoutMs?: number;
  pollMs?: number;
  /** The input box must look ready for this long before typing, so late dialogs are caught. */
  stableMs?: number;
  /** Claude: how long launch watches for the brief to go in before reporting it unsent (default 20 s, or timeoutMs if smaller). */
  claudeStartMs?: number;
  /** opencode: how long to watch for the brief to be taken (default 45 s, or timeoutMs if smaller). */
  submitTimeoutMs?: number;
  /** opencode: a brief left in the input box this long is reported as unsent (default 8 s). */
  unsentMs?: number;
  /** relaunch: how long each Ctrl-C gets to quit the old agent (default 2.5 s). */
  quitWaitMs?: number;
}

/** What the launcher asks of opencode's service and the OS; replaceable in tests. */
interface OpencodeOps {
  createSession: typeof createOpencodeSession;
  listModels: typeof listOpencodeModels;
  deleteSession: typeof deleteOpencodeSession;
  /** Is an agent process running in the pane? Undefined if it can't tell. */
  agentRunning: typeof paneRunsAgent;
}

/** One launch_agents entry's outcome: started, or why not. `launched` marks an agent that did start but can't work. */
export type LaunchOutcome =
  | { ok: true; result: LaunchAgentResult }
  | { ok: false; sessionId: string; label?: string; error: string; state?: string; launched?: true };

type StartCheck =
  | { submitted: true }
  | { submitted: false; problem?: LaunchAgentResult['problem']; note?: string };

export default class AgentLauncher {
  private run: RunAppleScript;
  private store: ProjectStore;
  private io: SessionIO;
  private delivery: BriefDeliveryOptions;
  private opencode: OpencodeOps;
  /** Brief deliveries of the Claude agents started by this launcher, by pane (kept once done); callers and tests can wait for them. */
  readonly deliveries = new Map<string, Promise<boolean>>();

  /** The pending brief delivery of a Claude agent started by this launcher: true once typed. */
  briefDelivery(sessionId: string): Promise<boolean> | undefined {
    return this.deliveries.get(sessionId);
  }

  constructor(
    store: ProjectStore = new ProjectStore(),
    runner?: RunAppleScript,
    delivery: BriefDeliveryOptions = {},
    opencode: Partial<OpencodeOps> = {},
  ) {
    this.store = store;
    this.run = runner || defaultRunner;
    this.io = new SessionIO(runner);
    this.delivery = delivery;
    this.opencode = { createSession: createOpencodeSession, listModels: listOpencodeModels, deleteSession: deleteOpencodeSession, agentRunning: paneRunsAgent, ...opencode };
  }

  /**
   * Watches a freshly started opencode agent until it takes its brief. Spots
   * a model opencode shows as unavailable, and a brief left sitting in the
   * input box, so neither is reported as a good launch.
   */
  async checkOpencodeStart(sessionId: string): Promise<StartCheck> {
    const timeoutMs = Math.min(this.delivery.submitTimeoutMs ?? 45_000, this.delivery.timeoutMs ?? Infinity);
    const pollMs = this.delivery.pollMs ?? 500;
    const unsentMs = this.delivery.unsentMs ?? 8_000;
    const start = Date.now();
    let unsentSince: number | undefined;
    let last: ReturnType<typeof readPane> | undefined;
    while (Date.now() - start < timeoutMs) {
      await sleep(pollMs);
      let screen: string;
      try {
        screen = await this.io.readContents(sessionId, START_TAIL_LINES);
      } catch {
        return { submitted: false, note: 'The pane could not be read.' };
      }
      const reading = readPane(screen, detectApprovalPrompt(screen) !== null);
      last = reading;
      if (reading.ui !== 'opencode') continue;
      if (reading.state === 'model-unavailable') return { submitted: false, problem: { state: 'model-unavailable', reason: reading.reason! } };
      if (reading.state === 'unsent') {
        unsentSince ??= Date.now();
        if (Date.now() - unsentSince >= unsentMs) return { submitted: false, problem: { state: 'unsent', reason: reading.reason! } };
        continue;
      }
      unsentSince = undefined;
      // Working, waiting on a permission, or showing the brief as sent.
      if (reading.state !== 'starting' || reading.content.some(l => /^\s*┃/.test(l))) return { submitted: true };
    }
    if (last?.state === 'unsent') return { submitted: false, problem: { state: 'unsent', reason: last.reason! } };
    return { submitted: false, note: last?.ui ? 'opencode started, but it was not seen taking its brief yet.' : 'opencode was not seen starting.' };
  }

  /**
   * Watches a freshly started Claude for a short while after launch, so a brief
   * that is not going in is not reported as a good launch. The brief itself is
   * typed by deliverBrief, which keeps waiting after this returns. A trust or
   * permission prompt is a note (the brief follows once someone answers it); a
   * pane that shows neither the input box nor a prompt we know is `unsent`.
   */
  private async checkClaudeStart(sessionId: string, delivered: Promise<boolean>): Promise<StartCheck> {
    const timeoutMs = Math.min(this.delivery.claudeStartMs ?? 20_000, this.delivery.timeoutMs ?? Infinity);
    const pollMs = this.delivery.pollMs ?? 1_000;
    let result: boolean | undefined;
    void delivered.then(r => { result = r; });
    const start = Date.now();
    let screen = '';
    while (Date.now() - start < timeoutMs) {
      await sleep(pollMs);
      if (result !== undefined) return result ? { submitted: true } : { submitted: false, problem: { state: 'unsent', reason: 'The brief could not be typed: the pane is gone or the agent never reached its input box.' } };
      try {
        screen = await this.io.readContents(sessionId, READY_TAIL_LINES);
      } catch {
        return { submitted: false, note: 'The pane could not be read.' };
      }
      const prompt = detectApprovalPrompt(screen);
      if (prompt) {
        const lines = prompt.split('\n').filter(l => l.trim());
        const first = lines.find(l => /\?|trust|permission|proceed/i.test(l)) ?? lines[0] ?? 'a prompt';
        return { submitted: false, note: `Claude is waiting on a prompt in the pane ("${first.trim().slice(0, 80)}"). The user has to answer it there; the brief is typed once the input box is ready.` };
      }
    }
    if (result === true) return { submitted: true };
    return { submitted: false, problem: { state: 'unsent', reason: `Claude showed neither its input box nor a prompt it knows within ${Math.round(timeoutMs / 1000)} s, so its brief has not been typed. Read the pane: an unrecognised dialog may be waiting for an answer (the brief is typed automatically once the input box shows).` } };
  }

  /**
   * Types the brief into a freshly started Claude once its input box is ready.
   * Passing the brief on the command line fired it before Claude had cleared
   * its trust / permission dialogs, and it was lost. Resolves true if sent.
   */
  private async deliverBrief(sessionId: string, briefPath: string): Promise<boolean> {
    const timeoutMs = this.delivery.timeoutMs ?? 15 * 60_000;
    const pollMs = this.delivery.pollMs ?? 1_000;
    const stableMs = this.delivery.stableMs ?? 2_000;
    const start = Date.now();
    let readySince: number | undefined;
    while (Date.now() - start < timeoutMs) {
      await sleep(pollMs);
      let screen: string;
      try {
        screen = await this.io.readContents(sessionId, READY_TAIL_LINES);
      } catch {
        return false; // pane gone
      }
      if (!claudeReadyForInput(screen)) { readySince = undefined; continue; }
      readySince ??= Date.now();
      if (Date.now() - readySince < stableMs) continue;
      const [result] = await this.io.send([{ sessionId, text: briefMessage(briefPath) }], { verify: false });
      return result.ok;
    }
    return false;
  }

  buildCommandLine(workingDirectory: string, command: string, extraArgs?: string, briefPath?: string, sessionName?: string, addDir?: string, forwardEnv: NodeJS.ProcessEnv = process.env, agentSessionId?: string, model?: string): string {
    const kind = agentKindOf(command);
    const parts = [command];
    // opencode gets its model through the session it opens (see launch).
    if (model && kind === 'claude' && !choosesModel(extraArgs)) parts.push(`--model ${shellQuote(claudeModelName(model))}`);
    // A session id chosen here lets the shared server tell which pane an
    // opencode worker's calls come from (see OpencodeCaller).
    if (agentSessionId && kind === 'opencode') parts.push(`--session ${shellQuote(agentSessionId)}`);
    // Claude Code's --name sets the title shown in /resume and the terminal.
    if (sessionName && kind === 'claude') parts.push(`--name ${shellQuote(sessionName)}`);
    // --add-dir lets the agent read the project folder (team file, briefs)
    // without a permission prompt, though it is outside its repo.
    if (addDir && kind === 'claude') parts.push(`--add-dir ${shellQuote(addDir)}`);
    const extra = extraArgs?.trim();
    if (extra) parts.push(extra);
    // --add-dir (and other variadic flags) swallow following positionals, so
    // end option parsing before the brief; skip it if extraArgs already did.
    if (briefPath && kind === 'claude' && !(extra && /(^|\s)--$/.test(extra))) parts.push('--');
    // opencode's positional argument is a directory; the prompt is a flag.
    if (briefPath && kind === 'opencode') parts.push(`--prompt "$(cat ${shellQuote(briefPath)})"`);
    else if (briefPath) parts.push(`"$(cat ${shellQuote(briefPath)})"`);
    // New panes start from iTerm's login shell, not this process, so pass on
    // the settings that must match across the team (registry, trace file).
    const env = FORWARDED_ENV
      .filter(name => forwardEnv[name])
      .map(name => `${name}=${shellQuote(forwardEnv[name]!)}`);
    return `cd ${shellQuote(workingDirectory)} && ${[...env, ...parts].join(' ')}`;
  }

  private labelFor(options: LaunchAgentOptions, workingDirectory?: string): string {
    const dir = workingDirectory ?? resolve(expandHome(options.workingDirectory || '.'));
    return options.label?.trim() || slugify(dir.split('/').pop() || 'agent');
  }

  /**
   * Launches several agents concurrently. Each entry succeeds or fails on its
   * own. Duplicate sessions or labels (within a project) in one batch are
   * rejected up front, since they would race on the same pane or brief file.
   */
  async launchMany(list: LaunchAgentOptions[]): Promise<LaunchOutcome[]> {
    if (!Array.isArray(list) || list.length === 0) throw new Error('agents must be a non-empty array');

    const sessionCount = new Map<string, number>();
    const labelCount = new Map<string, number>();
    const labelKey = (o: LaunchAgentOptions) => `${o.projectId ?? ''}\u0000${slugify(this.labelFor(o))}`;
    for (const o of list) {
      sessionCount.set(o.sessionId, (sessionCount.get(o.sessionId) ?? 0) + 1);
      labelCount.set(labelKey(o), (labelCount.get(labelKey(o)) ?? 0) + 1);
    }

    // Agents in the same directory share one `opencode models` run.
    const modelsByDirectory = new Map<string, Promise<string[]>>();
    const listModels = (directory: string) => {
      if (!modelsByDirectory.has(directory)) modelsByDirectory.set(directory, this.opencode.listModels(directory));
      return modelsByDirectory.get(directory)!;
    };

    return Promise.all(list.map(async o => {
      const label = this.labelFor(o);
      if ((sessionCount.get(o.sessionId) ?? 0) > 1) {
        return { ok: false as const, sessionId: o.sessionId, label, error: 'The same sessionId appears more than once in this batch' };
      }
      if ((labelCount.get(labelKey(o)) ?? 0) > 1) {
        return { ok: false as const, sessionId: o.sessionId, label, error: `The label "${label}" appears more than once in this batch for the same project` };
      }
      try {
        const result = await this.launch(o, listModels);
        // Started, but it can't work: not a success.
        if (result.problem) return { ok: false as const, sessionId: o.sessionId, label: result.label, state: result.problem.state, launched: true as const, error: result.problem.reason };
        return { ok: true as const, result };
      } catch (error) {
        return { ok: false as const, sessionId: o.sessionId, label, error: conciseError(error) };
      }
    }));
  }

  /**
   * Quits the agent running in a pane (Ctrl-C until its UI is gone) and waits
   * for the shell. Resolves true once no agent UI shows.
   */
  private async quitAgent(sessionId: string, opts: { waitMs?: number; pollMs?: number } = {}): Promise<boolean> {
    const attempts = 4;
    const waitMs = opts.waitMs ?? 2_500;
    const pollMs = opts.pollMs ?? 250;
    for (let i = 0; i <= attempts; i++) {
      const start = Date.now();
      do {
        // Claude Code leaves its last screen behind when it quits, so ask the
        // OS first and go by the screen only if that can't tell.
        const running = await this.opencode.agentRunning(sessionId).catch(() => undefined);
        if (running === false) return true;
        if (running === undefined) {
          const screen = await this.io.readContents(sessionId);
          if (!detectUi(screen) && !detectApprovalPrompt(screen)) return true;
        }
        if (i === 0) break; // nothing sent yet
        await sleep(pollMs);
      } while (Date.now() - start < waitMs);
      if (i === attempts) break;
      await retryTransient(() => this.run(withSession(sessionId, 'write text (ASCII character 3) newline NO')));
    }
    return false;
  }

  /**
   * Restarts the agent in a pane with the same label, role, brief, working
   * directory and project, optionally on another model or with other flags.
   * The old agent is quit first. An opencode session that never got a reply
   * (a failed start) is deleted, so it doesn't linger as a tab.
   */
  async relaunch(options: RelaunchAgentOptions): Promise<RelaunchAgentResult> {
    if (!options.sessionId) throw new Error('sessionId is required');
    const project = options.projectId ? this.store.requireProject(options.projectId) : this.store.findSession(options.sessionId)?.project;
    const entry = project?.sessions.find(s => s.sessionId === options.sessionId);
    if (options.projectId && !entry) throw new Error(`Session ${options.sessionId} is not in project ${options.projectId}.`);
    const workingDirectory = options.workingDirectory ?? entry?.workingDirectory;
    if (!workingDirectory) throw new Error(`Session ${options.sessionId} is not registered in a project, so pass workingDirectory (and promptFile, label, role) to relaunch it.`);

    const before = await this.io.readContents(options.sessionId);
    const ui = detectUi(before);
    const neverReplied = ui ? !hasAgentReply(contentLines(before, ui), ui) : false;
    const running = await this.opencode.agentRunning(options.sessionId).catch(() => undefined);
    if (running ?? Boolean(ui || detectApprovalPrompt(before))) {
      if (!(await this.quitAgent(options.sessionId, { waitMs: this.delivery.quitWaitMs, pollMs: this.delivery.pollMs }))) {
        throw new Error(`Could not quit the agent in ${options.sessionId}: it still shows its UI after several Ctrl-C. Read the pane.`);
      }
    }

    const oldAgentSessionId = this.store.agentSessionIdOf(options.sessionId);
    let removedOldSession = false;
    if (oldAgentSessionId && neverReplied) {
      try {
        await this.opencode.deleteSession(oldAgentSessionId);
        removedOldSession = true;
      } catch {
        // Cosmetic: a leftover tab.
      }
    }

    const promptFile = options.promptFile ?? entry?.briefPath;
    const result = await this.launch({
      sessionId: options.sessionId,
      workingDirectory,
      ...(promptFile ? { promptFile } : {}),
      label: options.label ?? entry?.label,
      role: options.role ?? entry?.role,
      skills: options.skills ?? entry?.skills,
      projectId: project?.id,
      extraArgs: options.extraArgs,
      model: options.model,
      command: options.command,
    });
    if (project && entry && entry.label !== result.label) dropMemberToken(project.id, entry.label, this.store.home);
    return { ...result, quitPrevious: Boolean(running ?? ui), ...(removedOldSession ? { removedAgentSessionId: oldAgentSessionId } : {}) };
  }

  /**
   * The brief file for an agent: `promptFile` as is, unless it has
   * {{placeholders}}, or `prompt` written to a file; none if neither was given.
   */
  private prepareBrief(options: LaunchAgentOptions, label: string, project: Project | undefined, workingDirectory: string): { briefPath?: string; templated: boolean } {
    const hasPrompt = Boolean(options.prompt && options.prompt.trim());
    if (hasPrompt && options.promptFile) throw new Error('Pass prompt or promptFile, not both');

    let briefPath: string | undefined;
    let template: string | undefined;
    if (options.promptFile) {
      const sharedPath = resolve(expandHome(options.promptFile));
      if (!existsSync(sharedPath) || !statSync(sharedPath).isFile()) {
        throw new Error(`promptFile does not exist or is not a file: ${sharedPath}`);
      }
      template = readFileSync(sharedPath, 'utf8');
      briefPath = sharedPath; // used as is, unless it has placeholders
    } else if (hasPrompt) {
      template = options.prompt!;
    }

    let templated = false;
    if (template !== undefined) {
      const rendered = renderBrief(template, {
        label,
        role: options.role?.trim() ?? '',
        sessionId: options.sessionId,
        projectId: project?.id ?? '',
        teamFile: project ? this.store.teamFilePath(project.id) : '',
        projectName: project?.name ?? '',
        workingDirectory,
      });
      templated = rendered !== null;
      if (rendered !== null || !options.promptFile) {
        const dir = project
          ? join(this.store.projectDir(project.id), 'briefs')
          : join(this.store.home, 'briefs');
        mkdirSync(dir, { recursive: true });
        // One file per pane. Naming by label alone let two launches with the
        // same (or the same default) label overwrite each other's brief before
        // the shell read it, so an agent could start with another's brief.
        briefPath = join(dir, `${slugify(label)}--${slugify(options.sessionId).slice(0, 12)}.md`);
        const text = rendered ?? template;
        writeFileSync(briefPath, text.endsWith('\n') ? text : text + '\n');
      }
    }

    return { briefPath, templated };
  }

  /**
   * Starts an agent (Claude Code by default) in an existing iTerm session, with
   * an optional starting brief, and optionally registers it in a project.
   */
  async launch(options: LaunchAgentOptions, listModels: OpencodeOps['listModels'] = this.opencode.listModels): Promise<LaunchAgentResult> {
    if (!options.sessionId) throw new Error('sessionId is required');
    if (!options.workingDirectory) throw new Error('workingDirectory is required');
    if (options.sessionId === ownSessionId()) {
      throw new Error('Refusing to launch an agent in the session this MCP server is running in (your own pane). Pick another pane.');
    }

    const workingDirectory = resolve(expandHome(options.workingDirectory));
    if (!existsSync(workingDirectory) || !statSync(workingDirectory).isDirectory()) {
      throw new Error(`workingDirectory does not exist or is not a directory: ${workingDirectory}`);
    }

    const project = options.projectId ? this.store.requireProject(options.projectId) : undefined;
    const label = this.labelFor(options, workingDirectory);
    // Briefs are named after the label, so labels must be unique in a project.
    const clash = project?.sessions.find(s => slugify(s.label) === slugify(label) && s.sessionId !== options.sessionId);
    if (clash) {
      throw new Error(`Label "${label}" is already used in project ${project!.id} by session ${clash.sessionId}. Pick another label.`);
    }
    const command = resolveAgentCommand(options.command);

    const { briefPath, templated } = this.prepareBrief(options, label, project, workingDirectory);

    const paneName = project ? `${project.name} · ${label}` : label;
    // For claude the brief is typed once the session is ready (see deliverBrief);
    // other commands, opencode included, get it on the command line.
    const kind = agentKindOf(command);
    const deferBrief = Boolean(briefPath) && kind === 'claude';
    const agentSessionId = kind === 'opencode' ? newOpencodeSessionId() : undefined;

    // Only known agent CLIs get a model, and not if extraArgs already sets one.
    let model = kind && !choosesModel(options.extraArgs) ? resolveWorkerModel(options.model) : undefined;
    let warning: string | undefined;
    if (model && kind === 'opencode') {
      // Fail before starting anything if the model can't be used here.
      let available: string[] = [];
      try {
        available = await listModels(workingDirectory);
      } catch {
        // Can't tell; let opencode decide.
      }
      if (available.length) ({ model, warning } = allowedOpencodeModel(model, available, workingDirectory));
      try {
        await this.opencode.createSession(agentSessionId!, workingDirectory, opencodeModelRef(model));
      } catch (error) {
        warning = `${warning ? warning + ' ' : ''}Could not set the model to ${model} (${(error as Error).message.split('\n')[0]}), so the agent uses opencode's default model.`;
        model = undefined;
      }
    }

    const commandLine = this.buildCommandLine(
      workingDirectory, command, options.extraArgs, deferBrief ? undefined : briefPath, paneName,
      project ? this.store.projectDir(project.id) : undefined, process.env, agentSessionId, model
    );

    // Recorded before the agent starts, so its first call is already traceable.
    if (agentSessionId) {
      this.store.recordAgent({ agentSessionId, sessionId: options.sessionId, label, projectId: project?.id });
    }

    // Name the pane, then type the command. No waiting: the agent is interactive.
    await retryTransient(() => this.run(withSession(options.sessionId, `set name to "${escapeAppleScriptLiteral(paneName)}"
    ${typeAndSubmitBody(`"${escapeAppleScriptLiteral(commandLine)}"`)}`)));

    let projectSession: ProjectSession | undefined;
    if (project) {
      projectSession = this.store.addSession(project.id, {
        sessionId: options.sessionId,
        label,
        kind: 'agent',
        workingDirectory,
        briefPath,
        role: options.role?.trim() || undefined,
        skills: options.skills,
        agentSessionId,
      });
      rotateMemberToken(project.id, label, this.store.home);
    }

    let delivery: Promise<boolean> | undefined;
    if (deferBrief) {
      delivery = this.deliverBrief(options.sessionId, briefPath!).catch(() => false);
      this.deliveries.set(options.sessionId, delivery);
    }

    // opencode takes the brief on its command line, Claude has it typed in; check that it went in.
    let briefSubmitted: boolean | undefined;
    let problem: LaunchAgentResult['problem'];
    if (delivery) {
      const check = await this.checkClaudeStart(options.sessionId, delivery);
      briefSubmitted = check.submitted;
      if (!check.submitted) {
        problem = check.problem;
        if (!problem && check.note) warning = `${warning ? warning + ' ' : ''}${check.note}`;
      }
    } else if (kind === 'opencode' && briefPath) {
      const check = await this.checkOpencodeStart(options.sessionId);
      briefSubmitted = check.submitted;
      if (!check.submitted) {
        problem = check.problem;
        if (!problem && check.note) warning = `${warning ? warning + ' ' : ''}${check.note} Check the pane.`;
      }
    }

    return { sessionId: options.sessionId, label, workingDirectory, briefPath, ...(agentSessionId ? { agentSessionId } : {}), ...(model ? { model } : {}), ...(warning ? { warning } : {}), ...(deferBrief ? { briefDelivery: 'when-ready' as const } : {}), ...(briefSubmitted !== undefined ? { briefSubmitted } : {}), ...(problem ? { problem } : {}), ...(templated ? { templated } : {}), commandLine, projectSession };
  }
}
