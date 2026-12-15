import { describe, expect, test } from '@jest/globals';
import { paneRow, paneTextReply } from '../../../src/mcp/replies.js';

describe('paneRow', () => {
  test('keeps isCurrent only when true', () => {
    expect(paneRow({ sessionId: 'a', isCurrent: false })).toEqual({ sessionId: 'a' });
    expect(paneRow({ sessionId: 'a', isCurrent: true })).toEqual({ sessionId: 'a', isCurrent: true });
  });
});

describe('read_terminal_output replies', () => {
  test('a pane with nothing to show says so instead of returning empty text, which clients show as null', () => {
    for (const raw of ['', '\n  \n']) expect(paneTextReply(raw)).toMatch(/^\[iterm-mcp: the pane has no text to show/);
  });

  test('text is returned as is', () => {
    expect(paneTextReply('hello')).toBe('hello');
  });
});
