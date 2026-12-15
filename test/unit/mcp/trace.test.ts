import { describe, expect, test } from '@jest/globals';
import { buildTraceEntry } from '../../../src/mcp/trace.js';

describe('trace entry', () => {
  test('buildTraceEntry records the result text or the error', () => {
    expect(buildTraceEntry('t', { a: 1 }, 100, { content: [{ type: 'text', text: 'hi' }] }, undefined, 150, 'ME'))
      .toEqual({ ts: new Date(150).toISOString(), self: 'ME', tool: 't', args: { a: 1 }, ok: true, ms: 50, result: 'hi' });
    expect(buildTraceEntry('t', undefined, 0, undefined, new Error('boom'), 1, 'ME')).toMatchObject({ ok: false, error: 'boom', args: {} });
  });

  test('a long result is cut', () => {
    const entry = buildTraceEntry('t', {}, 0, { content: [{ type: 'text', text: 'x'.repeat(5000) }] }, undefined, 1, 'ME');
    expect(entry.result).toMatch(/… \(1000 more chars\)$/);
  });

  test('spawn counts are recorded when there are any', () => {
    expect(buildTraceEntry('t', {}, 0, undefined, undefined, 1, 'ME', { osascript: 2 })).toMatchObject({ spawns: { osascript: 2 } });
    expect(buildTraceEntry('t', {}, 0, undefined, undefined, 1, 'ME', {})).not.toHaveProperty('spawns');
  });
});
