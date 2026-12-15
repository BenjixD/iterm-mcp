import { describe, expect, test } from '@jest/globals';
import { normalizeSessionId, ownPaneId, paneFromItermSessionId } from '../../../src/terminal/ownPane.js';

describe('normalizeSessionId', () => {
  test('empty and missing mean "the current pane"', () => {
    for (const value of [undefined, null, '', '  ']) expect(normalizeSessionId(value)).toBeUndefined();
  });

  test('accepts $ITERM_SESSION_ID as is, and rejects unsafe ids', () => {
    expect(normalizeSessionId('w0t1p0:9B3C-1')).toBe('9B3C-1');
    expect(normalizeSessionId(' 9B3C-1 ')).toBe('9B3C-1');
    expect(() => normalizeSessionId('bad"id')).toThrow('Invalid session id');
  });
});

describe('ownPaneId', () => {
  test('is the pane in ITERM_SESSION_ID, or undefined outside iTerm', () => {
    expect(paneFromItermSessionId('w0t1p0:9B3C-1')).toBe('9B3C-1');
    expect(ownPaneId({ ITERM_SESSION_ID: 'w0t1p0:9B3C-1' })).toBe('9B3C-1');
    expect(ownPaneId({})).toBeUndefined();
    expect(ownPaneId({ ITERM_SESSION_ID: 'w0t1p0:bad"id' })).toBeUndefined();
  });
});
