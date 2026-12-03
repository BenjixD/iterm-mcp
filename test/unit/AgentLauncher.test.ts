import { describe, expect, test } from '@jest/globals';
import AgentLauncher from '../../src/AgentLauncher.js';
import ProjectStore from '../../src/ProjectStore.js';

const build = (dir: string, cmd: string, extra?: string, brief?: string, name?: string, addDir?: string) =>
  new AgentLauncher(new ProjectStore('/nonexistent'), async () => '').buildCommandLine(dir, cmd, extra, brief, name, addDir, {});

describe('buildCommandLine brief placement', () => {
  test('addDir + brief: -- precedes the brief so --add-dir does not swallow it', () => {
    expect(build('/r', 'claude', undefined, '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && claude --name 'N' --add-dir '/p' -- "$(cat '/b.md')"`);
  });

  test('addDir + extraArgs + brief', () => {
    expect(build('/r', 'claude', '--permission-mode plan', '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && claude --name 'N' --add-dir '/p' --permission-mode plan -- "$(cat '/b.md')"`);
  });

  test('extraArgs already ending in -- does not get a second --', () => {
    expect(build('/r', 'claude', '--model x --', '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && claude --name 'N' --add-dir '/p' --model x -- "$(cat '/b.md')"`);
    expect(build('/r', 'claude', '--', '/b.md'))
      .toBe(`cd '/r' && claude -- "$(cat '/b.md')"`);
  });

  test('without addDir the brief still follows --', () => {
    expect(build('/r', 'claude', undefined, '/b.md'))
      .toBe(`cd '/r' && claude -- "$(cat '/b.md')"`);
  });

  test('no brief: no --', () => {
    expect(build('/r', 'claude', '--model x', undefined, 'N', '/p'))
      .toBe(`cd '/r' && claude --name 'N' --add-dir '/p' --model x`);
  });

  test('non-claude command is left alone', () => {
    expect(build('/r', 'bash', '-x', '/b.md', 'N', '/p'))
      .toBe(`cd '/r' && bash -x "$(cat '/b.md')"`);
  });
});
