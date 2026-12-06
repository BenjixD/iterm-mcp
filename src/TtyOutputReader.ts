import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { recordSpawn } from './Spawns.js';
import { RunAppleScript, defaultRunner, readPanes, retryTransient, withSession } from './ItermScript.js';
import { tailLines } from './SessionIO.js';
import { cropOpencode, detectUi } from './PaneState.js';

const execPromise = promisify(exec);

export default class TtyOutputReader {
  static async call(linesOfOutput?: number, sessionId?: string) {
    return this.format(await this.retrieveBuffer(sessionId), linesOfOutput);
  }

  /**
   * `call` for several panes with one AppleScript instead of one per pane. A
   * pane that can't be read has an `error` instead of `text`.
   */
  static async callMany(sessionIds: string[], linesOfOutput?: number, run: RunAppleScript = defaultRunner): Promise<Map<string, { text: string } | { error: string }>> {
    const out = new Map<string, { text: string } | { error: string }>();
    for (const [id, read] of await readPanes(run, sessionIds)) {
      out.set(id, 'error' in read ? read : { text: this.format(read.contents.trim(), linesOfOutput) });
    }
    return out;
  }

  private static format(buffer: string, linesOfOutput?: number): string {
    // opencode's tab bar and sidebar share rows with the conversation; leave them out.
    const text = detectUi(buffer) === 'opencode' ? cropOpencode(buffer).join('\n') : buffer;
    if (!linesOfOutput) {
      return text;
    }
    // Returns linesOfOutput + 1 lines, on purpose: 674cc95 added the extra line
    // so the last line is not cut off when a caller reads back the number of
    // lines a command produced.
    return tailLines(text, linesOfOutput + 1);
  }

  static async retrieveBuffer(sessionId?: string): Promise<string> {
    const ascript = withSession(sessionId, 'return contents');
    
    const { stdout: finalContent } = await retryTransient(() => {
      recordSpawn('osascript');
      return execPromise(`osascript -e '${ascript}'`);
    });
    return finalContent.trim();
  }
}