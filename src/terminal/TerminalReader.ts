/** Reads a pane's text for read_terminal_output. */

import { RunAppleScript, defaultRunner, retryTransient, withSession } from './applescript.js';
import { tailLines } from './paneOutput.js';

export default class TerminalReader {
  static async call(linesOfOutput?: number, sessionId?: string) {
    return this.format(await this.retrieveBuffer(sessionId), linesOfOutput);
  }

  private static format(buffer: string, linesOfOutput?: number): string {
    if (!linesOfOutput) {
      return buffer;
    }
    // One line more than asked, on purpose: so the last line is not cut off
    // when a caller reads back the number of lines a command produced.
    return tailLines(buffer, linesOfOutput + 1);
  }

  /** A pane's whole text (scrollback included), trimmed; the current pane when `sessionId` is omitted. */
  static async retrieveBuffer(sessionId?: string, run: RunAppleScript = defaultRunner): Promise<string> {
    const contents = await retryTransient(() => run(withSession(sessionId, 'return contents')));
    return contents.trim();
  }
}
