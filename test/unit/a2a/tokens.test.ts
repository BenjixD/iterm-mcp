// @ts-nocheck
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/ProjectStore.js';
import EventLog from '../../../src/EventLog.js';
import TaskStore from '../../../src/TaskStore.js';
import TaskTools from '../../../src/TaskTools.js';
import { TokenStore, hashToken, isTokenTool, issueRemoteToken, revokeRemoteToken, runTokenTool, TOKEN_TOOL_NAMES } from '../../../src/a2a/tokens.js';

let home, projects, tokens;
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
    expect(projects.get('team').sessions.find(s => s.label === 'guest').kind).toBe('remote');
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

  test('reuses the member and replaces the old token', () => {
    const first = issueRemoteToken(projects, tokens, 'team', 'guest', 'Reviewer');
    const second = issueRemoteToken(projects, tokens, 'team', 'guest');
    expect(second.created).toBe(false);
    expect(projects.get('team').sessions.filter(s => s.label === 'guest')).toHaveLength(1);
    expect(projects.get('team').sessions.find(s => s.label === 'guest').role).toBe('Reviewer');
    expect(tokens.resolve('team', first.token)).toBeUndefined();
    expect(tokens.resolve('team', second.token)).toBe('guest');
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
    expect(projects.get('team').sessions.some(s => s.label === 'guest')).toBe(true);
    expect(revokeRemoteToken(projects, tokens, 'team', 'guest')).toBe(false);
  });
});

describe('the tools', () => {
  let pane;
  const tasks = () => new TaskTools({ store: new TaskStore(home), projects, events: new EventLog(home), self: () => pane });

  test('names', () => {
    expect(TOKEN_TOOL_NAMES.every(isTokenTool)).toBe(true);
    expect(isTokenTool('task_send')).toBe(false);
  });

  test('only the orchestrator may issue or revoke', async () => {
    pane = 'API';
    await expect(runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks())).rejects.toThrow(/only the orchestrator/);
    await expect(runTokenTool('a2a_revoke_token', { projectId: 'team', label: 'guest' }, tasks())).rejects.toThrow(/only the orchestrator/);
    expect(projects.get('team').sessions.some(s => s.label === 'guest')).toBe(false);
  });

  test('issue returns the token once, with where to reach the members', async () => {
    pane = 'ORCH';
    let started;
    const ensure = async (options) => { started = options; return { pid: 1, port: 4242, startedAt: 'x', adminToken: 'a' }; };
    const result = await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest', role: 'Reviewer' }, tasks(), ensure);
    expect(started).toEqual({ home });
    expect(result).toMatchObject({ projectId: 'team', label: 'guest', scheme: 'Bearer', newMember: true, members: ['orchestrator', 'api'] });
    expect(result.agentUrlTemplate).toBe('http://127.0.0.1:4242/p/team/agents/<member>/');
    expect(tokens.resolve('team', result.token)).toBe('guest');
    expect(result.warning).toBeUndefined();
    const again = await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks(), ensure);
    expect(again.newMember).toBe(false);
    expect(tokens.resolve('team', result.token)).toBeUndefined();
  });

  test('if the daemon cannot start, the token is still issued, with a warning', async () => {
    pane = 'ORCH';
    const result = await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks(), async () => { throw new Error('no flags'); });
    expect(tokens.resolve('team', result.token)).toBe('guest');
    expect(result.warning).toMatch(/daemon could not be started: no flags/);
    expect(result.agentUrlTemplate).toBeUndefined();
  });

  test('revoke removes the token', async () => {
    pane = 'ORCH';
    const result = await runTokenTool('a2a_issue_token', { projectId: 'team', label: 'guest' }, tasks(), async () => { throw new Error('x'); });
    const revoked = await runTokenTool('a2a_revoke_token', { projectId: 'team', label: 'guest' }, tasks());
    expect(revoked).toEqual({ projectId: 'team', label: 'guest', revoked: true });
    expect(tokens.resolve('team', result.token)).toBeUndefined();
  });

  test('need projectId and label', async () => {
    pane = 'ORCH';
    await expect(runTokenTool('a2a_issue_token', { label: 'x' }, tasks())).rejects.toThrow(/projectId is required/);
    await expect(runTokenTool('a2a_issue_token', { projectId: 'team' }, tasks())).rejects.toThrow(/label is required/);
  });
});
