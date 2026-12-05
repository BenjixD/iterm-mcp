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
  const running = timedOut ? ' The command may still be running: executeCommand stopped waiting for it.' : '';
  return (outputLines > 0
    ? `${outputLines} lines were output after sending the command to the terminal. Read the last ${outputLines} lines of terminal contents to orient yourself. Never assume that the command was executed or that it was successful.`
    : `No new lines were detected after sending the text. That is normal for an interactive app (such as a Claude agent) that redraws its screen, so this count tells you nothing there. Read the terminal output to check what happened. Never assume that the command was executed or that it was successful.`)
    + running;
}
