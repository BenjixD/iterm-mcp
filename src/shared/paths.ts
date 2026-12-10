// Where iterm-mcp keeps its files, and path helpers.
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function defaultHome(): string {
  return process.env.ITERM_MCP_HOME || join(homedir(), '.iterm-mcp');
}

/** Expands a leading `~` to the user's home folder. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

/** The text of a file a tool argument (`messageFile`, `taskFile`) names: `~` expanded, relative to the working directory. Throws if it is missing or empty. */
export function readTextFile(path: string, argument: string): string {
  const file = resolve(expandHome(path));
  let text: string;
  try {
    if (!statSync(file).isFile()) throw new Error('not a file');
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`${argument} does not exist or is not a readable file: ${file}`);
  }
  if (!text.trim()) throw new Error(`${argument} is empty: ${file}`);
  return text.trim();
}
