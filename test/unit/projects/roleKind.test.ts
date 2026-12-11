import { describe, expect, test } from '@jest/globals';
import { inferRoleKind, parseRoleKind, resolveRetire, resolveRoleKind, ROLE_KINDS, roleTitle, type RoleKind } from '../../../src/projects/roleKind.js';

describe('inferRoleKind', () => {
  test.each([
    ['coder-api', 'developer'],
    ['coder', 'developer'],
    ['dev-auth', 'developer'],
    ['developer', 'developer'],
    ['implement-cache', 'developer'],
    ['research', 'research'],
    ['researcher-1', 'research'],
    ['investigate-leak', 'research'],
    ['code-review', 'reviewer'],
    ['review-pr-12', 'reviewer'],
    ['pr-reviewer', 'reviewer'],
    ['qa', 'reviewer'],
    ['adversary', 'reviewer'],
    ['slack-bot', 'communicator'],
    ['jira-comms', 'communicator'],
    ['health-watch', 'watcher'],
    ['watcher', 'watcher'],
    ['lane-orchestrator', 'orchestrator'],
  ])('label %s is %s', (label, kind) => {
    expect(inferRoleKind(label)).toBe(kind);
  });

  test('research-adversary stays research: the first word that names a kind wins', () => {
    expect(inferRoleKind('research-adversary')).toBe('research');
    expect(inferRoleKind('adversary-research')).toBe('reviewer');
  });

  test('a label that names no kind falls back to the role line, else to none', () => {
    expect(inferRoleKind('api-auth', 'Reviews the coders\' PRs')).toBe('reviewer');
    expect(inferRoleKind('api-auth', 'Implements one work package in its own worktree')).toBe('developer');
    expect(inferRoleKind('api-auth', 'Challenges the researcher\'s findings')).toBe('research');
    expect(inferRoleKind('api-auth', 'Reads and posts Slack and Jira')).toBe('communicator');
    expect(inferRoleKind('api-auth', 'Owns the auth module')).toBeUndefined();
    expect(inferRoleKind('api-auth')).toBeUndefined();
    expect(inferRoleKind(undefined)).toBeUndefined();
  });

  test('the label wins over the role', () => {
    expect(inferRoleKind('coder-api', 'Reviews things')).toBe('developer');
  });

  test('does not match inside other words', () => {
    expect(inferRoleKind('scoder', 'Owns the preview pane')).toBeUndefined();
    expect(inferRoleKind('indev')).toBeUndefined();
  });
});

describe('parseRoleKind', () => {
  test('takes a kind in any case, and "worker" or nothing as none', () => {
    expect(parseRoleKind('Developer')).toBe('developer');
    expect(parseRoleKind(' research ')).toBe('research');
    expect(parseRoleKind(undefined)).toBeUndefined();
    expect(parseRoleKind('')).toBeUndefined();
    expect(parseRoleKind('worker')).toBeUndefined();
    for (const kind of ROLE_KINDS) expect(parseRoleKind(kind)).toBe(kind);
  });

  test('rejects anything else, listing the kinds', () => {
    expect(() => parseRoleKind('boss')).toThrow(/roleKind must be one of orchestrator, developer, research, reviewer, communicator, watcher/);
  });
});

describe('resolveRoleKind and roleTitle', () => {
  test('an explicit kind beats the guess', () => {
    expect(resolveRoleKind('watcher', 'coder-api')).toBe('watcher');
    expect(resolveRoleKind(undefined, 'coder-api')).toBe('developer');
    expect(resolveRoleKind(undefined, 'api')).toBeUndefined();
  });

  test('titles are capitalised words; no kind reads "Worker"', () => {
    expect(ROLE_KINDS.map(roleTitle)).toEqual(['Orchestrator', 'Developer', 'Research', 'Reviewer', 'Communicator', 'Watcher']);
    expect(roleTitle(undefined)).toBe('Worker');
  });
});

describe('resolveRetire', () => {
  test.each<[RoleKind, 'close' | 'keep']>([
    ['developer', 'close'],
    ['research', 'close'],
    ['reviewer', 'keep'],
    ['watcher', 'keep'],
    ['communicator', 'keep'],
  ])('a %s %ss when done, whatever the team default', (kind, expected) => {
    expect(resolveRetire('close', { kind })).toBe(expected);
  });

  test('a member with no kind, or the orchestrator kind, follows the team', () => {
    expect(resolveRetire('close', {})).toBe('close');
    expect(resolveRetire('close', { kind: 'orchestrator' })).toBe('close');
  });

  test('the member\'s own value wins over its kind\'s default', () => {
    expect(resolveRetire('close', { kind: 'developer', retire: 'keep' })).toBe('keep');
    expect(resolveRetire('close', { kind: 'reviewer', retire: 'close' })).toBe('close');
  });

  test('a team that keeps keeps everyone, even a member that says close', () => {
    expect(resolveRetire('keep', { kind: 'developer' })).toBe('keep');
    expect(resolveRetire('keep', { kind: 'developer', retire: 'close' })).toBe('keep');
  });
});
