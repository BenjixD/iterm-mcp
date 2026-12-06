import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { recordSpawn } from './Spawns.js';
import { retryTransient, withSession } from './ItermScript.js';
import { tailLines } from './SessionIO.js';
import { cropOpencode, detectUi } from './PaneState.js';

const execPromise = promisify(exec);

export default class TtyOutputReader {
  static async call(linesOfOutput?: number, sessionId?: string) {
    const buffer = await this.retrieveBuffer(sessionId);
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