import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { recordSpawn } from './Spawns.js';
import { RunAppleScript, defaultRunner, readPanes, retryTransient, withSession } from './ItermScript.js';
import { tailLines } from './SessionIO.js';
import { cropOpencode, detectUi } from './PaneState.js';

const execPromise = promisify(exec);

/** What `many` read from one pane. */
export type PaneOutput = { output: string } | { error: string };

export default class TtyOutputReader {
  static async call(linesOfOutput?: number, sessionId?: string) {
    return this.format(await this.retrieveBuffer(sessionId), linesOfOutput);
  }

  /**
   * `call` for several panes with one AppleScript instead of one each. A pane
   * that can't be read has an `error` entry, and doesn't affect the others.
   */
  static async many(sessionIds: string[], linesOfOutput?: number, run: RunAppleScript = defaultRunner): Promise<Map<string, PaneOutput>> {
    const result = new Map<string, PaneOutput>();
    for (const [id, read] of await readPanes(run, sessionIds)) {
      result.set(id, 'error' in read ? { error: read.error } : { output: this.format(read.contents.trim(), linesOfOutput) });
    }
    return result;
  }

  /** The text `call` returns for a pane's whole buffer. */
  static format(buffer: string, linesOfOutput?: number): string {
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