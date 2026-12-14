#!/usr/bin/env node
// The bin: `iterm-mcp pane|window ...` runs the CLI; anything else (no arguments, as MCP clients start it) serves MCP over stdio.
import { isCliInvocation, runCli } from './cli/index.js';

const argv = process.argv.slice(2);

if (isCliInvocation(argv)) {
  // Run by another process, the CLI never works from "its own pane": it acts on the panes it is given or finds by group.
  delete process.env.ITERM_SESSION_ID;
  process.exitCode = await runCli(argv, { out: line => console.log(line), err: line => console.error(line) });
} else {
  await import('./server.js');
}
