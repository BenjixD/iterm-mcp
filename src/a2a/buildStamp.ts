import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A fingerprint of the compiled code under `dir` (every .js file: path, size
 * and mtime), to tell whether the build the daemon runs has been replaced.
 * Undefined when it cannot be read or holds no .js file (a build in progress
 * that removed files, or a source tree), so that is never taken for a change.
 */
export function buildFingerprint(dir: string): string | undefined {
  const lines: string[] = [];
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(current, entry.name), `${prefix}${entry.name}/`);
      else if (entry.name.endsWith('.js')) {
        const stat = statSync(join(current, entry.name));
        lines.push(`${prefix}${entry.name}:${stat.size}:${stat.mtimeMs}`);
      }
    }
  };
  try {
    walk(dir, '');
  } catch {
    return undefined;
  }
  if (lines.length === 0) return undefined;
  return createHash('sha1').update(lines.sort().join('\n')).digest('hex');
}

/**
 * Tells when the build has changed and then stayed the same across two checks,
 * so a compiler that is still writing files is waited out. `baseline` is the
 * fingerprint of the code that is running.
 */
export class BuildWatch {
  private pending: string | undefined;

  constructor(private readonly fingerprint: () => string | undefined, private readonly baseline: string | undefined) {}

  /** True once the build differs from the baseline and was the same at the previous check. */
  changed(): boolean {
    const current = this.fingerprint();
    if (current === undefined || this.baseline === undefined) return false;
    if (current === this.baseline) {
      this.pending = undefined;
      return false;
    }
    const stable = current === this.pending;
    this.pending = current;
    return stable;
  }
}
