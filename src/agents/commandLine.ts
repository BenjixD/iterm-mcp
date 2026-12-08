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
  /** Where FORWARDED_ENV is read from. */
  env?: NodeJS.ProcessEnv;
}

export function buildCommandLine(options: CommandLineOptions): string {
  const { workingDirectory, command, extraArgs, briefPath, paneTitle, addDir, agentSessionId, model, env = process.env } = options;
  const kind = agentKindOf(command);
  const parts = [command];
  // opencode gets its model through the session it opens, not a flag.
  if (model && kind === 'claude' && !choosesModel(extraArgs)) parts.push(`--model ${shellQuote(claudeModelName(model))}`);
  if (agentSessionId && kind === 'opencode') parts.push(`--session ${shellQuote(agentSessionId)}`);
  if (paneTitle && kind === 'claude') parts.push(`--name ${shellQuote(paneTitle)}`);
  if (addDir && kind === 'claude') parts.push(`--add-dir ${shellQuote(addDir)}`);
  const extra = extraArgs?.trim();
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
