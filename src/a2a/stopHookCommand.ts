import { fileURLToPath } from 'node:url';

/**
 * The command a Claude worker's Stop hook runs: node and the absolute path of
 * stopHook.js next to this file (an entry point, so not in the a2a barrel),
 * with the state home, project and label as arguments. The home is passed on
 * the command line so the hook reaches the same daemon as the worker's server,
 * whether or not ITERM_MCP_HOME is set.
 */
export function stopHookCommand(home: string, projectId: string, label: string): { command: string; args: string[] } {
  return { command: process.execPath, args: [fileURLToPath(new URL('./stopHook.js', import.meta.url)), home, projectId, label] };
}
