// Builds the shell command that starts an agent CLI in a pane.
import { agentKindOf, choosesModel, claudeModelName } from './agentKind.js';
import type { ClaudeApproval } from './approval.js';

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
  /** Claude only: the permission mode and tool rules of the team's approval mode. A mode in `extraArgs` wins. */
  approval?: ClaudeApproval;
  /** Claude only: the id this conversation is given (`--session-id`), so it can be resumed later. Not with `resumeId`. */
  claudeSessionId?: string;
  /** Claude only: continue this earlier conversation (`--resume`). */
  resumeId?: string;
  /** Claude only: a Stop hook that runs this command (see a2a/stopHook.ts), passed with --settings. */
  stopHook?: StopHook;
  /** Where FORWARDED_ENV is read from. */
  env?: NodeJS.ProcessEnv;
}

/** A --permission-mode or --dangerously-skip-permissions the caller gave themselves. */
const setsPermissionMode = (extra: string) => /(^|\s)(--permission-mode|--dangerously-skip-permissions)(\s|=|$)/.test(extra);

/** One value per flag, comma-joined: these flags take lists and would swallow what follows. */
function approvalFlags(approval: ClaudeApproval, extra: string): string[] {
  const flags: string[] = [];
  if (approval.permissionMode && !setsPermissionMode(extra)) flags.push(`--permission-mode ${shellQuote(approval.permissionMode)}`);
  if (approval.allowedTools.length) flags.push(`--allowedTools ${shellQuote(approval.allowedTools.join(','))}`);
  if (approval.disallowedTools.length) flags.push(`--disallowedTools ${shellQuote(approval.disallowedTools.join(','))}`);
  return flags;
}

export function buildCommandLine(options: CommandLineOptions): string {
  const { workingDirectory, command, extraArgs, briefPath, paneTitle, addDir, agentSessionId, model, approval, claudeSessionId, resumeId, stopHook, env = process.env } = options;
  const kind = agentKindOf(command);
  const parts = [command];
  // opencode gets its model through the session it opens, not a flag.
  if (model && kind === 'claude' && !choosesModel(extraArgs)) parts.push(`--model ${shellQuote(claudeModelName(model))}`);
  if (agentSessionId && kind === 'opencode') parts.push(`--session ${shellQuote(agentSessionId)}`);
  if (paneTitle && kind === 'claude') parts.push(`--name ${shellQuote(paneTitle)}`);
  if (addDir && kind === 'claude') parts.push(`--add-dir ${shellQuote(addDir)}`);
  const extra = extraArgs?.trim();
  if (kind === 'claude') {
    if (resumeId) parts.push(`--resume ${shellQuote(resumeId)}`);
    else if (claudeSessionId && !/(^|\s)(--session-id|--resume|-r|--continue|-c)(\s|=|$)/.test(extra ?? '')) parts.push(`--session-id ${shellQuote(claudeSessionId)}`);
    if (approval) parts.push(...approvalFlags(approval, extra ?? ''));
  }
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
