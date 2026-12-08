import { describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import BriefWatcher, { briefMessage, claudeReadyForInput } from '../../../src/agents/BriefWatcher.js';
import SessionIO from '../../../src/terminal/SessionIO.js';

const fixture = (name: string) => readFileSync(new URL(`../../fixtures/${name}.txt`, import.meta.url), 'utf8');

describe('claudeReadyForInput', () => {
  test('false at a trust dialog', () => {
    expect(claudeReadyForInput('Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No')).toBe(false);
  });
  test('false at a plain shell prompt', () => {
    expect(claudeReadyForInput('~/repo ❯ claude --name x')).toBe(false);
  });
  test('true at the Claude input box', () => {
    expect(claudeReadyForInput('╭──────╮\n│ > │\n╰──────╯\n  ? for shortcuts')).toBe(true);
  });
  test('true at the real Claude Code 2.1.337 input box (accept edits footer, effort line)', () => {
    expect(claudeReadyForInput(fixture('claude-2.1.337-ready-accept-edits'))).toBe(true);
    expect(claudeReadyForInput('  ▝▝   ▝▝   ~/repo\n                  ◐ medium · /effort\n────── name ─\n❯ Try "x"\n──────')).toBe(true);
  });
  test('false at the real 2.1.337 trust question and at a permission prompt', () => {
    expect(claudeReadyForInput(fixture('claude-2.1.337-trust-prompt'))).toBe(false);
    expect(claudeReadyForInput(fixture('claude-2.1.337-permission-read'))).toBe(false);
  });
  test('brief message points at the file', () => {
    expect(briefMessage('/b.md')).toContain('/b.md');
  });
});

describe('pane reads while an agent starts', () => {
  test('checkOpencodeStart reads only the bottom of the pane, not its scrollback', async () => {
    const scripts: string[] = [];
    const runner = async (script: string) => { scripts.push(script); return ''; };
    const watcher = new BriefWatcher(new SessionIO(runner), { timeoutMs: 30, pollMs: 5 });
    await watcher.checkOpencodeStart('PANE-1');
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts.every(s => s.includes('return my tailText(contents, 200)'))).toBe(true);
  });
});
