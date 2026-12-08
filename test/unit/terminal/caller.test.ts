import { describe, expect, test } from '@jest/globals';
import { normalizeSessionId, ownSessionId } from '../../../src/terminal/caller.js';

describe('caller', () => {
  test('ownSessionId reads the UUID from ITERM_SESSION_ID', () => {
    expect(ownSessionId({ ITERM_SESSION_ID: 'w0t1p0:9B3C-AA' })).toBe('9B3C-AA');
    expect(ownSessionId({})).toBeUndefined();
    expect(ownSessionId({ ITERM_SESSION_ID: 'w0t0p0:bad"id' })).toBeUndefined();
  });

  test('normalizeSessionId treats blank as undefined and validates', () => {
    expect(normalizeSessionId(undefined)).toBeUndefined();
    expect(normalizeSessionId('  ')).toBeUndefined();
    // $ITERM_SESSION_ID form: the pane id is the part after the colon.
    expect(normalizeSessionId('w0t0p0:ABC')).toBe('ABC');
    expect(normalizeSessionId('ABC')).toBe('ABC');
    expect(() => normalizeSessionId("a'b")).toThrow('Invalid session id');
  });
});
