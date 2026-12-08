import { describe, expect, test, afterEach, beforeEach } from '@jest/globals';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic } from '../../../src/shared/atomicWrite.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'atomic-write-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('writeFileAtomic', () => {
  test('creates the parent folder, replaces the file and leaves no temp file', () => {
    const file = join(dir, 'a', 'b', 'x.json');
    writeFileAtomic(file, 'one');
    writeFileAtomic(file, 'two');
    expect(readFileSync(file, 'utf8')).toBe('two');
    expect(readdirSync(join(dir, 'a', 'b'))).toEqual(['x.json']);
  });

  test('mode applies to the final file, also when it replaces one', () => {
    const file = join(dir, 'secret.json');
    writeFileAtomic(file, 'one');
    writeFileAtomic(file, 'two', { mode: 0o600 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
