import { readFileSync } from 'node:fs';

let cachedVersion: string | undefined;

/** iterm-mcp's own version, read once from package.json (one level above build/ and src/). */
export function packageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) version = pkg.version;
  } catch {
    // Not found: a placeholder keeps the server's identity valid.
  }
  cachedVersion = version;
  return version;
}
