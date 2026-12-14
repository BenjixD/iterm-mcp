// The command line: `iterm-mcp pane open|close|list` and `window close`, over the same terminal/ code as the MCP tools.
import { conciseError, PaneGroups } from '../terminal/index.js';
import { isCliInvocation, parseCommand, USAGE, UsageError } from './parse.js';
import { runCommand } from './run.js';

export { isCliInvocation };

/** Where a run writes: stdout carries the result and nothing else, stderr the errors. */
export interface Streams {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Runs the CLI and returns its exit status: 0 done, 1 failed, 2 wrong usage. */
export async function runCli(argv: string[], streams: Streams, groups: PaneGroups = new PaneGroups()): Promise<number> {
  try {
    const command = parseCommand(argv);
    if (command.kind === 'help') {
      streams.out(USAGE);
      return 0;
    }
    (await runCommand(command, groups)).lines.forEach(streams.out);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      streams.err(`iterm-mcp: ${error.message}\n${USAGE}`);
      return 2;
    }
    streams.err(`iterm-mcp: ${conciseError(error)}`);
    return 1;
  }
}
