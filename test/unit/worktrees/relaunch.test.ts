import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AgentLauncher from '../../../src/agents/AgentLauncher.js';
import { ProjectStore } from '../../../src/projects/index.js';
import type { RunAppleScript } from '../../../src/terminal/applescript.js';
import { prepareWorktreeWith } from '../../../src/worktrees/prepare.js';
import { git, makeRepo, type TestRepo } from '../../helpers/gitRepo.js';

process.env.ITERM_MCP_AGENT_COMMAND = 'claude';

let home: string;
let repo: TestRepo;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-relaunch-'));
  repo = makeRepo();
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  repo.dispose();
});

describe('a crashed coder with a worktree', () => {
  test('relaunch_agent restarts it in the same worktree and keeps its uncommitted files', async () => {
    const store = new ProjectStore(home);
    const project = store.create({ name: 'Team' });
    const prepared = await prepareWorktreeWith({ workingDirectory: repo.repo, label: 'coder-1', worktree: true });
    store.addMember(project.id, { sessionId: 'P1', label: 'coder-1', kind: 'agent', workingDirectory: prepared.workingDirectory, worktree: prepared.worktree });
    writeFileSync(join(prepared.workingDirectory, 'wip.txt'), 'unsaved work');
    const headBefore = git(prepared.workingDirectory, 'rev-parse', 'HEAD');

    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const launcher = new AgentLauncher(store, runner, { timeoutMs: 30, pollMs: 5, stableMs: 0, quitWaitMs: 5 }, { agentRunning: async () => false });
    const again = await launcher.relaunch({ sessionId: 'P1' });

    expect(again.workingDirectory).toBe(prepared.workingDirectory);
    expect(again.commandLine).toContain(`cd '${prepared.workingDirectory}' && claude`);
    expect(readFileSync(join(prepared.workingDirectory, 'wip.txt'), 'utf8')).toBe('unsaved work');
    expect(git(prepared.workingDirectory, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(git(repo.repo, 'worktree', 'list')).toContain(prepared.workingDirectory);
    expect(existsSync(prepared.workingDirectory)).toBe(true);
    expect(store.get(project.id)!.sessions[0].worktree).toEqual(prepared.worktree);
  });
});
