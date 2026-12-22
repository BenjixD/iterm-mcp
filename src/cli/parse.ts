// Turns the arguments after `iterm-mcp` into a command, or a usage error.
import { parseArgs } from 'node:util';
import { shellWord, type WorkerLayout } from '../terminal/index.js';

export const USAGE = `Usage:
  iterm-mcp pane open [--title <t>] [--group <g>] [--layout side|bottom|window] [--near <sessionId>] [--cwd <dir>] [--profile <p>] [--spawn] [--json] [-- <command...>]
      Opens a pane and prints its sessionId. In a group that has panes it joins their tab; else it splits --near; else it opens a window.
      A pane titled "orchestrator" is refused unless --spawn: the orchestrator is the user's own session. Only A-team (ateam team start --spawn) passes it.
  iterm-mcp pane close <sessionId> [--json]
  iterm-mcp pane focus <sessionId> [--json]
      Brings the pane's window and tab to the front and selects it. Exit 1 if no pane has that id.
  iterm-mcp pane list [--group <g>] [--json]
  iterm-mcp window close (--group <g> | --window <id>) [--json]
      With --group: closes the group's panes, and their window when only they are in it.
Run with no arguments to start the MCP server. Exit status: 0 done, 1 failed, 2 wrong usage.`;

/** Wrong arguments: reported with the usage text, exit status 2. */
export class UsageError extends Error {}

export type Command =
  | { kind: 'help' }
  | { kind: 'pane-open'; json: boolean; title?: string; group?: string; layout?: WorkerLayout; near?: string; cwd?: string; profile?: string; spawn?: boolean; command?: string }
  | { kind: 'pane-close'; json: boolean; sessionId: string }
  | { kind: 'pane-focus'; json: boolean; sessionId: string }
  | { kind: 'pane-list'; json: boolean; group?: string }
  | { kind: 'window-close'; json: boolean; group?: string; windowId?: string };

/** The words that start the CLI; anything else (including no arguments) is the MCP server. */
export const isCliInvocation = (argv: string[]): boolean => ['pane', 'window', 'help', '--help', '-h'].includes(argv[0] ?? '');

const OPTIONS = {
  json: { type: 'boolean' },
  spawn: { type: 'boolean' },
  title: { type: 'string' },
  group: { type: 'string' },
  layout: { type: 'string' },
  near: { type: 'string' },
  cwd: { type: 'string' },
  profile: { type: 'string' },
  window: { type: 'string' },
} as const;

/** Each command's own options. */
const ALLOWED: Record<string, string[]> = {
  'pane open': ['json', 'title', 'group', 'layout', 'near', 'cwd', 'profile', 'spawn'],
  'pane close': ['json'],
  'pane focus': ['json'],
  'pane list': ['json', 'group'],
  'window close': ['json', 'group', 'window'],
};

export function parseCommand(argv: string[]): Command {
  if (argv.length === 0 || ['help', '--help', '-h'].includes(argv[0])) return { kind: 'help' };
  const dashes = argv.indexOf('--');
  const words = dashes < 0 ? argv : argv.slice(0, dashes);
  const commandWords = dashes < 0 ? [] : argv.slice(dashes + 1);
  if (words.includes('--help') || words.includes('-h')) return { kind: 'help' };
  const name = words.slice(0, 2).join(' ');
  const allowed = ALLOWED[name];
  if (!allowed) throw new UsageError(`Unknown command: ${words.slice(0, 2).join(' ')}`);

  let parsed;
  try {
    parsed = parseArgs({ args: words.slice(2), options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  const unexpected = Object.keys(values).filter(option => !allowed.includes(option));
  if (unexpected.length > 0) throw new UsageError(`${name} does not take ${unexpected.map(o => `--${o}`).join(', ')}`);
  for (const [option, value] of Object.entries(values)) {
    if (typeof value === 'string' && value.trim() === '') throw new UsageError(`--${option} must not be empty`);
  }
  const json = values.json === true;
  const noPositionals = () => {
    if (positionals.length > 0) throw new UsageError(`Unexpected argument: ${positionals[0]}${name === 'pane open' ? ' (the command goes after --)' : ''}`);
  };

  switch (name) {
    case 'pane open': {
      noPositionals();
      const layout = values.layout;
      if (layout !== undefined && layout !== 'side' && layout !== 'bottom' && layout !== 'window') throw new UsageError('--layout must be side, bottom or window');
      return {
        kind: 'pane-open', json, title: values.title, group: values.group, layout, near: values.near, cwd: values.cwd, profile: values.profile,
        ...(values.spawn ? { spawn: true } : {}),
        ...(commandWords.length > 0 ? { command: commandWords.map(shellWord).join(' ') } : {}),
      };
    }
    case 'pane close':
      if (positionals.length !== 1 || commandWords.length > 0) throw new UsageError('pane close takes one sessionId');
      return { kind: 'pane-close', json, sessionId: positionals[0] };
    case 'pane focus':
      if (positionals.length !== 1 || commandWords.length > 0) throw new UsageError('pane focus takes one sessionId');
      return { kind: 'pane-focus', json, sessionId: positionals[0] };
    case 'pane list':
      noPositionals();
      return { kind: 'pane-list', json, group: values.group };
    default:
      noPositionals();
      if ((values.group === undefined) === (values.window === undefined)) throw new UsageError('window close takes --group or --window');
      return { kind: 'window-close', json, group: values.group, windowId: values.window };
  }
}
