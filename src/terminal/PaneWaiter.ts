/**
 * Watches several panes until they settle: reads them together every round
 * and decides a pane is done once its text has stopped changing. It knows
 * nothing about what runs in a pane. Not responsible for typing into panes
 * (SessionIO) or for formatting results (waitFormat).
 */

import { RunAppleScript, conciseError, validateSessionId } from './applescript.js';
import { sleep } from '../shared/index.js';
import { PaneRead, readPanes } from './paneReads.js';
import { tailLines } from './paneOutput.js';

export interface WaitOptions {
  sessionIds: string[];
  /** Give up after this long. */
  timeoutMs?: number;
  /** A pane is settled once its text stops changing for this long. */
  settleMs?: number;
  pollMs?: number;
  /** Lines of output to return per pane. 0: none. */
  outputLines?: number;
  /** "all" (default): return once every pane has settled. "any": return as soon as one has; the others come back `interrupted`. */
  returnWhen?: 'all' | 'any';
}

export interface WaitResult {
  sessionId: string;
  settled: boolean;
  /** Watching stopped early because another pane settled. */
  interrupted?: boolean;
  waitedMs: number;
  output?: string;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_SETTLE_MS = 3_000;
const DEFAULT_POLL_MS = 500;
const DEFAULT_OUTPUT_LINES = 40;
/**
 * Lines of each pane read per round, at least. A pane's text includes its
 * scrollback (hundreds of lines); what changes is near the bottom.
 */
const MIN_READ_LINES = 400;

/** One pane's state between rounds: step() takes the pane's latest read and returns its result once that is final. */
class PaneWatch {
  private lastScreen: string | undefined;
  private unchangedSince: number;

  constructor(readonly sessionId: string, private readonly settleMs: number, now: number) {
    this.unchangedSince = now;
  }

  step(read: PaneRead, at: number): { settled: true; text: string } | { settled: false; text?: string; error?: string } {
    if ('error' in read) return { settled: false, error: conciseError(read.error) };
    if (read.contents !== this.lastScreen) {
      this.lastScreen = read.contents;
      this.unchangedSince = at;
      return { settled: false, text: read.contents };
    }
    return at - this.unchangedSince >= this.settleMs ? { settled: true, text: read.contents } : { settled: false, text: read.contents };
  }
}

export default class PaneWaiter {
  constructor(private readonly run: RunAppleScript, private readonly now: () => number) {}

  /**
   * Watches every pane. Each round reads all panes still being watched with
   * one AppleScript (see readPanes). A pane settles when it stops changing
   * for `settleMs`. Returns when every pane has settled ("all"), when the
   * first one has ("any"), or at `timeoutMs`.
   */
  async wait(options: WaitOptions): Promise<WaitResult[]> {
    const ids = options.sessionIds;
    if (!Array.isArray(ids) || ids.length === 0) throw new Error('sessionIds must be a non-empty array');
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    const outputLines = options.outputLines ?? DEFAULT_OUTPUT_LINES;
    const returnAny = options.returnWhen === 'any';
    const startedAt = this.now();
    const result = (sessionId: string, extra: Partial<WaitResult>, text?: string): WaitResult => ({
      sessionId,
      settled: false,
      waitedMs: this.now() - startedAt,
      ...(outputLines > 0 && text !== undefined ? { output: tailLines(text, outputLines) } : {}),
      ...extra,
    });

    const results: WaitResult[] = new Array(ids.length);
    const watching = new Map<number, PaneWatch>();
    ids.forEach((rawId, index) => {
      try {
        watching.set(index, new PaneWatch(validateSessionId(String(rawId ?? '')), settleMs, startedAt));
      } catch (error) {
        results[index] = result(String(rawId), { error: conciseError(error) });
      }
    });
    const lastText = new Map<number, string>();

    while (watching.size > 0) {
      const sessionIds = [...new Set([...watching.values()].map(watch => watch.sessionId))];
      const reads = await this.readRound(sessionIds, Math.max(MIN_READ_LINES, outputLines * 3));
      const at = this.now();
      let ended = false;
      for (const [index, watch] of [...watching]) {
        const step = watch.step(reads.get(watch.sessionId) ?? { error: `iTerm session not found: ${watch.sessionId}` }, at);
        if (step.text !== undefined) lastText.set(index, step.text);
        if ('error' in step && step.error) {
          results[index] = result(watch.sessionId, { error: step.error });
          watching.delete(index);
          ended ||= returnAny;
        } else if (step.settled) {
          results[index] = result(watch.sessionId, { settled: true }, step.text);
          watching.delete(index);
          ended ||= returnAny;
        }
      }
      const timedOut = at - startedAt >= timeoutMs;
      if (watching.size > 0 && (ended || timedOut)) {
        for (const [index, watch] of watching) {
          results[index] = result(watch.sessionId, ended ? { interrupted: true } : {}, lastText.get(index));
        }
        break;
      }
      if (watching.size > 0) await sleep(pollMs);
    }
    return results;
  }

  private async readRound(sessionIds: string[], readLines: number): Promise<Map<string, PaneRead>> {
    try {
      return await readPanes(this.run, sessionIds, readLines);
    } catch (error) {
      // The script itself failed (iTerm not running, say): every pane gets the error.
      return new Map(sessionIds.map(id => [id, { error: conciseError(error) }]));
    }
  }
}
