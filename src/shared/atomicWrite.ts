import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

/**
 * Replaces `file` with `content` atomically: readers see the old file or the
 * new one, never half of it. Creates the parent folder. With `mode` (e.g.
 * 0o600 for files that hold secrets) the final file gets that mode.
 */
export function writeFileAtomic(file: string, content: string, options: { mode?: number } = {}): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, content, options.mode === undefined ? undefined : { mode: options.mode });
  renameSync(tmp, file);
  if (options.mode !== undefined) chmodSync(file, options.mode);
}
