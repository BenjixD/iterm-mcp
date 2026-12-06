import { exec } from 'node:child_process';
import { promisify } from 'node:util';

import { recordSpawn } from './Spawns.js';
import { retryTransient, withSession } from './ItermScript.js';

const execPromise = promisify(exec);

class SendControlCharacter {
  // This method is added for testing purposes
  protected async executeCommand(command: string): Promise<void> {
    recordSpawn('osascript');
    await execPromise(command);
  }

  async send(letter: string, sessionId?: string): Promise<void> {
    let controlCode: number;
    
    // Handle special cases for telnet escape sequences
    if (letter.toUpperCase() === ']') {
      // ASCII 29 (GS - Group Separator) - the telnet escape character
      controlCode = 29;
    } 
    // Add other special cases here as needed
    else if (letter.toUpperCase() === 'ESCAPE' || letter.toUpperCase() === 'ESC') {
      // ASCII 27 (ESC - Escape)
      controlCode = 27;
    }
    else {
      // Validate input for standard control characters
      letter = letter.toUpperCase();
      if (!/^[A-Z]$/.test(letter)) {
        throw new Error('Invalid control character letter');
      }
      
      // Convert to standard control code (A=1, B=2, etc.)
      controlCode = letter.charCodeAt(0) - 64;
    }

    // AppleScript to send the control character
    // newline NO: send just the control character, not the character plus Return.
    const ascript = withSession(sessionId, `write text (ASCII character ${controlCode}) newline NO`);

    try {
      await retryTransient(() => this.executeCommand(`osascript -e '${ascript}'`));
    } catch (error: unknown) {
      throw new Error(`Failed to send control character: ${(error as Error).message}`);
    }
  }
}

export default SendControlCharacter;