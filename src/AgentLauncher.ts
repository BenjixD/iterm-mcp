import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { escapeAppleScriptLiteral, ownSessionId, withSession } from './ItermScript.js';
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
  /** Short name for the pane / task (e.g. "api-auth"). */
  label?: string;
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
  commandLine: string;
  projectSession?: ProjectSession;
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
export default class AgentLauncher {
  private run: RunAppleScript;
  private store: ProjectStore;

  constructor(store: ProjectStore = new ProjectStore(), runner?: RunAppleScript) {
    this.store = store;
    this.run = runner || defaultRunner;
  }

  buildCommandLine(workingDirectory: string, command: string, extraArgs?: string, briefPath?: string, sessionName?: string): string {
    const parts = [command];
    // Claude Code's --name sets the title shown in /resume and the terminal.
    if (sessionName && command === 'claude') parts.push(`--name ${shellQuote(sessionName)}`);
    if (extraArgs && extraArgs.trim()) parts.push(extraArgs.trim());
    if (briefPath) parts.push(`"$(cat ${shellQuote(briefPath)})"`);
    return `cd ${shellQuote(workingDirectory)} && ${parts.join(' ')}`;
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
    const label = (options.label?.trim()) || slugify(workingDirectory.split('/').pop() || 'agent');
    const command = options.command?.trim() || process.env.ITERM_MCP_AGENT_COMMAND || 'claude';

    let briefPath: string | undefined;
    if (options.prompt && options.prompt.trim()) {
      const dir = project
        ? join(this.store.projectDir(project.id), 'briefs')
        : join(this.store.home, 'briefs');
      mkdirSync(dir, { recursive: true });
      briefPath = join(dir, `${slugify(label)}.md`);
      writeFileSync(briefPath, options.prompt.endsWith('\n') ? options.prompt : options.prompt + '\n');
    }

    const paneName = project ? `${project.name} · ${label}` : label;
    const commandLine = this.buildCommandLine(workingDirectory, command, options.extraArgs, briefPath, paneName);

    // Name the pane, then type the command. No waiting: the agent is interactive.
    await this.run(withSession(options.sessionId, `set name to "${escapeAppleScriptLiteral(paneName)}"
            write text "${escapeAppleScriptLiteral(commandLine)}"`));

    let projectSession: ProjectSession | undefined;
    if (project) {
      projectSession = this.store.addSession(project.id, {
        sessionId: options.sessionId,
        label,
        kind: 'agent',
        workingDirectory,
        briefPath,
      });
    }

    return { sessionId: options.sessionId, label, workingDirectory, briefPath, commandLine, projectSession };
  }
}
