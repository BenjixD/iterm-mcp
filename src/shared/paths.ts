// Where iterm-mcp keeps its files, and path helpers.
import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultHome(): string {
  return process.env.ITERM_MCP_HOME || join(homedir(), '.iterm-mcp');
}
