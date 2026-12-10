// Builds the shell command that starts an agent CLI in a pane.
import { agentKindOf, choosesModel, claudeModelName } from './agentKind.js';

/** Quotes a value for POSIX shells (bash, zsh). */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Environment variables passed on to launched agents, so their copy of this
 * server uses the same project registry and trace file as the launcher.
 */
const FORWARDED_ENV = ['ITERM_MCP_HOME', 'ITERM_MCP_TRACE', 'ITERM_MCP_WORKER_MODEL'] as const;

/** A command Claude runs when a turn ends: the program and its arguments, no shell. */
export interface StopHook {
  command: string;
  args: string[];
}

/** The --settings JSON that adds `hook` as a Stop hook; Claude merges it with the user's own hooks. */
export function stopHookSettings(hook: StopHook): string {
  return JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: hook.command, args: hook.args, timeout: 5 }] }] } });
}

export interface CommandLineOptions {
  workingDirectory: string;
  command: string;
  extraArgs?: string;
  /** The brief file, passed on the command line (Claude's brief is typed in later instead). */
  briefPath?: string;
  /** Title of the pane, shown by Claude Code in /resume and the terminal. */
  paneTitle?: string;
  /** Folder the agent may read without a permission prompt: the project folder (team file, briefs). */
  addDir?: string;
  /** An opencode session id chosen here, so the shared server can tell which pane the agent's calls come from. */
  agentSessionId?: string;
  model?: string;
  /** Claude only: a Stop hook that runs this command (see a2a/stopHook.ts), passed with --settings. */
  stopHook?: StopHook;
  /** Where FORWARDED_ENV is read from. */
  env?: NodeJS.ProcessEnv;
}

export function buildCommandLine(options: CommandLineOptions): string {
  const { workingDirectory, command, extraArgs, briefPath, paneTitle, addDir, agentSessionId, model, stopHook, env = process.env } = options;
  const kind = agentKindOf(command);
  const parts = [command];
  // opencode gets its model through the session it opens, not a flag.
  if (model && kind === 'claude' && !choosesModel(extraArgs)) parts.push(`--model ${shellQuote(claudeModelName(model))}`);
  if (agentSessionId && kind === 'opencode') parts.push(`--session ${shellQuote(agentSessionId)}`);
  if (paneTitle && kind === 'claude') parts.push(`--name ${shellQuote(paneTitle)}`);
  if (addDir && kind === 'claude') parts.push(`--add-dir ${shellQuote(addDir)}`);
  const extra = extraArgs?.trim();
  // Skipped when the caller passes its own --settings: theirs wins, and the reminders then type instead.
  if (stopHook && kind === 'claude' && !/(^|\s)--settings\b/.test(extra ?? '')) parts.push(`--settings ${shellQuote(stopHookSettings(stopHook))}`);
  if (extra) parts.push(extra);
  // --add-dir (and other variadic flags) swallow following positionals, so
  // end option parsing before the brief; skip it if extraArgs already did.
  if (briefPath && kind === 'claude' && !(extra && /(^|\s)--$/.test(extra))) parts.push('--');
  // opencode's positional argument is a directory; the prompt is a flag.
  if (briefPath && kind === 'opencode') parts.push(`--prompt "$(cat ${shellQuote(briefPath)})"`);
  else if (briefPath) parts.push(`"$(cat ${shellQuote(briefPath)})"`);
  const forwarded = FORWARDED_ENV
    .filter(name => env[name])
    .map(name => `${name}=${shellQuote(env[name]!)}`);
  return `cd ${shellQuote(workingDirectory)} && ${[...forwarded, ...parts].join(' ')}`;
}
