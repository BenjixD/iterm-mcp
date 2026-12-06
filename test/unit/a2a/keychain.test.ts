import { describe, expect, test } from '@jest/globals';
import { KEYCHAIN_SERVICE, createKeychain, credentialRefFor } from '../../../src/a2a/keychain.js';

/** Parses one `security -i` line the way security does: words split on spaces, double quotes group, backslash escapes. */
const parseLine = (line: string) => {
  const words: string[] = [];
  let cur: string | null = null;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') { cur = (cur ?? '') + line[++i]; } else if (c === '"') { quoted = !quoted; cur = cur ?? ''; } else if (c === ' ' && !quoted) { if (cur !== null) words.push(cur); cur = null; } else cur = (cur ?? '') + c;
  }
  if (cur !== null) words.push(cur);
  return words;
};

const fake = () => {
  const calls: string[][] = [];
  const stdin: string[] = [];
  const items = new Map<string, string>();
  const run = async (argv: string[], input?: string) => {
    let args = argv;
    if (argv[0] === '-i') {
      stdin.push(input!);
      expect(input!.endsWith('\n')).toBe(true);
      expect(input!.slice(0, -1)).not.toMatch(/\n/);
      args = parseLine(input!.slice(0, -1));
    }
    calls.push(argv);
    const account = args[args.indexOf('-a') + 1];
    switch (args[0]) {
      case 'add-generic-password': items.set(account, args[args.indexOf('-w') + 1]); return { code: 0, stdout: '', stderr: '' };
      case 'find-generic-password': return items.has(account) ? { code: 0, stdout: `${items.get(account)}\n`, stderr: '' } : { code: 44, stdout: '', stderr: 'could not be found' };
      case 'delete-generic-password': return items.delete(account) ? { code: 0, stdout: '', stderr: '' } : { code: 44, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '' };
  };
  return { calls, stdin, items, run };
};

describe('Keychain', () => {
  test('stores, reads and deletes with the documented security commands', async () => {
    const { calls, stdin, run } = fake();
    const kc = createKeychain(run);
    await kc.store('proj/helper', 's3cret');
    expect(calls[0]).toEqual(['-i']);
    expect(stdin[0]).toBe('add-generic-password -U -s iterm-mcp-a2a -a "proj/helper" -w "s3cret"\n');
    expect(KEYCHAIN_SERVICE).toBe('iterm-mcp-a2a');
    expect(await kc.read('proj/helper')).toBe('s3cret');
    expect(calls[1]).toEqual(['find-generic-password', '-s', 'iterm-mcp-a2a', '-a', 'proj/helper', '-w']);
    expect(await kc.delete('proj/helper')).toBe(true);
    expect(calls[2]).toEqual(['delete-generic-password', '-s', 'iterm-mcp-a2a', '-a', 'proj/helper']);
    expect(await kc.read('proj/helper')).toBeUndefined();
    expect(await kc.delete('proj/helper')).toBe(false);
  });

  test('the secret is never in argv, whichever call', async () => {
    const { calls, run } = fake();
    const kc = createKeychain(run);
    await kc.store('r', 's3cret');
    await kc.read('r');
    await kc.delete('r');
    expect(JSON.stringify(calls)).not.toContain('s3cret');
  });

  test('quotes and escapes the secret and ref for the security parser', async () => {
    const { stdin, items, run } = fake();
    const kc = createKeychain(run);
    const secret = 'pa ss"wo\\rd\' -w x';
    await kc.store('proj/we"ird ref', secret);
    expect(stdin[0]).toContain('-a "proj/we\\"ird ref" -w "pa ss\\"wo\\\\rd\' -w x"');
    expect(items.get('proj/we"ird ref')).toBe(secret);
  });

  test('rejects a line break in the secret or the ref, without running security', async () => {
    const { calls, run } = fake();
    const kc = createKeychain(run);
    await expect(kc.store('r', 'a\nb')).rejects.toThrow(/can't contain a line break/);
    await expect(kc.store('r', 'a\rb')).rejects.toThrow(/can't contain a line break/);
    await expect(kc.store('r\nx', 'ok')).rejects.toThrow(/can't contain a line break/);
    expect(calls).toEqual([]);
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
