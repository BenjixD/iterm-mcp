import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { escapeAppleScriptLiteral, ownSessionId, retryTransient, typeAndSubmitBody, withSession } from './ItermScript.js';
import ProjectStore, { ProjectSession, slugify } from './ProjectStore.js';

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
  /** Agent command to run. Defaults to $ITERM_MCP_AGENT_COMMAND or "claude". */
  command?: string;
}

export interface LaunchAgentResult {
  sessionId: string;
  label: string;
  workingDirectory: string;
  briefPath?: string;
  /** True if the brief had {{placeholders}} that were filled in for this agent. */
  templated?: boolean;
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
export const FORWARDED_ENV = ['ITERM_MCP_HOME', 'ITERM_MCP_TRACE'] as const;

export default class AgentLauncher {
  private run: RunAppleScript;
  private store: ProjectStore;

  constructor(store: ProjectStore = new ProjectStore(), runner?: RunAppleScript) {
    this.store = store;
    this.run = runner || defaultRunner;
  }

  buildCommandLine(workingDirectory: string, command: string, extraArgs?: string, briefPath?: string, sessionName?: string, addDir?: string, forwardEnv: NodeJS.ProcessEnv = process.env): string {
    const parts = [command];
    // Claude Code's --name sets the title shown in /resume and the terminal.
    if (sessionName && command === 'claude') parts.push(`--name ${shellQuote(sessionName)}`);
    // --add-dir lets the agent read the project folder (team file, briefs)
    // without a permission prompt, though it is outside its repo.
    if (addDir && command === 'claude') parts.push(`--add-dir ${shellQuote(addDir)}`);
    const extra = extraArgs?.trim();
    if (extra) parts.push(extra);
    // --add-dir (and other variadic flags) swallow following positionals, so
    // end option parsing before the brief; skip it if extraArgs already did.
    if (briefPath && command === 'claude' && !(extra && /(^|\s)--$/.test(extra))) parts.push('--');
    if (briefPath) parts.push(`"$(cat ${shellQuote(briefPath)})"`);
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
        return { ok: false as const, sessionId: o.sessionId, label, error: (error as Error).message };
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
    const command = options.command?.trim() || process.env.ITERM_MCP_AGENT_COMMAND || 'claude';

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
    const commandLine = this.buildCommandLine(
      workingDirectory, command, options.extraArgs, briefPath, paneName,
      project ? this.store.projectDir(project.id) : undefined
    );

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
      });
    }

    return { sessionId: options.sessionId, label, workingDirectory, briefPath, ...(templated ? { templated } : {}), commandLine, projectSession };
  }
}
