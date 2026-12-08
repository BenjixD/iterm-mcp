// Which agent CLI (Claude Code or opencode) a command, process or the server's parent is, and how model names map onto each CLI.
import { basename } from 'node:path';
import { defaultRunner, retryTransient, validateSessionId, withSession } from '../terminal/applescript.js';
import type { RunAppleScript } from '../terminal/applescript.js';
import ProcessTracker, { type ProcessEntry, processAncestors } from '../terminal/ProcessTracker.js';

/** Agent CLIs that launch_agent knows how to start and hand a brief to. */
export type AgentKind = 'claude' | 'opencode';

export const DEFAULT_AGENT_COMMAND: Record<AgentKind, string> = {
  claude: 'claude',
  opencode: 'opencode',
};

/** Which known agent a command line runs, judged by its program name. */
export function agentKindOf(command: string): AgentKind | undefined {
  const program = basename(command.trim().split(/\s+/)[0] ?? '');
  if (program === 'claude') return 'claude';
  if (program === 'opencode') return 'opencode';
  return undefined;
}

/** The model workers get unless told otherwise. */
const DEFAULT_WORKER_MODEL = 'claude-sonnet-5-5';

/**
 * The model a new agent should use: explicit, then $ITERM_MCP_WORKER_MODEL,
 * then DEFAULT_WORKER_MODEL. "default" (or "") leaves it to the agent CLI.
 */
export function resolveWorkerModel(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = explicit !== undefined ? explicit : env.ITERM_MCP_WORKER_MODEL ?? DEFAULT_WORKER_MODEL;
  const trimmed = value.trim();
  return trimmed === '' || trimmed.toLowerCase() === 'default' ? undefined : trimmed;
}

/** Does a command line already pick a model (--model / -m)? */
export function choosesModel(extraArgs?: string): boolean {
  return /(^|\s)(--model|-m)(\s|=|$)/.test(extraArgs ?? '');
}

/**
 * A model as Claude Code takes it: "anthropic/claude-sonnet-5-5" and
 * "claude-sonnet-5-5#high" both become "claude-sonnet-5-5".
 */
export function claudeModelName(model: string): string {
  const noVariant = model.split('#')[0];
  return noVariant.includes('/') ? noVariant.slice(noVariant.indexOf('/') + 1) : noVariant;
}

export interface OpencodeModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/**
 * A model as opencode takes it, from "provider/model#variant". A bare model
 * name ("claude-sonnet-5-5") is taken to be Anthropic's.
 */
export function opencodeModelRef(model: string): OpencodeModelRef {
  const [ref, variant] = model.split('#');
  const slash = ref.indexOf('/');
  const providerID = slash === -1 ? 'anthropic' : ref.slice(0, slash);
  const id = slash === -1 ? ref : ref.slice(slash + 1);
  return { providerID, id, ...(variant ? { variant } : {}) };
}

type ModelCheck =
  | { ok: true; model: string; replaced?: boolean }
  | { ok: false; suggestions: string[] };

const lastSegment = (ref: string) => ref.slice(ref.lastIndexOf('/') + 1);
const normalizeModelName = (name: string) => name.toLowerCase().replace(/[._]/g, '-');

/**
 * Checks an opencode model against the models available in a directory. If
 * the same model is available only through another provider (e.g.
 * "anthropic/claude-opus-5-5" as "openrouter/anthropic/claude-opus-5.5"),
 * that one is used instead. Otherwise lists models of the same family, or
 * failing that the first few available, to pick from.
 */
export function checkOpencodeModel(model: string, available: string[]): ModelCheck {
  const ref = opencodeModelRef(model);
  const variant = ref.variant ? `#${ref.variant}` : '';
  if (available.includes(`${ref.providerID}/${ref.id}`)) return { ok: true, model };
  const listed = available.filter(m => !m.includes('~'));
  const want = normalizeModelName(lastSegment(ref.id));
  const same = listed.find(m => normalizeModelName(lastSegment(m)) === want);
  if (same) return { ok: true, model: same + variant, replaced: true };
  // The family is the name up to its first version number: "claude-opus".
  const family = want.split('-').filter((_, i, parts) => !parts.slice(0, i + 1).some(p => /^\d/.test(p))).join('-');
  const startingWith = (prefix: string) => prefix ? listed.filter(m => normalizeModelName(lastSegment(m)).startsWith(prefix)) : [];
  const kin = startingWith(family);
  const vendor = kin.length ? kin : startingWith(family.split('-')[0]);
  return { ok: false, suggestions: (vendor.length ? vendor : listed).slice(0, 8) };
}

/**
 * The model to start or switch an opencode agent on in `directory`, given the
 * models opencode allows there: the one asked for, or the same model through
 * another allowed provider (with a warning). Throws, listing alternatives,
 * if it is not available at all.
 */
export function allowedOpencodeModel(model: string, available: string[], directory: string): { model: string; warning?: string } {
  const check = checkOpencodeModel(model, available);
  if (!check.ok) {
    throw new Error(`The model ${model} is not available to opencode in ${directory} (its config may not allow that provider; see \`opencode models\` there). Pick one of: ${check.suggestions.join(', ')}`);
  }
  if (!check.replaced) return { model };
  return { model: check.model, warning: `${model} is not available in ${directory}, so the same model through another provider is used: ${check.model}.` };
}

/** Recognises an agent CLI from one process's executable and command line. */
export function agentKindOfProcess(comm: string, args = ''): AgentKind | undefined {
  const program = basename(comm.trim());
  if (/^opencode/.test(program)) return 'opencode'; // opencode, opencode-cli, opencode-pty
  if (program === 'claude' || /@anthropic-ai\/claude-code\//.test(args)) return 'claude';
  return undefined;
}

/**
 * The agent that started this server: the nearest claude or opencode process
 * above it. The process tree is checked first because the env markers are
 * inherited, so an agent started from inside another would carry both.
 */
export function detectOrchestratorAgent(
  env: NodeJS.ProcessEnv = process.env,
  ancestors: () => ProcessEntry[] = processAncestors,
): AgentKind | undefined {
  try {
    for (const p of ancestors()) {
      const kind = agentKindOfProcess(p.comm, p.args);
      if (kind) return kind;
    }
  } catch {
    // fall through to the environment
  }
  if (env.CLAUDECODE === '1') return 'claude';
  if (env.OPENCODE === '1' || env.AI_AGENT === 'opencode') return 'opencode';
  return undefined;
}

/** Is Claude Code or opencode running in this iTerm pane? Undefined if the pane is gone. */
export async function paneRunsAgent(sessionId: string, run: RunAppleScript = defaultRunner, processes = new ProcessTracker()): Promise<boolean | undefined> {
  let tty: string;
  try {
    tty = (await retryTransient(() => run(withSession(validateSessionId(sessionId), 'return tty')))).trim();
  } catch (error) {
    if (/iTerm session not found/.test(String((error as Error)?.message))) return undefined;
    throw error;
  }
  if (!tty) return undefined;
  const commandLines = await processes.commandsOnTty(tty, 'args');
  return commandLines.some(line => agentKindOfProcess(line.split(/\s+/)[0], line) !== undefined);
}

/** Is opencode running on this tty (a path like /dev/ttys003)? */
export async function ttyRunsOpencode(tty: string, processes = new ProcessTracker()): Promise<boolean> {
  if (!tty) return false;
  const programs = await processes.commandsOnTty(tty, 'comm');
  return programs.some(program => agentKindOfProcess(program) === 'opencode');
}

let cached: AgentKind | undefined | null = null;

/** detectOrchestratorAgent, worked out once per server. */
export function orchestratorAgent(): AgentKind | undefined {
  if (cached === null) cached = detectOrchestratorAgent();
  return cached;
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
