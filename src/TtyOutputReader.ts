import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { retryTransient, withSession } from './ItermScript.js';

const execPromise = promisify(exec);

export default class TtyOutputReader {
  static async call(linesOfOutput?: number, sessionId?: string) {
    const buffer = await this.retrieveBuffer(sessionId);
    if (!linesOfOutput) {
      return buffer;
    }
    const lines = buffer.split('\n');
    return lines.slice(-linesOfOutput - 1).join('\n');
  }

  static async retrieveBuffer(sessionId?: string): Promise<string> {
    const ascript = withSession(sessionId, 'return contents');
    
    const { stdout: finalContent } = await retryTransient(() => execPromise(`osascript -e '${ascript}'`));
    return finalContent.trim();
  }
}