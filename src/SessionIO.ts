import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { escapeAppleScriptLiteral, ownSessionId, validateSessionId, withSession } from './ItermScript.js';

const execFilePromise = promisify(execFile);

type RunAppleScript = (script: string) => Promise<string>;

const defaultRunner: RunAppleScript = async (script: string) => {
  const { stdout } = await execFilePromise('/usr/bin/osascript', ['-e', script]);
  return stdout;
};

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export interface OutgoingMessage {
  sessionId: string;
  text: string;
}

export interface SendResult {
  sessionId: string;
  ok: boolean;
  error?: string;
  /** True if newlines were turned into spaces. */
  collapsed?: boolean;
}

export interface WaitOptions {
  sessionIds: string[];
  /** Give up after this long. */
  timeoutMs?: number;
  /** A pane counts as settled once its contents stop changing for this long. */
  settleMs?: number;
  /** How often to look at each pane. */
  pollMs?: number;
  /** Lines of output to return per pane. */
  outputLines?: number;
}

export interface WaitResult {
  sessionId: string;
  settled: boolean;
  waitedMs: number;
  output?: string;
  error?: string;
}

function lastLines(text: string, n: number): string {
  const lines = text.replace(/\s+$/, '').split('\n');
  return lines.slice(-n).join('\n');
}

/**
 * Talks to several iTerm sessions at once: send to many panes without
 * waiting, and wait on many panes concurrently.
 */
export default class SessionIO {
  private run: RunAppleScript;
  private now: () => number;

  constructor(runner?: RunAppleScript, now: () => number = Date.now) {
    this.run = runner || defaultRunner;
    this.now = now;
  }

  /**
   * Types each message into its pane and presses Return, all concurrently,
   * without waiting for a response. Newlines would submit a Claude prompt
   * early, so by default they are collapsed into spaces.
   */
  async send(messages: OutgoingMessage[], options: { collapseNewlines?: boolean } = {}): Promise<SendResult[]> {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error('messages must be a non-empty array');
    }
    const collapse = options.collapseNewlines !== false;
    const own = ownSessionId();

    return Promise.all(messages.map(async ({ sessionId, text }): Promise<SendResult> => {
      try {
        const id = validateSessionId(String(sessionId ?? ''));
        if (id === own) throw new Error('Refusing to type into the session this MCP server is running in (your own pane)');
        const raw = String(text ?? '');
        const hasNewline = /[\r\n]/.test(raw);
        const body = collapse
          ? `write text "${escapeAppleScriptLiteral(raw.replace(/\s*[\r\n]+\s*/g, ' ').trim())}"`
          : `write text (${raw.split(/\r?\n/).map(l => `"${escapeAppleScriptLiteral(l)}"`).join(' & return & ')})`;
        await this.run(withSession(id, body));
        return { sessionId: id, ok: true, ...(collapse && hasNewline ? { collapsed: true } : {}) };
      } catch (error) {
        return { sessionId: String(sessionId), ok: false, error: (error as Error).message };
      }
    }));
  }

  async readContents(sessionId: string): Promise<string> {
    return this.run(withSession(validateSessionId(sessionId), 'return contents'));
  }

  /**
   * Watches every pane concurrently and returns when each has stopped
   * changing for `settleMs` (a Claude agent's spinner and streaming output
   * keep its pane changing while it works), or when `timeoutMs` passes.
   */
  async wait(options: WaitOptions): Promise<WaitResult[]> {
    const ids = options.sessionIds;
    if (!Array.isArray(ids) || ids.length === 0) throw new Error('sessionIds must be a non-empty array');
    const timeoutMs = options.timeoutMs ?? 120_000;
    const settleMs = options.settleMs ?? 3_000;
    const pollMs = options.pollMs ?? 1_000;
    const outputLines = options.outputLines ?? 40;
    const start = this.now();

    return Promise.all(ids.map(async (rawId): Promise<WaitResult> => {
      let id: string;
      try {
        id = validateSessionId(String(rawId ?? ''));
      } catch (error) {
        return { sessionId: String(rawId), settled: false, waitedMs: 0, error: (error as Error).message };
      }

      let previous: string | undefined;
      let stableSince = this.now();
      let latest = '';
      while (true) {
        try {
          latest = await this.readContents(id);
        } catch (error) {
          return { sessionId: id, settled: false, waitedMs: this.now() - start, error: (error as Error).message };
        }
        const t = this.now();
        if (latest !== previous) {
          previous = latest;
          stableSince = t;
        } else if (t - stableSince >= settleMs) {
          return { sessionId: id, settled: true, waitedMs: t - start, output: lastLines(latest, outputLines) };
        }
        if (t - start >= timeoutMs) {
          return { sessionId: id, settled: false, waitedMs: t - start, output: lastLines(latest, outputLines) };
        }
        await sleep(pollMs);
      }
    }));
  }
}
