import { describe, expect, test } from '@jest/globals';
import type { FanoutResult } from '../../../src/agents/index.js';
import { fanoutReply, paneRow, paneTextReply, projectView, tidyPaneText } from '../../../src/mcp/replies.js';

const project = {
  id: 'p', name: 'P', description: 'd', context: 'long team context', orchestratorSessionId: 'o', orchestratorAgentSessionId: 'ses_x', contextId: 'c', createdAt: 't',
  sessions: [],
};
const member = { sessionId: 's1', label: 'a', kind: 'agent' as const, workingDirectory: '/w', briefPath: '/b.md', role: 'r', agentSessionId: 'ses_a', skills: [{ name: 'n', description: 'd' }], addedAt: 't' };

describe('projectView', () => {
  test('leaves out the team context, bookkeeping ids, skills and briefs', () => {
    const view = projectView(project, [{ ...member, alive: true }]);
    expect(view).toEqual({
      id: 'p', name: 'P', description: 'd', orchestratorSessionId: 'o', contextId: 'c', createdAt: 't',
      sessions: [{ sessionId: 's1', label: 'a', kind: 'agent', workingDirectory: '/w', role: 'r' }],
    });
  });

  test('marks a closed pane alive: false, and keeps recent output', () => {
    const [s] = projectView(project, [{ ...member, alive: false, recentOutput: 'x', looksScrolled: true }]).sessions;
    expect(s).toMatchObject({ alive: false, recentOutput: 'x', looksScrolled: true });
  });
});

describe('paneRow', () => {
  test('keeps isCurrent only when true', () => {
    expect(paneRow({ sessionId: 'a', isCurrent: false })).toEqual({ sessionId: 'a' });
    expect(paneRow({ sessionId: 'a', isCurrent: true })).toEqual({ sessionId: 'a', isCurrent: true });
  });
});

describe('fanoutReply', () => {
  const result = { sessionId: 's', label: 'dev', sessionName: 'Developer: dev', workingDirectory: '/w', commandLine: 'opencode' };
  const reply = (launch: Record<string, unknown>) =>
    fanoutReply({ entries: [{ launch: { ok: true, result: { ...result, ...launch } } }] } as unknown as FanoutResult, true);

  test('an agent whose brief was not seen going in says so, instead of looking like one that is starting', () => {
    const out = reply({ briefPath: '/b.md', briefSubmitted: false });
    expect(out).toContain('"briefSent":false');
    expect(out).toContain('1 not seen taking the brief');
  });

  test('an agent that took its brief, or had none to take, is not flagged', () => {
    for (const out of [reply({ briefPath: '/b.md', briefSubmitted: true }), reply({})]) {
      expect(out).not.toContain('briefSent');
      expect(out).not.toContain('not seen taking');
    }
  });
});

describe('read_terminal_output replies', () => {
  const emptyOpencodeScreen = ['', '  ┃', '  ┃  Build · Claude Sonnet 5.5 Anthropic', '  ╹' + '▀'.repeat(80), '  …/repo  ctrl+p commands'].join('\n');

  test('a pane with nothing to show says so instead of returning empty text, which clients show as null', () => {
    for (const raw of ['', '\n  \n', emptyOpencodeScreen]) {
      const { text, scrolled } = tidyPaneText(raw, 20);
      expect(text.trim()).toBe('');
      expect(paneTextReply(text, scrolled)).toMatch(/^\[iterm-mcp: the pane has no text to show/);
    }
  });

  test('text is returned as is, with a note when the pane is scrolled up', () => {
    expect(paneTextReply('hello', false)).toBe('hello');
    expect(paneTextReply('hello', true)).toMatch(/^hello\n\[iterm-mcp: "Jump to bottom"/);
  });
});
