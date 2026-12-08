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

/** A command is quiet when its foreground processes stay under this CPU share for QUIET_FOR_MS. */
const QUIET_CPU_PERCENT = 1;
const QUIET_FOR_MS = 1_000;
const QUIET_POLL_MS = 350;
/** Pause before reading the output, so the screen has finished redrawing. */
const OUTPUT_SETTLE_MS = 200;
/** Between "is iTerm still processing?" checks: starts here, grows by half each time, up to the cap. */
const PROCESSING_POLL_START_MS = 100;
const PROCESSING_POLL_MAX_MS = 400;

/** The note appended to the output when executeCommand gave up waiting starts with this (writeToTerminalReply cuts it off again). */
const TIMEOUT_NOTE_PREFIX = '[iterm-mcp: ';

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
   * Types a command (which can contain newlines) into the pane, presses Return,
   * waits for it to finish and returns the pane's text. After `options.timeoutMs`
   * it stops waiting and appends a note that the command may still be running.
   * Without a session id it uses the current pane.
   */
  async executeCommand(command: string, sessionId?: string, options: { timeoutMs?: number } = {}): Promise<string> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;

    try {
      // An empty command just presses Return.
      await this.runScript(withSession(sessionId, typeAndSubmitBody(command === '' ? undefined : textExpression(command))));
      const finished = await this.waitUntilFinished(sessionId, deadline);
      await sleep(OUTPUT_SETTLE_MS);
      const output = await TerminalReader.retrieveBuffer(sessionId, this.run);
      return finished ? output : `${output}\n\n${timeoutNote(timeoutMs)}`;
    } catch (error: unknown) {
      throw new Error(`Failed to execute command: ${(error as Error).message}`);
    }
  }

  /**
   * Waits until iTerm stops processing and the foreground processes go quiet.
   * Returns false if the deadline (a Date.now() value) passes first.
   */
  private async waitUntilFinished(sessionId: string | undefined, deadline: number): Promise<boolean> {
    // Each check is one osascript that also reports the tty, and the pause between checks grows, so a long command costs few spawns.
    let pause = PROCESSING_POLL_START_MS;
    let probe = await this.probe(sessionId);
    while (probe.processing) {
      if (Date.now() >= deadline) return false;
      await sleep(pause);
      pause = Math.min(Math.round(pause * 1.5), PROCESSING_POLL_MAX_MS);
      probe = await this.probe(sessionId);
    }
    return this.waitUntilQuiet(probe.tty, deadline);
  }

  /** Waits until the tty's foreground processes are quiet (none, or `ps` failing, counts). False if the deadline passes first. */
  async waitUntilQuiet(ttyPath: string, deadline = Infinity): Promise<boolean> {
    let quietSince: number | undefined;
    while (true) {
      const cpu = await this.tracker.getForegroundCpuPercent(ttyPath);
      if (cpu === null) return true;

      const now = Date.now();
      if (cpu < QUIET_CPU_PERCENT) {
        quietSince ??= now;
        if (now - quietSince >= QUIET_FOR_MS) return true;
      } else {
        quietSince = undefined;
      }
      if (now >= deadline) return false;
      await sleep(QUIET_POLL_MS);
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
