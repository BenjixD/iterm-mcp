import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLog } from '../../../src/events/index.js';
import { type Member, type Project, ProjectStore } from '../../../src/projects/index.js';
import { retireIfDue, type RetireContext } from '../../../src/worktrees/index.js';
import { noteCompleted, rearmRetires, RETIRE_IDLE_MS } from '../../../src/worktrees/retire.js';
import { git, makeRepo, type TestRepo } from '../../helpers/gitRepo.js';

type Charter = NonNullable<Project['charter']>;
type CharterMember = Charter['members'][number];

let home: string;
let store: ProjectStore;
let log: EventLog;
let repo: TestRepo;
let clock: number;
let closed: string[];
let closeProblem: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-retire-'));
  store = new ProjectStore(home);
  log = new EventLog(home);
  repo = makeRepo();
  clock = 1_000_000;
  closed = [];
  closeProblem = undefined;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  repo.dispose();
});

const member = (id: string, extra: Partial<CharterMember> = {}): CharterMember => ({ id, role: 'r', agent: 'claude', worktree: true, checks: [], start: 'now', state: 'active', ...extra });

function setup(options: { retire?: Charter['retire']; members?: CharterMember[]; worktree?: boolean; agentSessionId?: string; claudeSessionId?: string | false; command?: string; roleKind?: Member['roleKind'] } = {}): { project: Project; member: Member } {
  const created = store.create({ name: 'Demo' });
  const file = join(home, 'projects.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.projects[0].charter = {
    template: 't', approval: 'orchestrator-only', retire: options.retire ?? 'close', external: 'ask', externalTools: [], externalRead: [],
    members: options.members ?? [member('coder-1')],
  };
  writeFileSync(file, JSON.stringify(data));
  const worktree = options.worktree === false ? undefined : repo.addWorktree('coder-1');
  store.addMember(created.id, {
    sessionId: 'PANE-1', label: 'coder-1', kind: 'agent', roleKind: options.roleKind ?? 'developer', workingDirectory: worktree?.path ?? repo.repo,
    ...(worktree ? { worktree } : {}), ...(options.agentSessionId ? { agentSessionId: options.agentSessionId } : {}),
    ...(options.claudeSessionId === false ? {} : { claudeSessionId: options.claudeSessionId ?? 'claude-conv-1' }), ...(options.command ? { command: options.command } : {}),
  });
  const project = store.get(created.id)!;
  return { project, member: project.sessions[0] };
}

const deps = () => ({ store, log, now: () => clock, closePane: async (id: string) => { closed.push(id); return closeProblem; } });
const idle = (extra: Partial<RetireContext> = {}) => (): RetireContext => ({ idle: true, openTasks: 0, summary: 'Done: opened the PR', ...extra });
const pending = (id: string) => existsSync(join(store.projectDir(id), 'retire.json')) ? JSON.parse(readFileSync(join(store.projectDir(id), 'retire.json'), 'utf8')) : {};
const attention = (id: string) => log.entries(id).filter(e => e.name === 'worker.attention').map(e => e.data);

function pushed(path: string, branch: string): void {
  writeFileSync(join(path, 'f.txt'), 'f');
  git(path, 'add', '.');
  git(path, 'commit', '-m', 'work');
  git(path, 'push', '-u', 'origin', branch);
}

describe('noteCompleted', () => {
  test('notes a worker of a team that retires finished workers', () => {
    const { project } = setup();
    noteCompleted(project, 'coder-1', store, () => clock);
    expect(pending(project.id)).toEqual({ 'coder-1': { completedAt: clock } });
  });

  test.each([
    ['a team that keeps its workers', { retire: 'keep' as const }],
    ['the watcher, whose job goes on', { members: [member('coder-1', { kind: 'watcher' })] }],
    ['a reviewer, who is on call for the next review', { members: [member('coder-1', { kind: 'reviewer' })] }],
    ['a communicator', { members: [member('coder-1', { kind: 'communicator' })] }],
    ['a developer whose own retire says keep', { members: [member('coder-1', { kind: 'developer', retire: 'keep' })] }],
    ['a team that keeps, whatever the member says', { retire: 'keep' as const, members: [member('coder-1', { kind: 'developer', retire: 'close' })] }],
    ['a member registered as a reviewer', { roleKind: 'reviewer' as const }],
    ['a member registered as a watcher', { roleKind: 'watcher' as const }],
    ['a label the charter does not list', { members: [member('other')] }],
  ])('notes nothing for %s', (_name, options) => {
    const { project } = setup(options);
    noteCompleted(project, 'coder-1', store, () => clock);
    expect(pending(project.id)).toEqual({});
  });

  test.each([
    ['a developer', { members: [member('coder-1', { kind: 'developer' })] }],
    ['a research member', { members: [member('coder-1', { kind: 'research' })] }],
    ['a reviewer whose own retire says close', { members: [member('coder-1', { kind: 'reviewer', retire: 'close' })] }],
    ['a member of no kind, registered as a developer', { members: [member('coder-1')] }],
  ])('notes %s', (_name, options) => {
    const { project } = setup(options);
    noteCompleted(project, 'coder-1', store, () => clock);
    expect(pending(project.id)).toEqual({ 'coder-1': { completedAt: clock } });
  });

  test('the charter\'s kind decides over the kind it was launched with', () => {
    const { project } = setup({ members: [member('coder-1', { kind: 'developer' })], roleKind: 'reviewer' });
    noteCompleted(project, 'coder-1', store, () => clock);
    expect(pending(project.id)).toEqual({ 'coder-1': { completedAt: clock } });
  });

  test('notes nothing for a project without a charter', () => {
    const project = store.create({ name: 'plain' });
    store.addMember(project.id, { sessionId: 'P', label: 'coder-1', kind: 'agent' });
    noteCompleted(store.get(project.id)!, 'coder-1', store, () => clock);
    expect(existsSync(join(store.projectDir(project.id), 'retire.json'))).toBe(false);
  });
});

describe('rearmRetires', () => {
  const finishedAt = (completedAt?: number, openTasks = 0) => () => ({ openTasks, ...(completedAt !== undefined ? { completedAt } : {}) });
  const addedAt = (m: Member) => Date.parse(m.addedAt);

  test('notes a worker whose newest task completed after it was registered, with the time it completed', () => {
    const { project, member: m } = setup();
    expect(rearmRetires(project, [m], finishedAt(addedAt(m) + 5_000), store)).toEqual(['coder-1']);
    expect(pending(project.id)).toEqual({ 'coder-1': { completedAt: addedAt(m) + 5_000 } });
  });

  test('leaves alone a worker that is already noted', () => {
    const { project, member: m } = setup();
    noteCompleted(project, 'coder-1', store, () => clock);
    expect(rearmRetires(project, [m], finishedAt(addedAt(m) + 5_000), store)).toEqual([]);
    expect(pending(project.id)).toEqual({ 'coder-1': { completedAt: clock } });
  });

  test('a member whose registration time is unreadable is not guessed at', () => {
    const { project, member: m } = setup();
    expect(rearmRetires(project, [{ ...m, addedAt: 'unknown' }], finishedAt(1_000), store)).toEqual([]);
  });

  test.each([
    ['a task still open', finishedAt(Date.now() + 5_000, 1)],
    ['no completed newest task', finishedAt(undefined)],
    ['a completion from before it was registered (it was resumed since)', finishedAt(1_000)],
  ])('notes nothing for %s', (_name, finished) => {
    const { project, member: m } = setup();
    expect(rearmRetires(project, [m], finished, store)).toEqual([]);
    expect(existsSync(join(store.projectDir(project.id), 'retire.json'))).toBe(false);
  });

  test.each([
    ['a team that keeps its workers', { retire: 'keep' as const }],
    ['the watcher', { members: [member('coder-1', { kind: 'watcher' })] }],
    ['a reviewer', { members: [member('coder-1', { kind: 'reviewer' })] }],
    ['a member registered as a reviewer', { roleKind: 'reviewer' as const }],
    ['a label the charter does not list', { members: [member('other')] }],
  ])('notes nothing for %s', (_name, options) => {
    const { project, member: m } = setup(options);
    expect(rearmRetires(project, [m], finishedAt(Date.now() + 5_000), store)).toEqual([]);
    expect(existsSync(join(store.projectDir(project.id), 'retire.json'))).toBe(false);
  });
});

describe('retireIfDue', () => {
  test('does nothing for a worker that did not complete a task', async () => {
    const { project, member: m } = setup();
    expect(await retireIfDue(project, m, idle(), deps())).toBe('none');
    expect(closed).toEqual([]);
  });

  test('waits 60 s of idle after the completion, and while it has another open task or is not idle', async () => {
    const { project, member: m } = setup();
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS - 1;
    expect(await retireIfDue(project, m, idle(), deps())).toBe('waiting');
    clock += 1;
    expect(await retireIfDue(project, m, idle({ openTasks: 1 }), deps())).toBe('waiting');
    expect(await retireIfDue(project, m, idle({ idle: false }), deps())).toBe('waiting');
    expect(await retireIfDue(project, m, idle({ lastWorkAt: clock - 5_000 }), deps())).toBe('waiting');
    expect(closed).toEqual([]);
  });

  test('retires a clean, pushed worker: closes the pane, removes the worktree, keeps the branch, records how to resume, tells the orchestrator', async () => {
    const { project, member: m } = setup({ agentSessionId: 'ses_abc', members: [member('coder-1', { agent: 'opencode' })] });
    pushed(m.worktree!.path, m.worktree!.branch);
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;

    const result = await retireIfDue(project, m, idle({ pr: 'https://github.com/o/r/pull/7' }), deps());

    expect(result).toBe('retired');
    expect(closed).toEqual(['PANE-1']);
    expect(existsSync(m.worktree!.path)).toBe(false);
    expect(git(repo.repo, 'branch', '--list', m.worktree!.branch)).toContain(m.worktree!.branch);
    const after = store.get(project.id)!;
    expect(after.sessions).toEqual([]);
    expect(after.charter!.members[0]).toMatchObject({
      state: 'retired',
      resume: { agent: 'opencode', sessionId: 'ses_abc', branch: m.worktree!.branch, summary: 'Done: opened the PR', retiredAt: new Date(clock).toISOString() },
    });
    expect(pending(project.id)).toEqual({});
    const history = readFileSync(join(store.projectDir(project.id), 'HISTORY.md'), 'utf8');
    expect(history).toContain('# Demo — history');
    expect(history).toMatch(/- \d{4}-\d\d-\d\d \d\d:\d\d coder-1 retired: Done: opened the PR \(branch feat\/coder-1, PR https:\/\/github.com\/o\/r\/pull\/7\)\. Resume: opencode --session ses_abc\./);
    expect(attention(project.id)).toEqual([expect.objectContaining({
      kind: 'retired', label: 'coder-1', sessionId: 'PANE-1', branch: 'feat/coder-1', pr: 'https://github.com/o/r/pull/7', confidence: 'confirmed',
      reason: expect.stringContaining('launch_agents member "coder-1" (opencode --session ses_abc)'),
    })]);
  });

  test('a Claude worker without a recorded session id is blocked: it could not be resumed', async () => {
    const { project, member: m } = setup({ worktree: false, claudeSessionId: false });
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;
    expect(await retireIfDue(project, m, idle(), deps())).toBe('blocked');
    expect(closed).toEqual([]);
    expect(attention(project.id)[0]).toMatchObject({ kind: 'retire-blocked', reason: expect.stringContaining('its claude session id was not recorded') });
  });

  describe('a charter member that leaves the agent to the default', () => {
    const open = { members: [member('coder-1', { agent: undefined })] };
    const retire = async (options: Parameters<typeof setup>[0]) => {
      const { project, member: m } = setup({ worktree: false, ...options });
      noteCompleted(project, 'coder-1', store, () => clock);
      clock += RETIRE_IDLE_MS;
      const result = await retireIfDue(project, m, idle(), deps());
      return { result, resume: store.get(project.id)!.charter!.members[0].resume };
    };

    test('is resumed with the CLI that was launched: opencode, from the recorded command', async () => {
      const { result, resume } = await retire({ ...open, command: '/usr/local/bin/opencode', agentSessionId: 'ses_x' });
      expect(result).toBe('retired');
      expect(resume).toMatchObject({ agent: 'opencode', sessionId: 'ses_x' });
    });

    test('claude, with the session id the launcher recorded', async () => {
      const { result, resume } = await retire({ ...open, command: 'claude', claudeSessionId: '3f2b9c1e-0000-4000-8000-000000000000' });
      expect(result).toBe('retired');
      expect(resume).toMatchObject({ agent: 'claude', sessionId: '3f2b9c1e-0000-4000-8000-000000000000' });
    });

    test('with no recorded command, an opencode session id says which CLI it was', async () => {
      expect((await retire({ ...open, agentSessionId: 'ses_x' })).resume).toMatchObject({ agent: 'opencode' });
    });

    test('with nothing recorded it is Claude, with the id the launcher recorded', async () => {
      expect((await retire({ ...open })).resume).toMatchObject({ agent: 'claude', sessionId: 'claude-conv-1' });
    });

    test('the recorded command wins over the charter', async () => {
      const { resume } = await retire({ members: [member('coder-1', { agent: 'claude' })], command: 'opencode', agentSessionId: 'ses_x' });
      expect(resume).toMatchObject({ agent: 'opencode', sessionId: 'ses_x' });
    });
  });

  test('an opencode worker without a recorded session id is blocked: it could not be resumed', async () => {
    const { project, member: m } = setup({ worktree: false, members: [member('coder-1', { agent: 'opencode' })] });
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;
    expect(await retireIfDue(project, m, idle(), deps())).toBe('blocked');
    expect(closed).toEqual([]);
  });

  test('unpushed work blocks it: nothing closes, the orchestrator is told once, and it retires after the push', async () => {
    const { project, member: m } = setup({ agentSessionId: 'ses_abc' });
    writeFileSync(join(m.worktree!.path, 'f.txt'), 'f');
    git(m.worktree!.path, 'add', '.');
    git(m.worktree!.path, 'commit', '-m', 'work');
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;

    expect(await retireIfDue(project, m, idle(), deps())).toBe('blocked');
    expect(closed).toEqual([]);
    expect(existsSync(m.worktree!.path)).toBe(true);
    expect(attention(project.id)).toEqual([expect.objectContaining({ kind: 'retire-blocked', label: 'coder-1', reason: expect.stringContaining('is not on origin: push it') })]);

    // Looked at again only after a minute, and the same reason is not reported twice.
    clock += 30_000;
    expect(await retireIfDue(project, m, idle(), deps())).toBe('waiting');
    clock += 30_000;
    expect(await retireIfDue(project, m, idle(), deps())).toBe('blocked');
    expect(attention(project.id)).toHaveLength(1);

    git(m.worktree!.path, 'push', '-u', 'origin', m.worktree!.branch);
    clock += 60_000;
    expect(await retireIfDue(project, m, idle(), deps())).toBe('retired');
    expect(closed).toEqual(['PANE-1']);
    expect(attention(project.id).map(e => e.kind)).toEqual(['retire-blocked', 'retired']);
  });

  test('an uncommitted file blocks it and survives', async () => {
    const { project, member: m } = setup();
    pushed(m.worktree!.path, m.worktree!.branch);
    writeFileSync(join(m.worktree!.path, 'wip.txt'), 'dirty');
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;
    expect(await retireIfDue(project, m, idle(), deps())).toBe('blocked');
    expect(readFileSync(join(m.worktree!.path, 'wip.txt'), 'utf8')).toBe('dirty');
    expect(closed).toEqual([]);
  });

  test('looks again before closing: a task that arrived during the git checks stops the retire', async () => {
    const { project, member: m } = setup({ worktree: false });
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;
    let asked = 0;
    const context = (): RetireContext => ({ idle: true, openTasks: ++asked > 1 ? 1 : 0 });
    expect(await retireIfDue(project, m, context, deps())).toBe('waiting');
    expect(asked).toBe(2);
    expect(closed).toEqual([]);
    expect(store.get(project.id)!.charter!.members[0].state).toBe('active');
    expect(pending(project.id)).toHaveProperty('coder-1');
  });

  test('records the way back on the charter before the pane is closed', async () => {
    const { project, member: m } = setup({ worktree: false });
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;
    let seen: unknown;
    const closePane = async () => { seen = store.get(project.id)!.charter!.members[0]; return undefined; };
    expect(await retireIfDue(project, m, idle(), { ...deps(), closePane })).toBe('retired');
    expect(seen).toMatchObject({ state: 'retired', resume: { agent: 'claude' } });
  });

  test('the resume command quotes a session name', async () => {
    const { project, member: m } = setup({ worktree: false, claudeSessionId: "it's $HOME" });
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;
    await retireIfDue(project, m, idle(), deps());
    expect(attention(project.id)[0]).toMatchObject({ reason: expect.stringContaining(`claude --resume 'it'\\''s $HOME'`) });
  });

  test('a pane that cannot be closed blocks it, with nothing recorded as retired', async () => {
    const { project, member: m } = setup({ worktree: false });
    noteCompleted(project, 'coder-1', store, () => clock);
    clock += RETIRE_IDLE_MS;
    closeProblem = 'iTerm is busy';
    expect(await retireIfDue(project, m, idle(), deps())).toBe('blocked');
    expect(store.get(project.id)!.sessions).toHaveLength(1);
    expect(store.get(project.id)!.charter!.members[0]).toEqual(expect.not.objectContaining({ resume: expect.anything() }));
    expect(store.get(project.id)!.charter!.members[0].state).toBe('active');
  });

  test('a team that stopped retiring drops the pending note', async () => {
    const { project, member: m } = setup();
    noteCompleted(project, 'coder-1', store, () => clock);
    const keep = { ...project, charter: { ...project.charter!, retire: 'keep' as const } };
    expect(await retireIfDue(keep, m, idle(), deps())).toBe('none');
    expect(pending(project.id)).toEqual({});
  });

  test('a reviewer noted by an older daemon is not retired: its pane stays open and the note is dropped', async () => {
    const { project, member: m } = setup({ members: [member('coder-1', { kind: 'reviewer' })] });
    writeFileSync(join(store.projectDir(project.id), 'retire.json'), JSON.stringify({ 'coder-1': { completedAt: clock - RETIRE_IDLE_MS * 2 } }));
    expect(await retireIfDue(project, m, idle(), deps())).toBe('none');
    expect(closed).toEqual([]);
    expect(pending(project.id)).toEqual({});
  });
});
