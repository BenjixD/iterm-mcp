import { describe, expect, jest, test } from '@jest/globals';
import { stopHookOutput, type StopHookDeps } from '../../../src/a2a/stopHook.js';

const reply = (body: unknown, ok = true) => ({ ok, json: async () => body }) as unknown as Response;

const deps = (over: Partial<StopHookDeps> = {}): StopHookDeps & { fetch: jest.Mock<typeof fetch> } => ({
  stdin: JSON.stringify({ session_id: 's', stop_hook_active: false }),
  daemonPort: () => 4321,
  token: () => 'itm_tok',
  fetch: jest.fn<typeof fetch>(async () => reply({ jsonrpc: '2.0', id: 1, result: { reason: '[iterm-mcp] 1 task needs you (T-7): task_list' } })),
  ...over,
}) as StopHookDeps & { fetch: jest.Mock<typeof fetch> };

describe('stop hook', () => {
  test('asks the daemon as the member and blocks with the reason', async () => {
    const d = deps();
    const out = await stopHookOutput('/h', 'team', 'api worker', d);
    expect(JSON.parse(out)).toEqual({ decision: 'block', reason: '[iterm-mcp] 1 task needs you (T-7): task_list' });
    const [url, init] = d.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:4321/_agent/p/team/api%20worker/');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer itm_tok');
    expect(JSON.parse(init.body as string)).toMatchObject({ method: 'agent/stopCheck', params: { stopHookActive: false } });
  });

  test('prints nothing when there is nothing to say', async () => {
    expect(await stopHookOutput('/h', 'team', 'api', deps({ fetch: jest.fn<typeof fetch>(async () => reply({ result: {} })) }))).toBe('');
    expect(await stopHookOutput('/h', 'team', 'api', deps({ fetch: jest.fn<typeof fetch>(async () => reply({ result: { reason: '' } })) }))).toBe('');
  });

  test('never blocks a continuation it caused, and does not even ask', async () => {
    const d = deps({ stdin: JSON.stringify({ stop_hook_active: true }) });
    expect(await stopHookOutput('/h', 'team', 'api', d)).toBe('');
    expect(d.fetch).not.toHaveBeenCalled();
  });

  test('prints nothing without a running daemon or a token, and does not start a daemon', async () => {
    const noDaemon = deps({ daemonPort: () => undefined });
    expect(await stopHookOutput('/h', 'team', 'api', noDaemon)).toBe('');
    const noToken = deps({ token: () => undefined });
    expect(await stopHookOutput('/h', 'team', 'api', noToken)).toBe('');
    expect(noDaemon.fetch).not.toHaveBeenCalled();
    expect(noToken.fetch).not.toHaveBeenCalled();
  });

  test('prints nothing on an error, a refused request, a bad answer or bad input', async () => {
    expect(await stopHookOutput('/h', 'team', 'api', deps({ fetch: jest.fn<typeof fetch>(async () => { throw new Error('ECONNREFUSED'); }) }))).toBe('');
    expect(await stopHookOutput('/h', 'team', 'api', deps({ fetch: jest.fn<typeof fetch>(async () => reply({}, false)) }))).toBe('');
    expect(await stopHookOutput('/h', 'team', 'api', deps({ fetch: jest.fn<typeof fetch>(async () => reply({ error: { code: -32603 } })) }))).toBe('');
    expect(await stopHookOutput('/h', 'team', 'api', deps({ stdin: '{nope' }))).toBe('');
  });

  test('works without stdin', async () => {
    expect(JSON.parse(await stopHookOutput('/h', 'team', 'api', deps({ stdin: '' })))).toMatchObject({ decision: 'block' });
  });
});
