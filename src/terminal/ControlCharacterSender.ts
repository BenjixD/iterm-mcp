/** Types a control character (Ctrl+C and the like) or Escape into a pane, for send_control_character. */

import { RunAppleScript, defaultRunner, retryTransient, withSession } from './applescript.js';

/** Control codes for the names that are not a letter. */
const NAMED_CONTROL_CODES = new Map([
  // ASCII 29 (GS - Group Separator) - the telnet escape character
  [']', 29],
  // ASCII 27 (ESC - Escape)
  ['ESC', 27],
  ['ESCAPE', 27],
]);

function controlCode(letter: string): number {
  const key = letter.toUpperCase();
  const named = NAMED_CONTROL_CODES.get(key);
  if (named !== undefined) return named;
  if (!/^[A-Z]$/.test(key)) throw new Error('Invalid control character letter');
  // Standard control code: A=1, B=2, etc.
  return key.charCodeAt(0) - 64;
}

class ControlCharacterSender {
  private run: RunAppleScript;

  constructor(runner?: RunAppleScript) {
    this.run = runner ?? defaultRunner;
  }

  async send(letter: string, sessionId?: string): Promise<void> {
    const code = controlCode(letter);
    // newline NO: send just the control character, not the character plus Return.
    const script = withSession(sessionId, `write text (ASCII character ${code}) newline NO`);

    try {
      await retryTransient(() => this.run(script));
    } catch (error: unknown) {
      throw new Error(`Failed to send control character: ${(error as Error).message}`);
    }
  }
}

export default ControlCharacterSender;
