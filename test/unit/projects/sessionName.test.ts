import { describe, expect, test } from '@jest/globals';
import { orchestratorSessionName, shortProjectName, workerSessionName } from '../../../src/projects/sessionName.js';

describe('workerSessionName', () => {
  test('"<Kind>: <label> · <project>"', () => {
    expect(workerSessionName({ kind: 'developer', label: 'coder-api', projectName: 'Self-improve iterm-mcp' })).toBe('Developer: coder-api · Self-improve iterm-mcp');
    expect(workerSessionName({ kind: 'research', label: 'research-1', projectName: 'Big Thing' })).toBe('Research: research-1 · Big Thing');
  });

  test('no kind reads Worker; no project leaves it out', () => {
    expect(workerSessionName({ label: 'api', projectName: 'Team' })).toBe('Worker: api · Team');
    expect(workerSessionName({ kind: 'reviewer', label: 'review-12' })).toBe('Reviewer: review-12');
    expect(workerSessionName({ kind: 'reviewer', label: 'review-12', projectName: '  ' })).toBe('Reviewer: review-12');
  });

  test('a long project name is cut after the label, which is kept whole', () => {
    const name = workerSessionName({ kind: 'developer', label: 'coder-api', projectName: 'Self-improve the iterm-mcp setup end to end' });
    expect(name).toBe('Developer: coder-api · Self-improve the iterm-mcp…');
  });

  test('the same inputs give the same name, which is what keeps it stable across relaunch', () => {
    const input = { kind: 'developer' as const, label: 'coder-api', projectName: 'Self-improve iterm-mcp setup' };
    expect(workerSessionName(input)).toBe(workerSessionName({ ...input }));
  });
});

describe('orchestratorSessionName', () => {
  test('"Orchestrator: <project>"', () => {
    expect(orchestratorSessionName('Self-improve iterm-mcp')).toBe('Orchestrator: Self-improve iterm-mcp');
  });

  test('allows a longer project name than a worker does', () => {
    expect(orchestratorSessionName('Self-improve iterm-mcp setup, round two')).toBe('Orchestrator: Self-improve iterm-mcp setup, round two');
    expect(orchestratorSessionName('Self-improve the iterm-mcp setup end to end, round two')).toBe('Orchestrator: Self-improve the iterm-mcp setup end…');
  });
});

describe('shortProjectName', () => {
  test('short names pass; spaces collapse', () => {
    expect(shortProjectName('Team')).toBe('Team');
    expect(shortProjectName('  A   B ')).toBe('A B');
  });

  test('a long name is cut at a word and ends in an ellipsis within the limit', () => {
    const cut = shortProjectName('one two three four five six seven eight', 20);
    expect(cut).toBe('one two three four…');
    expect(cut.length).toBeLessThanOrEqual(20);
  });

  test('one long word is cut mid-word', () => {
    expect(shortProjectName('abcdefghijklmnopqrstuvwxyz', 10)).toBe('abcdefghi…');
  });
});
