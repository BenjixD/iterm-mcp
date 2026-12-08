import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import { clearTitleCache, newOpencodeSessionId, opencodeExecutable, opencodeSessionTitle } from '../../../src/agents/opencodeApi.js';

describe('newOpencodeSessionId', () => {
  test('new ids look like opencode ids and differ', () => {
    const a = newOpencodeSessionId();
    expect(a).toMatch(/^ses_[0-9A-Za-z]{26}$/);
    expect(newOpencodeSessionId()).not.toBe(a);
  });
});

describe('opencodeExecutable', () => {
  test('looks at the process tree once and remembers the answer', () => {
    const ancestors = jest.fn(() => [
      { pid: 20, ppid: 10, comm: '/usr/bin/node', args: 'node server.js' },
      { pid: 10, ppid: 1, comm: '/opt/bin/opencode', args: 'opencode' },
    ]);
    expect(opencodeExecutable(ancestors)).toBe('/opt/bin/opencode');
    expect(opencodeExecutable(ancestors)).toBe('/opt/bin/opencode');
    expect(opencodeExecutable(() => { throw new Error('ps failed'); })).toBe('/opt/bin/opencode');
    expect(ancestors).toHaveBeenCalledTimes(1);
  });
});

describe('opencodeSessionTitle', () => {
  beforeEach(() => clearTitleCache());

  test('a title is looked up once a minute, per session', async () => {
    const fetch = jest.fn(async (id) => `title of ${id}`);
    let t = 1_000;
    const now = () => t;
    expect(await opencodeSessionTitle('ses_1', fetch, now)).toBe('title of ses_1');
    expect(await opencodeSessionTitle('ses_1', fetch, now)).toBe('title of ses_1');
    expect(fetch).toHaveBeenCalledTimes(1);
    await opencodeSessionTitle('ses_2', fetch, now);
    expect(fetch).toHaveBeenCalledTimes(2);
    t += 61_000;
    await opencodeSessionTitle('ses_1', fetch, now);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test('a failed lookup is not kept', async () => {
    const fetch = jest.fn<(id: string) => Promise<string | undefined>>().mockRejectedValueOnce(new Error('cli failed')).mockResolvedValue('t');
    await expect(opencodeSessionTitle('ses_1', fetch)).rejects.toThrow('cli failed');
    expect(await opencodeSessionTitle('ses_1', fetch)).toBe('t');
  });
});
