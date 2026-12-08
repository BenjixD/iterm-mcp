import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/ProjectStore.js';
import TaskTools from '../../../src/TaskTools.js';
import { ensureMemberToken } from '../../../src/a2a/members.js';
import { type RemoteTokenOptions, TokenStore, hashToken, issueRemoteToken, revokeRemoteToken } from '../../../src/a2a/tokens.js';
import { isTokenTool, runTokenTool, TOKEN_TOOL_NAMES } from '../../../src/a2a/tokenTools.js';

/** Tool results are plain JSON; the tests check what they need. */
type Json = Record<string, any>;

let home: string;
let projects: ProjectStore;
let tokens: TokenStore;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-tok-'));
  projects = new ProjectStore(home);
  tokens = new TokenStore(home);
  projects.create({ name: 'Team', orchestratorSessionId: 'ORCH' });
  projects.addSession('team', { sessionId: 'API', label: 'api', kind: 'agent' });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const file = () => join(home, 'projects', 'team', 'a2a', 'tokens.json');

describe('issuing', () => {
  test('adds a remote member and returns a token whose hash only is stored, in a 0600 file', () => {
    const { token, member, created } = issueRemoteToken(projects, tokens, 'team', 'guest', 'Reviewer');
    expect(created).toBe(true);
    expect(token).toMatch(/^itm_[A-Za-z0-9_-]{40,}$/);
    expect(member).toMatchObject({ label: 'guest', kind: 'remote', sessionId: 'remote:guest', role: 'Reviewer' });
    expect(projects.get('team')!.sessions.find(s => s.label === 'guest')!.kind).toBe('remote');
    const text = readFileSync(file(), 'utf8');
    expect(text).not.toContain(token);
    expect(JSON.parse(text).tokens[0]).toMatchObject({ label: 'guest', sha256: hashToken(token) });
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });

  test('resolves a token to its label, and nothing else', () => {
    const a = issueRemoteToken(projects, tokens, 'team', 'a').token;
    const b = issueRemoteToken(projects, tokens, 'team', 'b').token;
    expect(tokens.resolve('team', a)).toBe('a');
    expect(tokens.resolve('team', b)).toBe('b');
    expect(tokens.resolve('team', 'itm_wrong')).toBeUndefined();
    expect(tokens.resolve('other', a)).toBeUndefined();
  });

  test('reuses the member; the old token stays valid for the grace window', () => {
    const first = issueRemoteToken(projects, tokens, 'team', 'guest', 'Reviewer');
    const second = issueRemoteToken(projects, tokens, 'team', 'guest');
    expect(second.created).toBe(false);
    expect(projects.get('team')!.sessions.filter(s => s.label === 'guest')).toHaveLength(1);
    expect(projects.get('team')!.sessions.find(s => s.label === 'guest')!.role).toBe('Reviewer');
    expect(tokens.resolve('team', first.token)).toBe('guest');
    expect(tokens.resolve('team', second.token)).toBe('guest');
    expect(second.previousValidUntil).toBeDefined();
  });

  test('graceMinutes 0 revokes the old token at once', () => {
    const first = issueRemoteToken(projects, tokens, 'team', 'guest');
    const second = issueRemoteToken(projects, tokens, 'team', 'guest', undefined, { graceMinutes: 0 });
    expect(tokens.resolve('team', first.token)).toBeUndefined();
    expect(tokens.resolve('team', second.token)).toBe('guest');
    expect(second.previousValidUntil).toBeUndefined();
  });

  test('the grace window defaults to 15 minutes', () => {
    issueRemoteToken(projects, tokens, 'team', 'guest');
    const before = Date.now();
    const second = issueRemoteToken(projects, tokens, 'team', 'guest');
    const after = Date.now();
    const until = Date.parse(second.previousValidUntil!);
    expect(until).toBeGreaterThanOrEqual(before + 15 * 60e3);
    expect(until).toBeLessThanOrEqual(after + 15 * 60e3);
  });

  test('ttlDays and graceMinutes are checked', () => {
    for (const ttlDays of [0, -1, 366, '30', NaN]) expect(() => issueRemoteToken(projects, tokens, 'team', 'g', undefined, { ttlDays } as RemoteTokenOptions)).toThrow(/ttlDays/);
    for (const graceMinutes of [-1, 1441, '5']) expect(() => issueRemoteToken(projects, tokens, 'team', 'g', undefined, { graceMinutes } as RemoteTokenOptions)).toThrow(/graceMinutes/);
    expect(projects.get('team')!.sessions.some(s => s.label === 'g')).toBe(false);
    expect(() => issueRemoteToken(projects, tokens, 'team', 'g', undefined, { ttlDays: 365, graceMinutes: 1440 })).not.toThrow();
  });

  test('refuses a pane member\'s label, "orchestrator", bad labels and unknown projects', () => {
    expect(() => issueRemoteToken(projects, tokens, 'team', 'api')).toThrow(/already taken by a agent member/);
    expect(() => issueRemoteToken(projects, tokens, 'team', 'orchestrator')).toThrow(/taken/);
    expect(() => issueRemoteToken(projects, tokens, 'team', 'a b')).toThrow(/label must be/);
    expect(() => issueRemoteToken(projects, tokens, 'team', '../x')).toThrow(/label must be/);
    expect(() => issueRemoteToken(projects, tokens, 'nope', 'guest')).toThrow(/Unknown project/);
  });
});

describe('revoking', () => {
  test('removes the token, keeps the member', () => {
    const { token } = issueRemoteToken(projects, tokens, 'team', 'guest');
    expect(revokeRemoteToken(projects, tokens, 'team', 'guest')).toBe(true);
    expect(tokens.resolve('team', token)).toBeUndefined();
    expect(projects.get('team')!.sessions.some(s => s.label === 'guest')).toBe(true);
    expect(revokeRemoteToken(projects, tokens, 'team', 'guest')).toBe(false);
  });
});

describe('the tools', () => {
  let pane: string;
  const tasks = () => new TaskTools({ projects, self: () => pane });

  test('names', () => {
    expect(TOKEN_TOOL_NAMES.every(isTokenTool)).toBe(true);
    expect(isTokenTool('task_send')).toBe(false);
  });

  test('only the orchestrator may issue or revoke', async () => {
    pane = 'API';
    await expect(runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks())).rejects.toThrow(/only the orchestrator/);
    await expect(runTokenTool('a2a_revoke_token', { projectId: 'team', label: 'guest' }, tasks())).rejects.toThrow(/only the orchestrator/);
    expect(projects.get('team')!.sessions.some(s => s.label === 'guest')).toBe(false);
  });

  test('issue returns the token once, with where to reach the members', async () => {
    pane = 'ORCH';
    let started: unknown;
    const ensure = async (options: unknown) => { started = options; return { pid: 1, port: 4242, startedAt: 'x', adminToken: 'a' }; };
    const before = Date.now();
    const result = (await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest', role: 'Reviewer' }, tasks(), ensure)) as Json;
    const after = Date.now();
    expect(started).toEqual({ home });
    expect(result).toMatchObject({ projectId: 'team', label: 'guest', scheme: 'Bearer', newMember: true, members: ['orchestrator', 'api'] });
    expect(result.agentUrlTemplate).toBe('http://127.0.0.1:4242/p/team/agents/<member>/');
    expect(tokens.resolve('team', result.token)).toBe('guest');
    expect(result.warning).toBeUndefined();
    expect(Date.parse(result.expiresAt)).toBeGreaterThanOrEqual(before + 30 * 24 * 3600e3);
    expect(Date.parse(result.expiresAt)).toBeLessThanOrEqual(after + 30 * 24 * 3600e3);
    const again = (await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks(), ensure)) as Json;
    expect(again.newMember).toBe(false);
    expect(again.token).not.toBe(result.token);
    expect(again.previousTokenValidUntil).toBeDefined();
    expect(tokens.resolve('team', result.token)).toBe('guest');
  });

  test('issue takes ttlDays and graceMinutes, and refuses values out of range', async () => {
    pane = 'ORCH';
    const ensure = async () => { throw new Error('x'); };
    const before = Date.now();
    const result = (await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest', ttlDays: 1 }, tasks(), ensure)) as Json;
    const after = Date.now();
    expect(Date.parse(result.expiresAt)).toBeGreaterThanOrEqual(before + 24 * 3600e3);
    expect(Date.parse(result.expiresAt)).toBeLessThanOrEqual(after + 24 * 3600e3);
    const again = (await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest', graceMinutes: 0 }, tasks(), ensure)) as Json;
    expect(tokens.resolve('team', result.token)).toBeUndefined();
    expect(again.previousTokenValidUntil).toBeUndefined();
    await expect(runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest', ttlDays: 366 }, tasks(), ensure)).rejects.toThrow(/ttlDays/);
    await expect(runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest', graceMinutes: 1441 }, tasks(), ensure)).rejects.toThrow(/graceMinutes/);
  });

  test('if the daemon cannot start, the token is still issued, with a warning', async () => {
    pane = 'ORCH';
    const result = (await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks(), async () => { throw new Error('no flags'); })) as Json;
    expect(tokens.resolve('team', result.token)).toBe('guest');
    expect(result.warning).toMatch(/daemon could not be started: no flags/);
    expect(result.agentUrlTemplate).toBeUndefined();
  });

  test('revoke removes the token', async () => {
    pane = 'ORCH';
    const result = (await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks(), async () => { throw new Error('x'); })) as Json;
    const revoked = (await runTokenTool('a2a_revoke_token', { projectId: 'team', label: 'guest' }, tasks())) as Json;
    expect(revoked).toEqual({ projectId: 'team', label: 'guest', revoked: true });
    expect(tokens.resolve('team', result.token)).toBeUndefined();
  });

  test('list shows labels with kind, dates and the grace window, and never a token or a hash', async () => {
    pane = 'ORCH';
    const ensure = async () => { throw new Error('x'); };
    ensureMemberToken('team', 'api', home);
    const issued = (await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks(), ensure)) as Json;
    await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks(), ensure);
    await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'solo' }, tasks(), ensure);
    const listed = (await runTokenTool('a2a_list_tokens', { projectId: 'team' }, tasks())) as Json;
    expect(listed.projectId).toBe('team');
    const byLabel = Object.fromEntries((listed.tokens as Array<Json>).map(t => [t.label, t]));
    expect(Object.keys(byLabel).sort()).toEqual(['api', 'guest', 'solo']);
    expect(byLabel.api).toMatchObject({ kind: 'member', graceOpen: false, expired: false });
    expect(byLabel.guest).toMatchObject({ kind: 'remote', graceOpen: true });
    expect(byLabel.solo).toMatchObject({ kind: 'remote', graceOpen: false });
    expect(byLabel.api.expiresAt).toBeNull();
    expect(Date.parse(byLabel.solo.expiresAt) - Date.parse(byLabel.solo.createdAt)).toBe(30 * 24 * 3600e3);
    const text = JSON.stringify(listed);
    expect(text).not.toContain(issued.token);
    expect(text).not.toContain(hashToken(issued.token));
    expect(text).not.toMatch(/sha256|itm_/);
  });

  test('list is for the orchestrator only', async () => {
    pane = 'API';
    await expect(runTokenTool('a2a_list_tokens', { projectId: 'team' }, tasks())).rejects.toThrow(/only the orchestrator .* can list tokens/);
  });

  test('need projectId and label', async () => {
    pane = 'ORCH';
    await expect(runTokenTool('a2a_issue_token', { label: 'x' }, tasks())).rejects.toThrow(/projectId is required/);
    await expect(runTokenTool('a2a_issue_token', { projectId: 'team' }, tasks())).rejects.toThrow(/label is required/);
  });
});

describe('expiry and rotation', () => {
  const DAY = 24 * 3600e3;
  let now: number;
  let clocked: TokenStore;
  beforeEach(() => {
    now = Date.parse('2026-01-01T00:00:00Z');
    clocked = new TokenStore(home, { now: () => now });
  });

  test('stores expiresAt; the token is valid until then, expired after', () => {
    const issued = clocked.issueDetailed('team', 'guest', { kind: 'remote', ttlDays: 2 });
    expect(issued.expiresAt).toBe('2026-01-03T00:00:00.000Z');
    expect(JSON.parse(readFileSync(file(), 'utf8')).tokens[0]).toMatchObject({ label: 'guest', kind: 'remote', expiresAt: issued.expiresAt });
    now += 2 * DAY - 1;
    expect(clocked.lookup('team', issued.token)).toEqual({ status: 'valid', label: 'guest', expiresAt: issued.expiresAt });
    now += 1;
    expect(clocked.lookup('team', issued.token)).toEqual({ status: 'expired', label: 'guest' });
    expect(clocked.resolve('team', issued.token)).toBeUndefined();
    expect(clocked.verify('team', 'guest', issued.token)).toBe(false);
    expect(clocked.lookup('team', 'itm_nope')).toEqual({ status: 'unknown' });
  });

  test('a rotated-out token works for graceMinutes, then is unknown', () => {
    const first = clocked.issue('team', 'guest', { kind: 'remote' });
    const second = clocked.issueDetailed('team', 'guest', { kind: 'remote', graceMinutes: 30 });
    expect(second.previousValidUntil).toBe('2026-01-01T00:30:00.000Z');
    expect(clocked.list('team')).toEqual([expect.objectContaining({ label: 'guest', graceOpen: true, graceEndsAt: '2026-01-01T00:30:00.000Z' })]);
    now += 29 * 60e3;
    expect(clocked.resolve('team', first)).toBe('guest');
    now += 60e3;
    expect(clocked.lookup('team', first)).toEqual({ status: 'unknown' });
    expect(clocked.resolve('team', second.token)).toBe('guest');
    expect(clocked.list('team')).toEqual([expect.objectContaining({ label: 'guest', graceOpen: false })]);
    clocked.issue('team', 'guest', { kind: 'remote' });
    expect(JSON.parse(readFileSync(file(), 'utf8')).tokens).toHaveLength(2);
  });

  test('rotating twice does not extend the first token\'s window; revoke removes tokens in a window too', () => {
    const first = clocked.issue('team', 'guest', { kind: 'remote' });
    now += 5 * 60e3;
    const second = clocked.issue('team', 'guest', { kind: 'remote', graceMinutes: 10 });
    now += 3 * 60e3;
    const third = clocked.issue('team', 'guest', { kind: 'remote', graceMinutes: 10 });
    now += 7 * 60e3 - 1;
    expect(clocked.resolve('team', first)).toBe('guest');
    now += 1;
    expect(clocked.resolve('team', first)).toBeUndefined();
    expect(clocked.resolve('team', second)).toBe('guest');
    expect(clocked.resolve('team', third)).toBe('guest');
    expect(clocked.revoke('team', 'guest')).toBe(true);
    for (const t of [second, third]) expect(clocked.resolve('team', t)).toBeUndefined();
  });

  test('an expired token is not kept in a grace window', () => {
    const first = clocked.issue('team', 'guest', { kind: 'remote', ttlDays: 1 });
    now += 2 * DAY;
    const second = clocked.issueDetailed('team', 'guest', { kind: 'remote' });
    expect(second.previousValidUntil).toBeUndefined();
    expect(clocked.lookup('team', first)).toEqual({ status: 'unknown' });
  });

  test('entries from before expiry existed expire 30 days after createdAt, or now without a createdAt', () => {
    mkdirSync(join(home, 'projects', 'team', 'a2a'), { recursive: true });
    writeFileSync(file(), JSON.stringify({ version: 1, tokens: [
      { label: 'dated', sha256: hashToken('itm_dated'), createdAt: '2025-12-10T00:00:00.000Z' },
      { label: 'undated', sha256: hashToken('itm_undated') },
    ] }));
    expect(clocked.lookup('team', 'itm_dated')).toEqual({ status: 'valid', label: 'dated', expiresAt: '2026-01-09T00:00:00.000Z' });
    expect(clocked.lookup('team', 'itm_undated')).toEqual({ status: 'expired', label: 'undated' });
    now = Date.parse('2026-01-09T00:00:00Z');
    expect(clocked.lookup('team', 'itm_dated').status).toBe('expired');
    expect(clocked.list('team').map(t => [t.label, t.expired])).toEqual([['dated', true], ['undated', true]]);
  });
});
