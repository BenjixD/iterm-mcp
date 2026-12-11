import { describe, expect, test } from '@jest/globals';
import { handoffOf, isWork, writesFileOnly } from '../../../src/eval/work.js';

describe('isWork', () => {
  test.each([
    ['Read', { file_path: 'a' }, true],
    ['Grep', { pattern: 'a' }, true],
    ['Glob', { pattern: '*' }, true],
    ['Bash', { command: 'yarn build' }, true],
    ['shell', { command: 'git pull' }, true],
    ['read', { filePath: 'a' }, true],
    ['Write', { file_path: 'brief.md' }, false],
    ['Skill', { skill: 'iterm-spawn' }, false],
    ['mcp__iterm-mcp__launch_agents', {}, false],
    ['Bash', { command: "cat > /tmp/brief.md <<'EOF'\nrun the tests\nEOF" }, false],
    ['Bash', { command: 'cat src/a.ts | head' }, true],
    ['Bash', { command: 'echo hi > /tmp/b.md && yarn test' }, true],
  ])('%s %j -> %s', (name, input, work) => {
    expect(isWork(name, input)).toBe(work);
  });

  test('writesFileOnly looks only at one plain command', () => {
    expect(writesFileOnly('tee /tmp/brief.md <<EOF\nx\nEOF')).toBe(true);
    expect(writesFileOnly('cat src/a.ts')).toBe(false);
    expect(writesFileOnly('')).toBe(false);
  });
});

describe('handoffOf', () => {
  test('Claude Code tools', () => {
    expect(handoffOf('mcp__iterm-mcp__launch_agents', {})).toBe('launch');
    expect(handoffOf('mcp__iterm-mcp__launch_agent', {})).toBe('launch');
    expect(handoffOf('mcp__iterm-mcp__task_send', {})).toBe('task');
    expect(handoffOf('mcp__iterm-mcp__list_sessions', {})).toBeUndefined();
    expect(handoffOf('Task', {})).toBe('subagent');
    expect(handoffOf('Agent', {})).toBe('subagent');
    expect(handoffOf('Bash', { command: 'echo launch_agents' })).toBeUndefined();
  });

  test('opencode tools, with iterm-mcp called from execute code', () => {
    expect(handoffOf('subagent', {})).toBe('subagent');
    expect(handoffOf('execute', { code: 'return await tools["iterm-mcp"].launch_agents({ agents: [] })' })).toBe('launch');
    expect(handoffOf('execute', { code: 'await tools["iterm-mcp"].task_send({ to: "api", message: "x" })' })).toBe('task');
    expect(handoffOf('execute', { code: 'await tools["iterm-mcp"].list_sessions()' })).toBeUndefined();
    expect(handoffOf('skill', { id: 'iterm-spawn' })).toBeUndefined();
  });
});
