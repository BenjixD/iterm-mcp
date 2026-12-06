import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { recordSpawn } from './Spawns.js';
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

/** How long executeCommand waits for a command to finish by default. */
export const DEFAULT_TIMEOUT_MS = 120_000;

/** The note appended to the output when executeCommand gave up waiting starts with this. */
export const TIMEOUT_NOTE_PREFIX = '[iterm-mcp: ';

export interface ExecuteOptions {
  /** Longest wait for the command to finish, in milliseconds. */
  timeoutMs?: number;
}

/** The wait between checks that a command is still running: starts here, grows by half each time, up to the cap. */
const POLL_START_MS = 100;
const POLL_MAX_MS = 400;

const timeoutNote = (timeoutMs: number) =>
  `${TIMEOUT_NOTE_PREFIX}stopped waiting after ${Math.round(timeoutMs / 1000)}s; the command may still be running. Read the terminal output to check.]`;

class CommandExecutor {
  private _execPromise: typeof execPromise;
  private tracker: ProcessTracker;

  constructor(execPromiseOverride?: typeof execPromise, tracker?: ProcessTracker) {
    this._execPromise = execPromiseOverride || ((command: string) => {
      recordSpawn('osascript');
      return execPromise(command);
    }) as typeof execPromise;
    this.tracker = tracker ?? new ProcessTracker();
  }

  /**
   * Executes a command in the iTerm2 terminal.
   * 
   * This method handles both single-line and multiline commands by:
   * 1. Properly escaping the command string for AppleScript
   * 2. Using different AppleScript approaches based on whether the command contains newlines
   * 3. Waiting for the command to finish: iTerm2 stops processing and the
   *    foreground processes stay below 1% CPU for a second
   * 4. Retrieving the terminal output after command execution
   * 
   * If that takes longer than the timeout, it stops waiting and returns the
   * output so far with a note at the end (starting with TIMEOUT_NOTE_PREFIX)
   * that the command may still be running.
   * 
   * @param command The command to execute (can contain newlines)
   * @param sessionId Optional iTerm session id; defaults to the current session
   * @param options `timeoutMs` caps the whole wait (default DEFAULT_TIMEOUT_MS)
   * @returns A promise that resolves to the terminal output after command execution
   */
  async executeCommand(command: string, sessionId?: string, options: ExecuteOptions = {}): Promise<string> {
    const escapedCommand = this.escapeForAppleScript(command);
    const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    
    try {
      // Text with newlines or control characters is an AppleScript
      // concatenation expression, so both forms are parenthesised. The
      // text is typed first and Return is pressed separately (see
      // typeAndSubmitBody). An empty command just presses Return.
      const textExpr = command === ''
        ? undefined
        : command.includes('\n') ? `(${escapedCommand})` : `("${escapedCommand}")`;
      await this.exec(`/usr/bin/osascript -e '${withSession(sessionId, typeAndSubmitBody(textExpr))}'`);
      
      // Wait until iTerm2 reports that command processing is complete. Each
      // check is one osascript that also reports the tty, and the wait between
      // checks grows, so a long command costs few spawns.
      let timedOut = false;
      let pause = POLL_START_MS;
      let probe = await this.probe(sessionId);
      while (probe.processing) {
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        await sleep(pause);
        pause = Math.min(Math.round(pause * 1.5), POLL_MAX_MS);
        probe = await this.probe(sessionId);
      }
      
      // Wait for the foreground processes to go quiet
      if (!timedOut) {
        timedOut = !(await this.isWaitingForUserInput(probe.tty, deadline));
      }

      // Give a small delay for output to settle
      await sleep(200);
      
      // Retrieve the terminal output after command execution
      const afterCommandBuffer = await TtyOutputReader.retrieveBuffer(sessionId)
      return timedOut ? `${afterCommandBuffer}\n\n${timeoutNote(options.timeoutMs ?? DEFAULT_TIMEOUT_MS)}` : afterCommandBuffer;
    } catch (error: unknown) {
      throw new Error(`Failed to execute command: ${(error as Error).message}`);
    }
  }

  /**
   * Waits until the foreground processes on the tty have stayed under 1% CPU
   * for a second, or there are none (or `ps` fails). Returns false if the
   * deadline (a Date.now() value) passes first.
   */
  async isWaitingForUserInput(ttyPath: string, deadline = Infinity): Promise<boolean> {
    let quietSince: number | undefined;

    while (true) {
      const cpu = await this.tracker.getForegroundCpuPercent(ttyPath);
      if (cpu === null) return true;

      const now = Date.now();
      if (cpu < 1) {
        quietSince ??= now;
        if (now - quietSince >= 1000) return true;
      } else {
        quietSince = undefined;
      }
      if (now >= deadline) return false;

      await sleep(350);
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

  /** Whether iTerm is still processing the command, and the pane's tty, from one osascript. */
  private async probe(sessionId?: string): Promise<{ processing: boolean; tty: string }> {
    try {
      const { stdout } = await this.exec(`/usr/bin/osascript -e '${withSession(sessionId, 'return ((get is processing) as text) & "|" & (get tty)')}'`);
      const [processing, ...tty] = stdout.trim().split('|');
      return { processing: processing === 'true', tty: tty.join('|') };
    } catch (error: unknown) {
      throw new Error(`Failed to check processing status: ${(error as Error).message}`);
    }
  }
}

export default CommandExecutor;