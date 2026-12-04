import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { conciseError, escapeAppleScriptLiteral, ownSessionId, retryTransient, typeAndSubmitBody, withSession } from './ItermScript.js';
import ProjectStore, { ProjectSession, slugify } from './ProjectStore.js';
import SessionIO, { detectApprovalPrompt } from './SessionIO.js';
import {
  AgentKind, DEFAULT_AGENT_COMMAND, agentKindOf, choosesModel, claudeModelName, opencodeModelRef, orchestratorAgent, resolveWorkerModel,
} from './AgentKind.js';
import { createOpencodeSession, newOpencodeSessionId } from './OpencodeCaller.js';

const execFilePromise = promisify(execFile);

type RunAppleScript = (script: string) => Promise<string>;

const defaultRunner: RunAppleScript = async (script: string) => {
  const { stdout } = await execFilePromise('/usr/bin/osascript', ['-e', script]);
  return stdout;
};

export interface LaunchAgentOptions {
  sessionId: string;
  workingDirectory: string;
  /** Starting context for the agent. Written to a brief file and passed as the initial prompt. */
  prompt?: string;
  /**
   * An existing file to use as the brief instead of `prompt`, e.g. one brief
   * shared by several agents. Used as is; not copied.
   */
  promptFile?: string;
  /** Short name for the pane / task (e.g. "api-auth"). */
  label?: string;
  /** What this agent is responsible for; listed in the project's team file. */
  role?: string;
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
  commandLine: string;
  projectSession?: ProjectSession;
}

export const BRIEF_PLACEHOLDERS = ['label', 'role', 'sessionId', 'projectId', 'projectName', 'workingDirectory', 'teamFile'] as const;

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

export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

/**
 * Starts an agent (Claude Code by default) in an existing iTerm session, with
 * an optional starting brief, and optionally registers it in a project.
 */
/**
 * Environment variables passed on to launched agents, so their copy of this
 * server uses the same project registry and trace file as the launcher.
 */
export const FORWARDED_ENV = ['ITERM_MCP_HOME', 'ITERM_MCP_TRACE', 'ITERM_MCP_WORKER_MODEL'] as const;

/** Footer / banner text that only a running Claude Code input box shows (a shell prompt never does). */
const CLAUDE_READY_PATTERN = /\? for shortcuts|shift\+tab to cycle|esc to interrupt|accept edits on|plan mode on|auto mode on|bypass permissions on/i;

/**
 * Is the pane at Claude Code's empty input box, ready to take a message? False
 * while a trust or permission dialog is up, or before Claude has started.
 */
export function claudeReadyForInput(screen: string): boolean {
  return !detectApprovalPrompt(screen) && CLAUDE_READY_PATTERN.test(screen.split('\n').slice(-12).join('\n'));
}

/** Message typed into a new agent to hand it its brief. */
export function briefMessage(briefPath: string): string {
  return `Your starting brief is in ${briefPath}. Read it now and follow it.`;
}

export interface BriefDeliveryOptions {
  /** Give up after this long (a person may take a while to answer a trust prompt). */
  timeoutMs?: number;
  pollMs?: number;
  /** The input box must look ready for this long before typing, so late dialogs are caught. */
  stableMs?: number;
}

export default class AgentLauncher {
  private run: RunAppleScript;
  private store: ProjectStore;
  private io: SessionIO;
  private delivery: BriefDeliveryOptions;
  private createOpencodeSession: typeof createOpencodeSession;
  /** Pending brief deliveries, so callers (and tests) can wait for them. */
  readonly pendingDeliveries = new Set<Promise<boolean>>();

  constructor(
    store: ProjectStore = new ProjectStore(),
    runner?: RunAppleScript,
    delivery: BriefDeliveryOptions = {},
    opencodeSessions: typeof createOpencodeSession = createOpencodeSession,
  ) {
    this.store = store;
    this.run = runner || defaultRunner;
    this.io = new SessionIO(runner);
    this.delivery = delivery;
    this.createOpencodeSession = opencodeSessions;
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
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    const start = Date.now();
    let readySince: number | undefined;
    while (Date.now() - start < timeoutMs) {
      await sleep(pollMs);
      let screen: string;
      try {
        screen = await this.io.readContents(sessionId);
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
  async launchMany(list: LaunchAgentOptions[]): Promise<Array<{ ok: true; result: LaunchAgentResult } | { ok: false; sessionId: string; label?: string; error: string }>> {
    if (!Array.isArray(list) || list.length === 0) throw new Error('agents must be a non-empty array');

    const sessionCount = new Map<string, number>();
    const labelCount = new Map<string, number>();
    const labelKey = (o: LaunchAgentOptions) => `${o.projectId ?? ''}\u0000${slugify(this.labelFor(o))}`;
    for (const o of list) {
      sessionCount.set(o.sessionId, (sessionCount.get(o.sessionId) ?? 0) + 1);
      labelCount.set(labelKey(o), (labelCount.get(labelKey(o)) ?? 0) + 1);
    }

    return Promise.all(list.map(async o => {
      const label = this.labelFor(o);
      if ((sessionCount.get(o.sessionId) ?? 0) > 1) {
        return { ok: false as const, sessionId: o.sessionId, label, error: 'The same sessionId appears more than once in this batch' };
      }
      if ((labelCount.get(labelKey(o)) ?? 0) > 1) {
        return { ok: false as const, sessionId: o.sessionId, label, error: `The label "${label}" appears more than once in this batch for the same project` };
      }
      try {
        return { ok: true as const, result: await this.launch(o) };
      } catch (error) {
        return { ok: false as const, sessionId: o.sessionId, label, error: conciseError(error) };
      }
    }));
  }

  async launch(options: LaunchAgentOptions): Promise<LaunchAgentResult> {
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
      try {
        await this.createOpencodeSession(agentSessionId!, workingDirectory, opencodeModelRef(model));
      } catch (error) {
        warning = `Could not set the model to ${model} (${(error as Error).message.split('\n')[0]}), so the agent uses opencode's default model.`;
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
        agentSessionId,
      });
    }

    if (deferBrief) {
      const p = this.deliverBrief(options.sessionId, briefPath!).catch(() => false);
      this.pendingDeliveries.add(p);
      void p.finally(() => this.pendingDeliveries.delete(p));
    }

    return { sessionId: options.sessionId, label, workingDirectory, briefPath, ...(agentSessionId ? { agentSessionId } : {}), ...(model ? { model } : {}), ...(warning ? { warning } : {}), ...(deferBrief ? { briefDelivery: 'when-ready' as const } : {}), ...(templated ? { templated } : {}), commandLine, projectSession };
  }
}
