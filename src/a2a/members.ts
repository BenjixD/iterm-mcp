import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withProjectLock } from '../EventLog.js';
import { defaultHome } from '../ProjectStore.js';
import { MEMBER_RENEW_BEFORE_MS, MEMBER_TOKEN_TTL_DAYS, TokenStore } from './tokens.js';

/**
 * Bearer tokens of the local members (docs/a2a-local.md, "Member tokens").
 * Every pane member, the orchestrator included, has one. Its sha256 is in
 * tokens.json like a remote member's, and the token itself is in
 * $ITERM_MCP_HOME/projects/<id>/a2a/members.json (mode 0600, only the same
 * user can read it) as { <label>: token }, so the task tools, which run in
 * the iterm-mcp process of the member's pane, can present it to the daemon.
 *
 * A member token lasts 7 days. It is rotated (the old one revoked at once)
 * whenever the member is launched or relaunched, and renewed silently by
 * ensureMemberToken while the member is active.
 */

export function membersFile(projectId: string, home: string = defaultHome()): string {
  return join(home, 'projects', projectId, 'a2a', 'members.json');
}

function readMembers(file: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const out: Record<string, string> = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [label, token] of Object.entries(parsed)) if (typeof token === 'string' && token) out[label] = token;
    }
    return out;
  } catch {
    return {};
  }
}

function writeMembers(file: string, members: Record<string, string>): void {
  if (Object.keys(members).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(members, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

/** The member's token as members.json holds it, or undefined if it has none. */
export function memberToken(projectId: string, label: string, home: string = defaultHome()): string | undefined {
  return readMembers(membersFile(projectId, home))[label];
}

/**
 * The member's token, minted if it has none, if the one in members.json is no
 * longer accepted (revoked or expired), or if it has less than a day left.
 * Otherwise calling it again returns the same token. A new token replaces the
 * old one at once.
 */
export function ensureMemberToken(projectId: string, label: string, home: string = defaultHome()): string {
  return issueMemberToken(projectId, label, home, false);
}

/** A new token for the member, written to members.json; the old one stops working at once. For every launch and relaunch. */
export function rotateMemberToken(projectId: string, label: string, home: string = defaultHome()): string {
  return issueMemberToken(projectId, label, home, true);
}

function issueMemberToken(projectId: string, label: string, home: string, force: boolean): string {
  const file = membersFile(projectId, home);
  const tokens = new TokenStore(home);
  return withProjectLock(join(home, 'projects', projectId), () => {
    const members = readMembers(file);
    const current = members[label];
    if (!force && current) {
      const check = tokens.lookup(projectId, current);
      if (check.status === 'valid' && check.label === label && Date.parse(check.expiresAt) - Date.now() >= MEMBER_RENEW_BEFORE_MS) return current;
    }
    const token = tokens.issue(projectId, label, { kind: 'member', ttlDays: MEMBER_TOKEN_TTL_DAYS, graceMinutes: 0 });
    writeMembers(file, { ...members, [label]: token });
    return token;
  });
}

/** Removes the member's token from members.json and tokens.json. True if it had one. */
export function dropMemberToken(projectId: string, label: string, home: string = defaultHome()): boolean {
  const file = membersFile(projectId, home);
  const tokens = new TokenStore(home);
  if (memberToken(projectId, label, home) === undefined && !tokens.has(projectId, label)) return false;
  return withProjectLock(join(home, 'projects', projectId), () => {
    const { [label]: held, ...rest } = readMembers(file);
    if (held !== undefined) writeMembers(file, rest);
    return tokens.revoke(projectId, label) || held !== undefined;
  });
}
