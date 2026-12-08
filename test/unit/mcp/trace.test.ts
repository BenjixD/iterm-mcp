import { describe, expect, test } from '@jest/globals';
import { buildTraceEntry } from '../../../src/mcp/trace.js';

const result = (text: string) => ({ content: [{ type: 'text', text }] });

describe('trace redaction', () => {
  test('a2a_issue_token: the token is hidden, the rest of the result stays', () => {
    const text = JSON.stringify({ projectId: 'team', label: 'guest', token: 'itm_SECRET', scheme: 'Bearer' });
    const entry = buildTraceEntry('a2a_issue_token', { projectId: 'team', label: 'guest' }, 0, result(text), undefined, 1, 'P');
    expect(JSON.stringify(entry)).not.toContain('itm_SECRET');
    expect(JSON.parse(entry.result!)).toEqual({ projectId: 'team', label: 'guest', token: '[redacted]', scheme: 'Bearer' });
  });

  test('a2a_issue_token: a result that is not the JSON we expect is hidden whole', () => {
    const entry = buildTraceEntry('a2a_issue_token', {}, 0, result('token itm_SECRET'), undefined, 1, 'P');
    expect(entry.result).toBe('[redacted]');
  });

  test('a long result is redacted before it is cut', () => {
    const text = JSON.stringify({ token: 'itm_SECRET', members: 'x'.repeat(6000) });
    const entry = buildTraceEntry('a2a_issue_token', {}, 0, result(text), undefined, 1, 'P');
    expect(entry.result).not.toContain('itm_SECRET');
  });

  test('other tools are traced as before', () => {
    const entry = buildTraceEntry('task_get', {}, 0, result('{"token":"keep"}'), undefined, 1, 'P');
    expect(entry.result).toBe('{"token":"keep"}');
    expect(buildTraceEntry('a2a_issue_token', {}, 0, undefined, new Error('boom'), 1, 'P').error).toBe('boom');
  });
});

describe('trace entry', () => {
  test('buildTraceEntry records the result text or the error', () => {
    expect(buildTraceEntry('t', { a: 1 }, 100, { content: [{ type: 'text', text: 'hi' }] }, undefined, 150, 'ME'))
      .toEqual({ ts: new Date(150).toISOString(), self: 'ME', tool: 't', args: { a: 1 }, ok: true, ms: 50, result: 'hi' });
    expect(buildTraceEntry('t', undefined, 0, undefined, new Error('boom'), 1, 'ME')).toMatchObject({ ok: false, error: 'boom', args: {} });
  });
});
