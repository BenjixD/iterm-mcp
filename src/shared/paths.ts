// Where iterm-mcp keeps its files, and path helpers.
import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultHome(): string {
  return process.env.ITERM_MCP_HOME || join(homedir(), '.iterm-mcp');
}

/** Expands a leading `~` to the user's home folder. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}
