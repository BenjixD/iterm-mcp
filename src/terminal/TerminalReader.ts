/** Reads a pane's text for read_terminal_output and the project views, one pane or many. Screen interpretation is paneState's. */

import { RunAppleScript, defaultRunner, retryTransient, withSession } from './applescript.js';
import { readPanes } from './paneReads.js';
import { cropOpencode } from './opencodeScreen.js';
import { tailLines } from './paneOutput.js';
import { detectUi } from './paneState.js';

export default class TerminalReader {
  static async call(linesOfOutput?: number, sessionId?: string) {
    return this.format(await this.retrieveBuffer(sessionId), linesOfOutput);
  }

  /**
   * `call` for several panes with one AppleScript instead of one per pane. A
   * pane that can't be read has an `error` instead of `text`.
   */
  static async callMany(sessionIds: string[], run: RunAppleScript = defaultRunner): Promise<Map<string, { text: string } | { error: string }>> {
    const out = new Map<string, { text: string } | { error: string }>();
    for (const [id, read] of await readPanes(run, sessionIds)) {
      out.set(id, 'error' in read ? read : { text: this.format(read.contents.trim()) });
    }
    return out;
  }

  private static format(buffer: string, linesOfOutput?: number): string {
    // opencode's tab bar and sidebar share rows with the conversation; leave them out.
    const text = detectUi(buffer) === 'opencode' ? cropOpencode(buffer).join('\n') : buffer;
    if (!linesOfOutput) {
      return text;
    }
    // One line more than asked, on purpose: so the last line is not cut off
    // when a caller reads back the number of lines a command produced.
    return tailLines(text, linesOfOutput + 1);
  }

  /** A pane's whole text (scrollback included), trimmed; the current pane when `sessionId` is omitted. */
  static async retrieveBuffer(sessionId?: string, run: RunAppleScript = defaultRunner): Promise<string> {
    const contents = await retryTransient(() => run(withSession(sessionId, 'return contents')));
    return contents.trim();
  }
}
