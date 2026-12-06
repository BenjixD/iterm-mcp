import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withProjectLock } from '../EventLog.js';
import ProjectStore, { ProjectSession, defaultHome } from '../ProjectStore.js';
import TaskTools from '../TaskTools.js';
import { memberHttpUrl } from './contracts.js';
import { ensureDaemon } from './daemonClient.js';

/**
 * Bearer tokens for remote A2A callers (docs/a2a-phase2.md, section 3). Only
 * the sha256 of a token is stored, in
 * $ITERM_MCP_HOME/projects/<id>/a2a/tokens.json (mode 0600). The token decides
 * who the sender is: the label it was issued for.
 */

interface TokenEntry {
  label: string;
  /** Hex sha256 of the token. */
  sha256: string;
  /** ISO 8601. */
  createdAt: string;
}

interface TokenFile {
  version: 1;
  tokens: TokenEntry[];
}

const TOKEN_PREFIX = 'itm_';
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function remoteSessionId(label: string): string {
  return `remote:${label}`;
}

export class TokenStore {
  private readonly home: string;

  constructor(home: string = defaultHome()) {
    this.home = home;
  }

  private dir(projectId: string): string {
    return join(this.home, 'projects', projectId);
  }

  private file(projectId: string): string {
    return join(this.dir(projectId), 'a2a', 'tokens.json');
  }

  private read(projectId: string): TokenFile {
    try {
      const parsed = JSON.parse(readFileSync(this.file(projectId), 'utf8'));
      return { version: 1, tokens: Array.isArray(parsed.tokens) ? parsed.tokens.filter((t: TokenEntry) => typeof t?.label === 'string' && typeof t?.sha256 === 'string') : [] };
    } catch {
      return { version: 1, tokens: [] };
    }
  }

  private write(projectId: string, data: TokenFile): void {
    const file = this.file(projectId);
    mkdirSync(join(file, '..'), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
    chmodSync(file, 0o600);
  }

  /** Makes a new token for `label`, replacing its old one, and returns it. It is not stored in the clear. */
  issue(projectId: string, label: string): string {
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    withProjectLock(this.dir(projectId), () => {
      const data = this.read(projectId);
      data.tokens = [...data.tokens.filter(t => t.label !== label), { label, sha256: hashToken(token), createdAt: new Date().toISOString() }];
      this.write(projectId, data);
    });
    return token;
  }

  /** True if `label` had a token. */
  revoke(projectId: string, label: string): boolean {
    return withProjectLock(this.dir(projectId), () => {
      const data = this.read(projectId);
      const kept = data.tokens.filter(t => t.label !== label);
      if (kept.length === data.tokens.length) return false;
      this.write(projectId, { ...data, tokens: kept });
      return true;
    });
  }

  /** The label a token was issued for in this project, or undefined for an unknown or revoked token. */
  resolve(projectId: string, token: string): string | undefined {
    const hash = hashToken(token);
    return this.read(projectId).tokens.find(t => t.sha256 === hash)?.label;
  }

  /** True if `token` was issued for `label` in this project. */
  verify(projectId: string, label: string, token: string): boolean {
    return this.resolve(projectId, token) === label;
  }

  has(projectId: string, label: string): boolean {
    return this.read(projectId).tokens.some(t => t.label === label);
  }
}

export function checkRemoteLabel(label: unknown): string {
  if (typeof label !== 'string' || !LABEL_PATTERN.test(label)) {
    throw new Error('label must be 1 to 64 characters: letters, digits, ".", "_" or "-", starting with a letter or digit');
  }
  if (label === 'orchestrator') throw new Error('label "orchestrator" is taken');
  return label;
}

/**
 * Adds the remote member `label` to the project (or finds it) and gives it a
 * new token. A label held by a pane member is refused. Returns the token,
 * which is not kept anywhere.
 */
export function issueRemoteToken(projects: ProjectStore, tokens: TokenStore, projectId: string, label: string, role?: string): { token: string; member: ProjectSession; created: boolean } {
  checkRemoteLabel(label);
  const project = projects.requireProject(projectId);
  const existing = project.sessions.find(s => s.label === label);
  if (existing && existing.kind !== 'remote') throw new Error(`${label} is already taken by a ${existing.kind} member of project ${projectId}; pick another label.`);
  const member = projects.addSession(projectId, {
    sessionId: remoteSessionId(label),
    label,
    kind: 'remote',
    ...(role?.trim() ? { role: role.trim() } : {}),
    ...(existing ? {} : { remote: {} }),
  });
  return { token: tokens.issue(projectId, label), member, created: !existing };
}

/** Removes the token of `label`. The remote member stays on the roster. True if it had one. */
export function revokeRemoteToken(projects: ProjectStore, tokens: TokenStore, projectId: string, label: string): boolean {
  projects.requireProject(projectId);
  return tokens.revoke(projectId, label);
}

export const TOKEN_TOOL_NAMES = ['a2a_issue_token', 'a2a_revoke_token'] as const;
export type TokenToolName = (typeof TOKEN_TOOL_NAMES)[number];

export function isTokenTool(name: string): name is TokenToolName {
  return (TOKEN_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * The a2a_issue_token and a2a_revoke_token tools. Only the project's
 * orchestrator may call them (the caller is the pane the call comes from).
 * Issuing starts the daemon if needed and returns the token once, with where
 * to reach the team.
 */
export async function runTokenTool(name: TokenToolName, args: Record<string, unknown>, tasks: TaskTools = new TaskTools(), ensure: typeof ensureDaemon = ensureDaemon): Promise<Record<string, unknown>> {
  const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
  if (!projectId) throw new Error('projectId is required');
  const label = typeof args.label === 'string' ? args.label.trim() : '';
  if (!label) throw new Error('label is required');
  const caller = tasks.caller(projectId);
  if (caller.label !== 'orchestrator') throw new Error(`Not allowed: only the orchestrator of project ${projectId} can ${name === 'a2a_issue_token' ? 'issue' : 'revoke'} tokens.`);
  const tokens = new TokenStore(tasks.projects.home);

  if (name === 'a2a_revoke_token') {
    return { projectId, label, revoked: revokeRemoteToken(tasks.projects, tokens, projectId, label) };
  }
  const role = typeof args.role === 'string' ? args.role : undefined;
  const { token, created } = issueRemoteToken(tasks.projects, tokens, projectId, label, role);
  const result: Record<string, unknown> = {
    projectId,
    label,
    token,
    scheme: 'Bearer',
    note: 'Shown once; only its hash is kept. Issuing again replaces it. Send it as "Authorization: Bearer <token>". Requests from it are tasks from this remote member.',
    newMember: created,
  };
  try {
    const { port } = await ensure({ home: tasks.projects.home });
    const template = memberHttpUrl(port, projectId, 'MEMBER').replace('MEMBER', '<member>');
    result.agentUrlTemplate = template;
    result.cardUrlTemplate = `${template}.well-known/agent-card.json`;
    result.members = ['orchestrator', ...tasks.projects.requireProject(projectId).sessions.filter(s => s.kind === 'agent').map(s => s.label)];
  } catch (error) {
    result.warning = `The token is issued, but the A2A daemon could not be started: ${(error as Error).message}`;
  }
  return result;
}
