// What a worker is allowed to do without asking: the team's approval mode and its rules for posting outside the team,
// as Claude Code flags and as opencode session rules (design: docs/plans/team-templates.md section 6).
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ApprovalMode } from '../projects/index.js';
import type { PermissionRule } from './opencodeApi.js';

/** Rules for writing outside the team: the MCP servers named in the template, and GitHub comments. */
interface ExternalPolicy {
  /** This member is the communicator: the only one who may post, and never without asking unless `auto`. */
  communicator: boolean;
  /** Servers (of `tools`) the communicator may use without asking: `external: auto` with a destination granted for them. */
  autoTools: string[];
  /** GitHub comments without asking: `external: auto` with a GitHub destination granted. */
  autoGithub: boolean;
  /** MCP server names (`slack`, `atlassian`). */
  tools: string[];
  /** Tool-name globs of those servers (`*search*`) that may run without asking. */
  read: string[];
  /** Where the communicator writes its drafts without asking. */
  draftsDir?: string;
}

export interface ApprovalPolicy {
  mode: ApprovalMode;
  /** Directories `everywhere` workers may use without asking: the project folder, their worktree, the repository's .git. */
  allowDirs: string[];
  /** Absent: the project has no charter, so no outside-posting rules. */
  external?: ExternalPolicy;
}

/** GitHub commands that write outside the team; a coder's own push and PR are not among them. */
const GITHUB_WRITES = ['gh pr comment', 'gh pr review', 'gh issue'];

const ITERM_SERVER = 'iterm-mcp';

/** `claude --permission-mode` values the installed CLI lists, by looking at `claude --help` once. */
let claudeModes: Promise<string[]> | undefined;

/** A failed look is not remembered: the next worker tries again. */
export function listClaudePermissionModes(run: () => Promise<string> = claudeHelp): Promise<string[]> {
  const found = (claudeModes ??= run().then(parseModes, () => []));
  return found.then(modes => {
    if (!modes.length && claudeModes === found) claudeModes = undefined;
    return modes;
  });
}

/** Is Claude's one-time "Bypass Permissions" confirmation switched off, so a bypassing worker starts without waiting at it? */
export function bypassPromptSkipped(configDir: string = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')): boolean {
  try {
    return JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'))?.skipDangerousModePermissionPrompt === true;
  } catch {
    return false;
  }
}

/** Would `mcp__*<name>*` also match the iterm-mcp tools? Then denying it would stop the workers reporting. */
export function matchesItermMcp(name: string): boolean {
  return ITERM_SERVER.includes(name.toLowerCase());
}

async function claudeHelp(): Promise<string> {
  const { stdout } = await promisify(execFile)('claude', ['--help'], { timeout: 10_000, maxBuffer: 1024 * 1024 });
  return stdout;
}

/** The mode names in `--permission-mode <mode>  ... (choices: "a", "b")`. */
export function parseModes(help: string): string[] {
  const block = help.match(/--permission-mode\b[\s\S]*?\(choices:([^)]*)\)/)?.[1] ?? '';
  return [...block.matchAll(/"([^"]+)"/g)].map(m => m[1]);
}

/** The flag-free "ask for everything" mode: `manual` (2.1.x), `default` on older CLIs, else none (the CLI's own default). */
export function askingMode(modes: string[]): string | undefined {
  return ['manual', 'default'].find(m => modes.includes(m));
}

/** What to put on Claude's command line. */
export interface ClaudeApproval {
  permissionMode?: string;
  allowedTools: string[];
  disallowedTools: string[];
}

const capitalised = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/**
 * A deny rule for every tool of an MCP server. Claude names a server's tools after how the user registered it
 * (`mcp__plugin_x_slack__...`, `mcp__claude_ai_Slack__...`), so the rule matches the name anywhere; deny and ask rules
 * accept wildcards there, allow rules do not.
 */
function denyServer(name: string): string[] {
  return [...new Set([`mcp__*${name}*`, `mcp__*${capitalised(name)}*`])];
}

/** An absolute path in a Claude rule: `//` before it (verified: `//` plus the path with its own leading slash). */
const absoluteRule = (path: string) => `//${path}`;

/**
 * Claude's flags for a worker. `manual` is the mode that asks (`asking`, from askingMode).
 * Allow rules need the literal server name (`mcp__slack__*`); a server registered under another name still prompts, which is safe.
 */
export function claudeApproval(policy: ApprovalPolicy, asking: string | undefined): ClaudeApproval {
  const external = policy.external;
  const allowedTools: string[] = [];
  const disallowedTools: string[] = [];

  if (external?.communicator) {
    // Never bypassed: it asks, except for what its template lists.
    allowedTools.push(`mcp__${ITERM_SERVER}__*`);
    if (external.draftsDir) allowedTools.push(`Edit(${absoluteRule(external.draftsDir)}/**)`);
    for (const server of external.tools) {
      if (external.autoTools.includes(server)) allowedTools.push(`mcp__${server}`);
      else for (const glob of external.read) allowedTools.push(glob.startsWith('mcp__') ? glob : `mcp__${server}__${glob}`);
    }
    if (external.autoGithub) for (const command of GITHUB_WRITES) allowedTools.push(`Bash(${command}:*)`);
    return { ...(asking ? { permissionMode: asking } : {}), allowedTools, disallowedTools };
  }

  if (policy.mode === 'everywhere') {
    return { ...(asking ? { permissionMode: asking } : {}), allowedTools: [`mcp__${ITERM_SERVER}__*`], disallowedTools: outsideRules(external) };
  }
  return { permissionMode: 'bypassPermissions', allowedTools, disallowedTools: outsideRules(external) };
}

function outsideRules(external: ExternalPolicy | undefined): string[] {
  if (!external) return [];
  return [...external.tools.flatMap(denyServer), ...GITHUB_WRITES.map(command => `Bash(${command}:*)`)];
}

/**
 * opencode session rules for a worker, last match wins. `approve-all` and `orchestrator-only` allow everything;
 * `everywhere` asks for edits, commands and outside directories, then allows the team's own folders and the iterm-mcp tools.
 * The outside-posting rules come last, so they beat the above.
 */
export function opencodePermissions(policy: ApprovalPolicy): PermissionRule[] {
  const rules: PermissionRule[] = [];
  const rule = (action: string, resource: string, effect: PermissionRule['effect']) => rules.push({ action, resource, effect });

  if (policy.mode === 'everywhere') {
    rule('edit', '*', 'ask');
    rule('shell', '*', 'ask');
    rule('external_directory', '*', 'ask');
    for (const dir of policy.allowDirs) rule('external_directory', `${dir}/*`, 'allow');
    rule(`${ITERM_SERVER}_*`, '*', 'allow');
  } else {
    rule('*', '*', 'allow');
  }

  const external = policy.external;
  if (!external) return rules;
  if (!external.communicator) {
    for (const server of external.tools) rule(`${server}_*`, '*', 'deny');
    for (const command of GITHUB_WRITES) rule('shell', `${command}*`, 'ask');
    return rules;
  }
  for (const server of external.tools) {
    if (external.autoTools.includes(server)) {
      rule(`${server}_*`, '*', 'allow');
    } else {
      rule(`${server}_*`, '*', 'ask');
      for (const glob of external.read) rule(`${server}_${glob}`, '*', 'allow');
    }
  }
  if (!external.autoGithub) for (const command of GITHUB_WRITES) rule('shell', `${command}*`, 'ask');
  if (external.draftsDir) {
    rule('edit', `${external.draftsDir}/*`, 'allow');
    rule('external_directory', `${external.draftsDir}/*`, 'allow');
  }
  return rules;
}
