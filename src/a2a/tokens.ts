import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withProjectLock } from '../EventLog.js';
import ProjectStore, { ProjectSession, defaultHome } from '../ProjectStore.js';
import TaskTools from '../TaskTools.js';
import { memberHttpUrl } from './contracts.js';
import { ensureDaemon } from './daemonClient.js';

/**
 * Bearer tokens for A2A callers (docs/a2a-phase2.md, section 3; docs/a2a-local.md,
 * "Tokens"). Only the sha256 of a token is stored, in
 * $ITERM_MCP_HOME/projects/<id>/a2a/tokens.json (mode 0600). The token decides
 * who the sender is: the label it was issued for.
 *
 * A remote token expires; a member token (a local pane's) does not, and is
 * rotated on every launch instead. A remote label that is issued a token again
 * keeps its old token for a grace window, so a caller can switch without
 * downtime.
 * Callers use only issue, resolve, lookup, revoke and list; how a token is
 * made and checked stays inside this class.
 */

export type TokenKind = 'member' | 'remote';

interface TokenEntry {
  label: string;
  /** Hex sha256 of the token. */
  sha256: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601, or null for a token that never expires. Entries saved before expiry existed get createdAt + 30 days when read (now, if createdAt is missing). */
  expiresAt: string | null;
  kind?: TokenKind;
  /** ISO 8601. Set on a token that was rotated out: it works until then, and is dropped after. */
  graceUntil?: string;
}

interface TokenFile {
  version: 1;
  tokens: TokenEntry[];
}

export interface IssueOptions {
  kind?: TokenKind;
  /** Lifetime in days. Default: none for a member (it never expires), 30 for a remote. */
  ttlDays?: number;
  /** How long the label's old token keeps working. Default: 0 for a member (revoked at once), 15 for a remote. */
  graceMinutes?: number;
}

export interface IssuedToken {
  token: string;
  createdAt: string;
  /** Null: never. */
  expiresAt: string | null;
  /** Set when the label had a token that stays valid until then. */
  previousValidUntil?: string;
}

export type TokenCheck =
  | { status: 'valid'; label: string; expiresAt: string | null }
  | { status: 'expired'; label: string }
  | { status: 'unknown' };

/** What a2a_list_tokens shows about a label. Never the token or its hash. */
export interface TokenInfo {
  label: string;
  kind?: TokenKind;
  createdAt: string;
  /** Null: never. */
  expiresAt: string | null;
  expired: boolean;
  /** An older token of the label still works. */
  graceOpen: boolean;
  graceEndsAt?: string;
}

const TOKEN_PREFIX = 'itm_';
const LABEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export const REMOTE_TOKEN_TTL_DAYS = 30;
export const MAX_TOKEN_TTL_DAYS = 365;
export const DEFAULT_GRACE_MINUTES = 15;
export const MAX_GRACE_MINUTES = 1440;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export function remoteSessionId(label: string): string {
  return `remote:${label}`;
}

const time = (iso: string | undefined): number => (iso === undefined ? NaN : Date.parse(iso));
/** When the entry stops working: never (Infinity) for a member token. */
const endOf = (entry: TokenEntry): number => (entry.expiresAt === null ? Infinity : time(entry.expiresAt));

export class TokenStore {
  private readonly home: string;
  private readonly clock: () => number;

  constructor(home: string = defaultHome(), options: { now?: () => number } = {}) {
    this.home = home;
    this.clock = options.now ?? Date.now;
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
      const now = this.clock();
      const tokens: TokenEntry[] = (Array.isArray(parsed.tokens) ? parsed.tokens : [])
        .filter((t: TokenEntry) => typeof t?.label === 'string' && typeof t?.sha256 === 'string')
        .map((t: Partial<TokenEntry> & { label: string; sha256: string }) => {
          const created = time(t.createdAt);
          const expires = t.expiresAt === null ? Infinity : time(t.expiresAt);
          const expiresAt = Number.isNaN(expires) ? new Date(Number.isNaN(created) ? now : created + REMOTE_TOKEN_TTL_DAYS * DAY_MS).toISOString() : (t.expiresAt as string | null);
          return { ...t, createdAt: Number.isNaN(created) ? new Date(now).toISOString() : (t.createdAt as string), expiresAt } as TokenEntry;
        });
      return { version: 1, tokens };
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

  /** An entry that was rotated out and whose grace window is over: it no longer exists. */
  private dropped(entry: TokenEntry, now: number): boolean {
    return entry.graceUntil !== undefined && !(now < time(entry.graceUntil));
  }

  /**
   * Makes a new token for `label` and returns it with its expiry. It is not
   * stored in the clear. The label's old tokens are replaced: revoked at once,
   * or (for a remote, by default) kept for `graceMinutes` and then dropped.
   */
  issueDetailed(projectId: string, label: string, options: IssueOptions = {}): IssuedToken {
    const kind = options.kind ?? 'member';
    const ttlDays = options.ttlDays ?? (kind === 'remote' ? REMOTE_TOKEN_TTL_DAYS : undefined);
    const graceMinutes = options.graceMinutes ?? (kind === 'remote' ? DEFAULT_GRACE_MINUTES : 0);
    if (ttlDays !== undefined && (!(ttlDays > 0) || !Number.isFinite(ttlDays))) throw new Error('ttlDays must be a positive number');
    if (!(graceMinutes >= 0) || !Number.isFinite(graceMinutes)) throw new Error('graceMinutes must be 0 or more');
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
    return withProjectLock(this.dir(projectId), () => {
      const data = this.read(projectId);
      const now = this.clock();
      const createdAt = new Date(now).toISOString();
      const expiresAt = ttlDays === undefined ? null : new Date(now + ttlDays * DAY_MS).toISOString();
      const graceUntil = now + graceMinutes * MINUTE_MS;
      let previousValidUntil: number | undefined;
      const kept: TokenEntry[] = [];
      for (const t of data.tokens) {
        if (this.dropped(t, now)) continue;
        if (t.label !== label) {
          kept.push(t);
          continue;
        }
        if (graceMinutes === 0 || !(now < endOf(t))) continue;
        const until = Math.min(t.graceUntil !== undefined ? time(t.graceUntil) : graceUntil, graceUntil);
        kept.push({ ...t, graceUntil: new Date(until).toISOString() });
        previousValidUntil = Math.max(previousValidUntil ?? 0, Math.min(until, endOf(t)));
      }
      kept.push({ label, sha256: hashToken(token), createdAt, expiresAt, kind });
      this.write(projectId, { version: 1, tokens: kept });
      return { token, createdAt, expiresAt, ...(previousValidUntil !== undefined ? { previousValidUntil: new Date(previousValidUntil).toISOString() } : {}) };
    });
  }

  /** Makes a new token for `label` (see issueDetailed) and returns it. */
  issue(projectId: string, label: string, options: IssueOptions = {}): string {
    return this.issueDetailed(projectId, label, options).token;
  }

  /** True if `label` had a token. Every token of the label is revoked, those in a grace window too. */
  revoke(projectId: string, label: string): boolean {
    return withProjectLock(this.dir(projectId), () => {
      const data = this.read(projectId);
      const kept = data.tokens.filter(t => t.label !== label);
      if (kept.length === data.tokens.length) return false;
      this.write(projectId, { ...data, tokens: kept });
      return true;
    });
  }

  /** Whether `token` is valid in this project, expired, or not known (never issued, revoked, or dropped after its grace window). */
  lookup(projectId: string, token: string): TokenCheck {
    const hash = hashToken(token);
    const now = this.clock();
    const entry = this.read(projectId).tokens.find(t => t.sha256 === hash);
    if (!entry || this.dropped(entry, now)) return { status: 'unknown' };
    if (!(now < endOf(entry))) return { status: 'expired', label: entry.label };
    return { status: 'valid', label: entry.label, expiresAt: entry.expiresAt };
  }

  /** The label a token was issued for in this project, or undefined for an unknown, revoked or expired token. */
  resolve(projectId: string, token: string): string | undefined {
    const check = this.lookup(projectId, token);
    return check.status === 'valid' ? check.label : undefined;
  }

  /** True if `token` was issued for `label` in this project and is still valid. */
  verify(projectId: string, label: string, token: string): boolean {
    return this.resolve(projectId, token) === label;
  }

  has(projectId: string, label: string): boolean {
    const now = this.clock();
    return this.read(projectId).tokens.some(t => t.label === label && !this.dropped(t, now));
  }

  /** One row per label: its current token's dates, and whether an older token still works. No tokens, no hashes. */
  list(projectId: string): TokenInfo[] {
    const now = this.clock();
    const live = this.read(projectId).tokens.filter(t => !this.dropped(t, now));
    const labels = [...new Set(live.map(t => t.label))];
    return labels.map(label => {
      const mine = live.filter(t => t.label === label);
      const current = mine.filter(t => t.graceUntil === undefined).sort((a, b) => time(b.createdAt) - time(a.createdAt))[0] ?? mine.sort((a, b) => time(b.createdAt) - time(a.createdAt))[0];
      const open = mine.filter(t => t !== current && t.graceUntil !== undefined && now < endOf(t));
      const graceEnds = Math.max(0, ...open.map(t => Math.min(time(t.graceUntil), endOf(t))));
      return {
        label,
        ...(current.kind ? { kind: current.kind } : {}),
        createdAt: current.createdAt,
        expiresAt: current.expiresAt,
        expired: !(now < endOf(current)),
        graceOpen: open.length > 0,
        ...(open.length > 0 ? { graceEndsAt: new Date(graceEnds).toISOString() } : {}),
      };
    });
  }
}

export function checkRemoteLabel(label: unknown): string {
  if (typeof label !== 'string' || !LABEL_PATTERN.test(label)) {
    throw new Error('label must be 1 to 64 characters: letters, digits, ".", "_" or "-", starting with a letter or digit');
  }
  if (label === 'orchestrator') throw new Error('label "orchestrator" is taken');
  return label;
}

function checkNumber(value: unknown, name: string, min: number, max: number, fallback: number, range: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`${name} must be ${range}`);
  return value;
}

export interface RemoteTokenOptions {
  /** Days the token lasts. Default 30, up to 365. */
  ttlDays?: number;
  /** Minutes the label's old token keeps working. Default 15, 0 to 1440. */
  graceMinutes?: number;
}

/**
 * Adds the remote member `label` to the project (or finds it) and gives it a
 * new token. A label held by a pane member is refused. If the label already
 * has a token, that one keeps working for `graceMinutes`. Returns the token,
 * which is not kept anywhere.
 */
export function issueRemoteToken(projects: ProjectStore, tokens: TokenStore, projectId: string, label: string, role?: string, options: RemoteTokenOptions = {}): IssuedToken & { member: ProjectSession; created: boolean } {
  checkRemoteLabel(label);
  const ttlDays = checkNumber(options.ttlDays, 'ttlDays', 1 / 1440, MAX_TOKEN_TTL_DAYS, REMOTE_TOKEN_TTL_DAYS, `a number of days, more than 0 and at most ${MAX_TOKEN_TTL_DAYS}`);
  const graceMinutes = checkNumber(options.graceMinutes, 'graceMinutes', 0, MAX_GRACE_MINUTES, DEFAULT_GRACE_MINUTES, `a number of minutes, 0 to ${MAX_GRACE_MINUTES}`);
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
  return { ...tokens.issueDetailed(projectId, label, { kind: 'remote', ttlDays, graceMinutes }), member, created: !existing };
}

/** Removes the token of `label`, those in a grace window too. The remote member stays on the roster. True if it had one. */
export function revokeRemoteToken(projects: ProjectStore, tokens: TokenStore, projectId: string, label: string): boolean {
  projects.requireProject(projectId);
  return tokens.revoke(projectId, label);
}

/** The labels of a project with their token dates, for a2a_list_tokens. Legacy entries without a kind take it from the roster. */
export function listTokens(projects: ProjectStore, tokens: TokenStore, projectId: string): TokenInfo[] {
  const project = projects.requireProject(projectId);
  return tokens.list(projectId).map(info => ({ ...info, kind: info.kind ?? (project.sessions.find(s => s.label === info.label)?.kind === 'remote' ? 'remote' : 'member') }));
}

export const TOKEN_TOOL_NAMES = ['a2a_issue_token', 'a2a_revoke_token', 'a2a_list_tokens'] as const;
export type TokenToolName = (typeof TOKEN_TOOL_NAMES)[number];

export function isTokenTool(name: string): name is TokenToolName {
  return (TOKEN_TOOL_NAMES as readonly string[]).includes(name);
}

const VERBS: Record<TokenToolName, string> = { a2a_issue_token: 'issue', a2a_revoke_token: 'revoke', a2a_list_tokens: 'list' };

/**
 * The a2a_issue_token, a2a_revoke_token and a2a_list_tokens tools. Only the
 * project's orchestrator may call them (the caller is the pane the call comes
 * from). Issuing starts the daemon if needed and returns the token once, with
 * its expiry and where to reach the team.
 */
export async function runTokenTool(name: TokenToolName, args: Record<string, unknown>, tasks: TaskTools = new TaskTools(), ensure: typeof ensureDaemon = ensureDaemon): Promise<Record<string, unknown>> {
  const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
  if (!projectId) throw new Error('projectId is required');
  const label = typeof args.label === 'string' ? args.label.trim() : '';
  if (name !== 'a2a_list_tokens' && !label) throw new Error('label is required');
  const caller = tasks.caller(projectId);
  if (caller.label !== 'orchestrator') throw new Error(`Not allowed: only the orchestrator of project ${projectId} can ${VERBS[name]} tokens.`);
  const tokens = new TokenStore(tasks.projects.home);

  if (name === 'a2a_list_tokens') {
    return { projectId, tokens: listTokens(tasks.projects, tokens, projectId) };
  }
  if (name === 'a2a_revoke_token') {
    return { projectId, label, revoked: revokeRemoteToken(tasks.projects, tokens, projectId, label) };
  }
  const role = typeof args.role === 'string' ? args.role : undefined;
  const { token, created, expiresAt, previousValidUntil } = issueRemoteToken(tasks.projects, tokens, projectId, label, role, {
    ...(args.ttlDays !== undefined ? { ttlDays: args.ttlDays as number } : {}),
    ...(args.graceMinutes !== undefined ? { graceMinutes: args.graceMinutes as number } : {}),
  });
  const result: Record<string, unknown> = {
    projectId,
    label,
    token,
    expiresAt,
    scheme: 'Bearer',
    note: `Shown once; only its hash is kept. It expires at ${expiresAt}; issue again before then to rotate it. ${previousValidUntil ? `The previous token of ${label} keeps working until ${previousValidUntil}.` : 'Issuing again gives a new token and keeps this one working for the grace window.'} Send it as "Authorization: Bearer <token>". Requests from it are tasks from this remote member.`,
    newMember: created,
    ...(previousValidUntil ? { previousTokenValidUntil: previousValidUntil } : {}),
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
