import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { openSync, closeSync } from 'node:fs';
import ProcessTracker from './ProcessTracker.js';
import TtyOutputReader from './TtyOutputReader.js';
import { retryTransient, typeAndSubmitBody, withSession } from './ItermScript.js';

/**
 * CommandExecutor handles sending commands to iTerm2 via AppleScript.
 * 
 * This includes special handling for multiline text to prevent AppleScript syntax errors
 * when dealing with newlines in command strings. The approach uses AppleScript string 
 * concatenation with explicit line breaks rather than trying to embed newlines directly
 * in the AppleScript string.
 */

const execPromise = promisify(exec);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

class CommandExecutor {
  private _execPromise: typeof execPromise;

  constructor(execPromiseOverride?: typeof execPromise) {
    this._execPromise = execPromiseOverride || execPromise;
  }

  /**
   * Executes a command in the iTerm2 terminal.
   * 
   * This method handles both single-line and multiline commands by:
   * 1. Properly escaping the command string for AppleScript
   * 2. Using different AppleScript approaches based on whether the command contains newlines
   * 3. Waiting for the command to complete execution
   * 4. Retrieving the terminal output after command execution
   * 
   * @param command The command to execute (can contain newlines)
   * @param sessionId Optional iTerm session id; defaults to the current session
   * @returns A promise that resolves to the terminal output after command execution
   */
  async executeCommand(command: string, sessionId?: string): Promise<string> {
    const escapedCommand = this.escapeForAppleScript(command);
    
    try {
      // Text with newlines or control characters is an AppleScript
      // concatenation expression, so both forms are parenthesised. The
      // text is typed first and Return is pressed separately (see
      // typeAndSubmitBody). An empty command just presses Return.
      const textExpr = command === ''
        ? undefined
        : command.includes('\n') ? `(${escapedCommand})` : `("${escapedCommand}")`;
      await this.exec(`/usr/bin/osascript -e '${withSession(sessionId, typeAndSubmitBody(textExpr))}'`);
      
      // Wait until iTerm2 reports that command processing is complete
      while (await this.isProcessing(sessionId)) {
        await sleep(100);
      }
      
      // Get the TTY path and check if it's waiting for user input
      const ttyPath = await this.retrieveTtyPath(sessionId);
      while (await this.isWaitingForUserInput(ttyPath) === false) {
        await sleep(100);
      }

      // Give a small delay for output to settle
      await sleep(200);
      
      // Retrieve the terminal output after command execution
      const afterCommandBuffer = await TtyOutputReader.retrieveBuffer(sessionId)
      return afterCommandBuffer
    } catch (error: unknown) {
      throw new Error(`Failed to execute command: ${(error as Error).message}`);
    }
  }

  async isWaitingForUserInput(ttyPath: string): Promise<boolean> {
    let fd;
    try {
      // Open the TTY file descriptor in non-blocking mode
      fd = openSync(ttyPath, 'r');
      const tracker = new ProcessTracker();
      let belowThresholdTime = 0;
      
      while (true) {
        try {
          const activeProcess = await tracker.getActiveProcess(ttyPath);
          
          if (!activeProcess) return true;

          if (activeProcess.metrics.totalCPUPercent < 1) {
            belowThresholdTime += 350;
            if (belowThresholdTime >= 1000) return true;
          } else {
            belowThresholdTime = 0;
          }

        } catch {
          return true;
        }

        await sleep(350);
      }
    } catch (error: unknown) {
      return true;
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
      return true;
    }
  }

  /**
   * Escapes a string for use in an AppleScript command.
   * 
   * This method handles two scenarios:
   * 1. For multiline text (containing newlines), it returns a complete
   *    AppleScript expression: quoted lines joined with `& return &`
   * 2. For single-line text, it returns the text escaped for use between
   *    double quotes
   * 
   * Either way, control characters other than a tab (which becomes `\t`) are
   * written as `" & (ASCII character N) & "` so the result stays valid
   * AppleScript. A NUL character is dropped, because it cannot be typed.
   * 
   * @param str The string to escape
   * @returns A properly escaped string ready for AppleScript execution
   */
  escapeForAppleScript(str: string): string {
    if (str.includes('\n')) {
      return this.prepareMultilineCommand(str);
    }
    return this.escapeAppleScriptString(str);
  }
  
  /**
   * Prepares a multiline string for use in AppleScript.
   * 
   * This method handles multiline text by splitting it into separate lines
   * and creating an AppleScript expression that concatenates these lines
   * with explicit 'return' statements between them. This approach avoids
   * syntax errors that occur when trying to directly include newlines in
   * AppleScript strings.
   * 
   * @param str The multiline string to prepare
   * @returns An AppleScript-compatible string expression that preserves line breaks
   */
  private prepareMultilineCommand(str: string): string {
    const lines = str.split('\n');
    
    // The 'return' keyword in AppleScript adds a newline character
    return lines.map(line => '"' + this.escapeAppleScriptString(line) + '"').join(' & return & ');
  }
  
  /**
   * Escapes a single line of text for use between double quotes in AppleScript.
   * 
   * - Backslashes are doubled and double quotes escaped
   * - Single quotes end the shell's quoted osascript argument, so they are
   *   closed and reopened around an escaped quote
   * - Tabs become `\t`
   * - Other control characters (including CR, ESC and DEL) become
   *   `" & (ASCII character N) & "`; AppleScript has no `\u` escapes
   * 
   * @param str The string to escape (should not contain newlines)
   * @returns The escaped string
   */
  private escapeAppleScriptString(str: string): string {
    return str
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/'/g, "'\\''")
      .replace(/\t/g, '\\t')
      .replace(/\x00/g, '')
      .replace(/[\x01-\x08\x0B-\x1F\x7F]/g, char => `" & (ASCII character ${char.charCodeAt(0)}) & "`);
  }

  /** Runs osascript, retrying when the window list shifted mid-script. */
  private exec(command: string) {
    return retryTransient(() => this._execPromise(command));
  }

  private async retrieveTtyPath(sessionId?: string): Promise<string> {
    try {
      const { stdout } = await this.exec(`/usr/bin/osascript -e '${withSession(sessionId, 'return (get tty)')}'`);
      return stdout.trim();
    } catch (error: unknown) {
      throw new Error(`Failed to retrieve TTY path: ${(error as Error).message}`);
    }
  }

  private async isProcessing(sessionId?: string): Promise<boolean> {
    try {
      const { stdout } = await this.exec(`/usr/bin/osascript -e '${withSession(sessionId, 'return (get is processing)')}'`);
      return stdout.trim() === 'true';
    } catch (error: unknown) {
      throw new Error(`Failed to check processing status: ${(error as Error).message}`);
    }
  }
}

export default CommandExecutor;