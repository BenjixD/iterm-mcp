/**
 * Runs one command in a pane for write_to_terminal: types it, waits until it
 * has finished (or a timeout) and reports how much output it made. Not
 * responsible for choosing the pane or for what the output means.
 */

import ProcessTracker from './ProcessTracker.js';
import TerminalReader from './TerminalReader.js';
import { RunAppleScript, defaultRunner, retryTransient, textExpression, typeAndSubmitBody, withSession } from './applescript.js';
import { sleep } from '../shared/sleep.js';

const DEFAULT_TIMEOUT_MS = 120_000;

/** The note appended to the output when executeCommand gave up waiting starts with this (writeToTerminalReply cuts it off again). */
const TIMEOUT_NOTE_PREFIX = '[iterm-mcp: ';

/** The wait between checks that a command is still running: starts here, grows by half each time, up to the cap. */
const POLL_START_MS = 100;
const POLL_MAX_MS = 400;

const timeoutNote = (timeoutMs: number) =>
  `${TIMEOUT_NOTE_PREFIX}stopped waiting after ${Math.round(timeoutMs / 1000)}s; the command may still be running. Read the terminal output to check.]`;

/** Types commands into a pane and waits for them to finish. */
class TerminalWriter {
  private run: RunAppleScript;
  private tracker: ProcessTracker;

  constructor(runner?: RunAppleScript, tracker?: ProcessTracker) {
    this.run = runner ?? defaultRunner;
    this.tracker = tracker ?? new ProcessTracker();
  }

  /**
   * Types a command (which can contain newlines) into the pane, presses
   * Return, waits for the command to finish (iTerm2 stops processing and the
   * foreground processes stay below 1% CPU for a second) and returns the
   * pane's text.
   *
   * If that takes longer than `options.timeoutMs` (default 2 minutes), it stops
   * waiting and returns the output so far with a note at the end (starting
   * with TIMEOUT_NOTE_PREFIX) that the command may still be running.
   *
   * @param sessionId Optional iTerm session id; defaults to the current session
   */
  async executeCommand(command: string, sessionId?: string, options: { timeoutMs?: number } = {}): Promise<string> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;

    try {
      // The text is typed first and Return is pressed separately (see
      // typeAndSubmitBody). An empty command just presses Return.
      await this.runScript(withSession(sessionId, typeAndSubmitBody(command === '' ? undefined : textExpression(command))));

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

      const output = await TerminalReader.retrieveBuffer(sessionId, this.run);
      return timedOut ? `${output}\n\n${timeoutNote(timeoutMs)}` : output;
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

  /** Runs an AppleScript, retrying when the window list shifted mid-script. */
  private runScript(script: string): Promise<string> {
    return retryTransient(() => this.run(script));
  }

  /** Whether iTerm is still processing the command, and the pane's tty, from one osascript. */
  private async probe(sessionId?: string): Promise<{ processing: boolean; tty: string }> {
    try {
      const stdout = await this.runScript(withSession(sessionId, 'return ((get is processing) as text) & "|" & (get tty)'));
      const [processing, ...tty] = stdout.trim().split('|');
      return { processing: processing === 'true', tty: tty.join('|') };
    } catch (error: unknown) {
      throw new Error(`Failed to check processing status: ${(error as Error).message}`);
    }
  }
}

/**
 * The reply of write_to_terminal: how many lines the pane gained, from the
 * buffers before and after the command. If executeCommand gave up waiting, its
 * buffer ends with a note (two extra lines); that note is cut off before
 * counting, and the reply says the command may still be running.
 */
export function writeToTerminalReply(before: string, after: string): string {
  const noteAt = after.lastIndexOf(`\n\n${TIMEOUT_NOTE_PREFIX}`);
  const timedOut = noteAt >= 0;
  if (timedOut) after = after.slice(0, noteAt);
  const outputLines = after.split('\n').length - before.split('\n').length;
  const running = timedOut ? ' Timed out: the command may still be running.' : '';
  return (outputLines > 0
    ? `${outputLines} new lines. Read the last ${outputLines} lines to check; don't assume it ran or succeeded.`
    : `No new lines (normal for an app that redraws its screen). Read the terminal to check; don't assume it ran.`)
    + running;
}

export default TerminalWriter;
