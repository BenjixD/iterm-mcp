import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dropMemberToken, ensureMemberToken, memberToken, membersFile } from '../../../src/a2a/members.js';
import { TokenStore, hashToken, issueRemoteToken } from '../../../src/a2a/tokens.js';
import AgentLauncher from '../../../src/AgentLauncher.js';
import ProjectStore from '../../../src/ProjectStore.js';
import type { RunAppleScript } from '../../../src/ItermScript.js';

// The launcher otherwise runs ps to find which agent is running the tests.
process.env.ITERM_MCP_AGENT_COMMAND = 'claude';

let home: string;
let tokens: TokenStore;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-members-'));
  tokens = new TokenStore(home);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const tokensFile = () => join(home, 'projects', 'team', 'a2a', 'tokens.json');

const setExpiry = (label: string, expiresAt: string | undefined) => {
  const data = JSON.parse(readFileSync(tokensFile(), 'utf8'));
  for (const t of data.tokens) if (t.label === label) t.expiresAt = expiresAt;
  writeFileSync(tokensFile(), JSON.stringify(data));
};

describe('member token lifetime', () => {
  test('has no expiry, and ensureMemberToken keeps it however old it is', () => {
    const token = ensureMemberToken('team', 'api', home);
    const [entry] = JSON.parse(readFileSync(tokensFile(), 'utf8')).tokens;
    expect(entry).toMatchObject({ kind: 'member', expiresAt: null });
    const data = JSON.parse(readFileSync(tokensFile(), 'utf8'));
    data.tokens[0].createdAt = '2020-01-01T00:00:00.000Z';
    writeFileSync(tokensFile(), JSON.stringify(data));
    expect(tokens.resolve('team', token)).toBe('api');
    expect(ensureMemberToken('team', 'api', home)).toBe(token);
    expect(tokens.list('team')).toEqual([expect.objectContaining({ label: 'api', kind: 'member', expiresAt: null, expired: false })]);
  });

  test('a token that was revoked or expired (from an older entry) is replaced', () => {
    const token = ensureMemberToken('team', 'api', home);
    const data = JSON.parse(readFileSync(tokensFile(), 'utf8'));
    data.tokens[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(tokensFile(), JSON.stringify(data));
    expect(tokens.resolve('team', token)).toBeUndefined();
    const renewed = ensureMemberToken('team', 'api', home);
    expect(renewed).not.toBe(token);
    expect(tokens.resolve('team', renewed)).toBe('api');
  });
});

describe('member tokens', () => {
  test('ensureMemberToken mints a token: clear text in members.json (0600), sha256 in tokens.json', () => {
    const token = ensureMemberToken('team', 'api', home);
    expect(token).toMatch(/^itm_[A-Za-z0-9_-]{40,}$/);
    const file = membersFile('team', home);
    expect(file).toBe(join(home, 'projects', 'team', 'a2a', 'members.json'));
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ api: token });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const hashed = readFileSync(tokensFile(), 'utf8');
    expect(hashed).not.toContain(token);
    expect(JSON.parse(hashed).tokens).toEqual([expect.objectContaining({ label: 'api', sha256: hashToken(token) })]);
    expect(tokens.resolve('team', token)).toBe('api');
  });

  test('memberToken reads it, and is undefined for a member without one', () => {
    expect(memberToken('team', 'api', home)).toBeUndefined();
    const token = ensureMemberToken('team', 'api', home);
    expect(memberToken('team', 'api', home)).toBe(token);
    expect(memberToken('team', 'web', home)).toBeUndefined();
    expect(memberToken('other', 'api', home)).toBeUndefined();
  });

  test('ensureMemberToken keeps the token it already minted, and gives each member its own', () => {
    const first = ensureMemberToken('team', 'api', home);
    expect(ensureMemberToken('team', 'api', home)).toBe(first);
    const orchestrator = ensureMemberToken('team', 'orchestrator', home);
    expect(orchestrator).not.toBe(first);
    expect(tokens.resolve('team', first)).toBe('api');
    expect(tokens.resolve('team', orchestrator)).toBe('orchestrator');
    expect(JSON.parse(readFileSync(membersFile('team', home), 'utf8'))).toEqual({ api: first, orchestrator });
  });

  test('a token that is no longer accepted is replaced', () => {
    const first = ensureMemberToken('team', 'api', home);
    tokens.revoke('team', 'api');
    const second = ensureMemberToken('team', 'api', home);
    expect(second).not.toBe(first);
    expect(memberToken('team', 'api', home)).toBe(second);
    expect(tokens.resolve('team', second)).toBe('api');
    expect(tokens.resolve('team', first)).toBeUndefined();
  });

  test('dropMemberToken removes it from both files and leaves the others', () => {
    ensureMemberToken('team', 'api', home);
    const web = ensureMemberToken('team', 'web', home);
    expect(dropMemberToken('team', 'api', home)).toBe(true);
    expect(memberToken('team', 'api', home)).toBeUndefined();
    expect(tokens.has('team', 'api')).toBe(false);
    expect(memberToken('team', 'web', home)).toBe(web);
    expect(tokens.resolve('team', web)).toBe('web');
    expect(dropMemberToken('team', 'api', home)).toBe(false);
  });

  test('dropping the last token removes members.json; dropping in a project without any creates nothing', () => {
    ensureMemberToken('team', 'api', home);
    dropMemberToken('team', 'api', home);
    expect(existsSync(membersFile('team', home))).toBe(false);
    expect(dropMemberToken('nowhere', 'api', home)).toBe(false);
    expect(existsSync(join(home, 'projects', 'nowhere'))).toBe(false);
  });

  test('does not touch the tokens of remote members', () => {
    const projects = new ProjectStore(home);
    projects.create({ name: 'Team', orchestratorSessionId: 'ORCH' });
    const guest = issueRemoteToken(projects, tokens, 'team', 'guest').token;
    ensureMemberToken('team', 'api', home);
    dropMemberToken('team', 'api', home);
    expect(tokens.resolve('team', guest)).toBe('guest');
  });
});

describe('tokens follow the launcher', () => {
  const fast = { timeoutMs: 30, pollMs: 5, stableMs: 0 };
  const launcherFor = (store: ProjectStore) => new AgentLauncher(store, jest.fn<RunAppleScript>().mockResolvedValue(''), fast, { agentRunning: async () => false });

  test('launch registers the worker and mints its token; no project, no token', async () => {
    const store = new ProjectStore(home);
    const project = store.create({ name: 'Team' });
    const launcher = launcherFor(store);
    await launcher.launch({ sessionId: 'W-1', workingDirectory: home, label: 'api', projectId: project.id });
    const token = memberToken('team', 'api', home)!;
    expect(tokens.resolve('team', token)).toBe('api');
    await launcher.launch({ sessionId: 'W-2', workingDirectory: home, label: 'loose' });
    expect(existsSync(membersFile('team', home))).toBe(true);
    expect(JSON.parse(readFileSync(membersFile('team', home), 'utf8'))).toEqual({ api: token });
  });

  test('launch and relaunch rotate the token: a new one in members.json, the old one revoked at once', async () => {
    const store = new ProjectStore(home);
    const project = store.create({ name: 'Team' });
    const launcher = launcherFor(store);
    await launcher.launch({ sessionId: 'W-1', workingDirectory: home, label: 'api', projectId: project.id });
    const first = memberToken('team', 'api', home)!;
    await launcher.relaunch({ sessionId: 'W-1' });
    const second = memberToken('team', 'api', home)!;
    expect(second).not.toBe(first);
    expect(tokens.resolve('team', first)).toBeUndefined();
    expect(tokens.resolve('team', second)).toBe('api');
    await launcher.launch({ sessionId: 'W-1', workingDirectory: home, label: 'api', projectId: project.id });
    expect(tokens.resolve('team', second)).toBeUndefined();
  });

  test('a relaunch under a new label moves the token', async () => {
    const store = new ProjectStore(home);
    const project = store.create({ name: 'Team' });
    const launcher = launcherFor(store);
    await launcher.launch({ sessionId: 'W-1', workingDirectory: home, label: 'api', projectId: project.id });
    await launcher.relaunch({ sessionId: 'W-1', label: 'backend' });
    expect(memberToken('team', 'api', home)).toBeUndefined();
    expect(tokens.has('team', 'api')).toBe(false);
    expect(tokens.resolve('team', memberToken('team', 'backend', home)!)).toBe('backend');
  });
});
