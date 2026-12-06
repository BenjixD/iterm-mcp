// @ts-nocheck
import { describe, expect, test } from '@jest/globals';
import { KEYCHAIN_SERVICE, createKeychain, credentialRefFor } from '../../../src/a2a/keychain.js';

const fake = () => {
  const calls = [];
  const items = new Map();
  const run = async (args) => {
    calls.push(args);
    const account = args[args.indexOf('-a') + 1];
    switch (args[0]) {
      case 'add-generic-password': items.set(account, args[args.indexOf('-w') + 1]); return { code: 0, stdout: '', stderr: '' };
      case 'find-generic-password': return items.has(account) ? { code: 0, stdout: `${items.get(account)}\n`, stderr: '' } : { code: 44, stdout: '', stderr: 'could not be found' };
      case 'delete-generic-password': return items.delete(account) ? { code: 0, stdout: '', stderr: '' } : { code: 44, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '' };
  };
  return { calls, items, run };
};

describe('Keychain', () => {
  test('stores, reads and deletes with the documented security commands', async () => {
    const { calls, run } = fake();
    const kc = createKeychain(run);
    await kc.store('proj/helper', 's3cret');
    expect(calls[0]).toEqual(['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', 'proj/helper', '-w', 's3cret']);
    expect(KEYCHAIN_SERVICE).toBe('iterm-mcp-a2a');
    expect(await kc.read('proj/helper')).toBe('s3cret');
    expect(calls[1]).toEqual(['find-generic-password', '-s', 'iterm-mcp-a2a', '-a', 'proj/helper', '-w']);
    expect(await kc.delete('proj/helper')).toBe(true);
    expect(calls[2]).toEqual(['delete-generic-password', '-s', 'iterm-mcp-a2a', '-a', 'proj/helper']);
    expect(await kc.read('proj/helper')).toBeUndefined();
    expect(await kc.delete('proj/helper')).toBe(false);
  });

  test('replaces a credential (-U)', async () => {
    const { run } = fake();
    const kc = createKeychain(run);
    await kc.store('r', 'one');
    await kc.store('r', 'two');
    expect(await kc.read('r')).toBe('two');
  });

  test('errors never contain the secret or the tool output', async () => {
    const run = async () => ({ code: 1, stdout: 'leaked-stdout', stderr: 'leaked-stderr s3cret' });
    const kc = createKeychain(run);
    for (const call of [() => kc.store('r', 's3cret'), () => kc.read('r'), () => kc.delete('r')]) {
      const e = await call().catch(e => e);
      expect(e.message).toMatch(/^Keychain: could not (store|read|delete) the credential "r"/);
      expect(e.message).not.toMatch(/s3cret|leaked/);
    }
  });

  test('rejects an empty ref or secret', async () => {
    const kc = createKeychain(async () => ({ code: 0, stdout: '', stderr: '' }));
    await expect(kc.store('', 'x')).rejects.toThrow(/ref is required/);
    await expect(kc.store('r', '')).rejects.toThrow(/empty/);
  });

  test('the ref is per project and label', () => {
    expect(credentialRefFor('team', 'helper')).toBe('team/helper');
  });
});
