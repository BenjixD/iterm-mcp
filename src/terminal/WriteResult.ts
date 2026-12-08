import { TIMEOUT_NOTE_PREFIX } from './CommandExecutor.js';

/**
 * The reply of write_to_terminal: how many lines the pane gained, from the
 * buffers before and after the command. If executeCommand gave up waiting, its
 * buffer ends with a note (two extra lines); that note is cut off before
 * counting, and the reply says the command may still be running.
 */
export function writeToTerminalReply(before: string, after: string): string {
  let timedOut = false;
  if (after.includes(TIMEOUT_NOTE_PREFIX)) {
    const at = after.lastIndexOf(`\n\n${TIMEOUT_NOTE_PREFIX}`);
    if (at >= 0) {
      timedOut = true;
      after = after.slice(0, at);
    }
  }
  const outputLines = after.split('\n').length - before.split('\n').length;
  const running = timedOut ? ' Timed out: the command may still be running.' : '';
  return (outputLines > 0
    ? `${outputLines} new lines. Read the last ${outputLines} lines to check; don't assume it ran or succeeded.`
    : `No new lines (normal for an app that redraws its screen). Read the terminal to check; don't assume it ran.`)
    + running;
}
