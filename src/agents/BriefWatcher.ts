// Watchers for a freshly launched agent: types Claude's brief once its input box is ready, and checks that opencode took its brief.
import { sleep } from '../terminal/applescript.js';
import { CLAUDE_UI_PATTERN, readPane } from '../terminal/paneState.js';
import SessionIO from '../terminal/SessionIO.js';
import { detectApprovalPrompt } from '../terminal/paneState.js';

/** An agent that started but can't work: its model is unavailable in its directory, or its brief sits unsent. */
export interface LaunchProblem {
  state: 'model-unavailable' | 'unsent';
  reason: string;
}

export type StartCheck =
  | { submitted: true }
  | { submitted: false; problem?: LaunchProblem; note?: string };

export interface BriefWatchOptions {
  /** Give up after this long (a person may take a while to answer a trust prompt). */
  timeoutMs?: number;
  pollMs?: number;
  /** The input box must look ready for this long before typing, so late dialogs are caught. */
  stableMs?: number;
  /** Claude: how long launch watches for the brief to go in before reporting it unsent (or timeoutMs if smaller). */
  claudeStartMs?: number;
  /** opencode: how long to watch for the brief to be taken (or timeoutMs if smaller). */
  submitTimeoutMs?: number;
  /** opencode: a brief left in the input box this long is reported as unsent. */
  unsentMs?: number;
}

/**
 * Lines read from the bottom of a pane while a new agent starts: enough for
 * opencode's screen, or for Claude's input box and the dialogs above it, not
 * the whole scrollback.
 */
const START_TAIL_LINES = 200;
const READY_TAIL_LINES = 100;
const CLAUDE_INPUT_BOX_LINES = 12;

const OPENCODE_SUBMIT_TIMEOUT_MS = 45_000;
const OPENCODE_POLL_MS = 500;
const UNSENT_AFTER_MS = 8_000;
const CLAUDE_START_TIMEOUT_MS = 20_000;
const CLAUDE_POLL_MS = 1_000;
const DELIVERY_TIMEOUT_MS = 15 * 60_000;
const INPUT_BOX_STABLE_MS = 2_000;

/**
 * Is the pane at Claude Code's empty input box, ready to take a message? False
 * while a trust or permission dialog is up, or before Claude has started.
 */
export function claudeReadyForInput(screen: string): boolean {
  return !detectApprovalPrompt(screen) && CLAUDE_UI_PATTERN.test(screen.split('\n').slice(-CLAUDE_INPUT_BOX_LINES).join('\n'));
}

/** Message typed into a new agent to hand it its brief. */
export function briefMessage(briefPath: string): string {
  return `Your starting brief is in ${briefPath}. Read it now and follow it.`;
}

export default class BriefWatcher {
  constructor(private readonly io: SessionIO, private readonly options: BriefWatchOptions = {}) {}

  /**
   * Watches a freshly started opencode agent until it takes its brief. Spots
   * a model opencode shows as unavailable, and a brief left sitting in the
   * input box, so neither is reported as a good launch.
   */
  async checkOpencodeStart(sessionId: string): Promise<StartCheck> {
    const timeoutMs = Math.min(this.options.submitTimeoutMs ?? OPENCODE_SUBMIT_TIMEOUT_MS, this.options.timeoutMs ?? Infinity);
    const pollMs = this.options.pollMs ?? OPENCODE_POLL_MS;
    const unsentMs = this.options.unsentMs ?? UNSENT_AFTER_MS;
    const start = Date.now();
    let unsentSince: number | undefined;
    let last: ReturnType<typeof readPane> | undefined;
    while (Date.now() - start < timeoutMs) {
      await sleep(pollMs);
      let screen: string;
      try {
        screen = await this.io.readContents(sessionId, START_TAIL_LINES);
      } catch {
        return { submitted: false, note: 'The pane could not be read.' };
      }
      const reading = readPane(screen, detectApprovalPrompt(screen) !== null);
      last = reading;
      if (reading.ui !== 'opencode') continue;
      if (reading.state === 'model-unavailable') return { submitted: false, problem: { state: 'model-unavailable', reason: reading.reason! } };
      if (reading.state === 'unsent') {
        unsentSince ??= Date.now();
        if (Date.now() - unsentSince >= unsentMs) return { submitted: false, problem: { state: 'unsent', reason: reading.reason! } };
        continue;
      }
      unsentSince = undefined;
      // Working, waiting on a permission, or showing the brief as sent.
      if (reading.state !== 'starting' || reading.content.some(l => /^\s*┃/.test(l))) return { submitted: true };
    }
    if (last?.state === 'unsent') return { submitted: false, problem: { state: 'unsent', reason: last.reason! } };
    return { submitted: false, note: last?.ui ? 'opencode started, but it was not seen taking its brief yet.' : 'opencode was not seen starting.' };
  }

  /**
   * Watches a freshly started Claude for a short while after launch, so a brief
   * that is not going in is not reported as a good launch. The brief itself is
   * typed by deliverBrief, which keeps waiting after this returns. A trust or
   * permission prompt is a note (the brief follows once someone answers it); a
   * pane that shows neither the input box nor a prompt we know is `unsent`.
   */
  async checkClaudeStart(sessionId: string, delivered: Promise<boolean>): Promise<StartCheck> {
    const timeoutMs = Math.min(this.options.claudeStartMs ?? CLAUDE_START_TIMEOUT_MS, this.options.timeoutMs ?? Infinity);
    const pollMs = this.options.pollMs ?? CLAUDE_POLL_MS;
    let result: boolean | undefined;
    void delivered.then(r => { result = r; });
    const start = Date.now();
    let screen = '';
    while (Date.now() - start < timeoutMs) {
      await sleep(pollMs);
      if (result !== undefined) return result ? { submitted: true } : { submitted: false, problem: { state: 'unsent', reason: 'The brief could not be typed: the pane is gone or the agent never reached its input box.' } };
      try {
        screen = await this.io.readContents(sessionId, READY_TAIL_LINES);
      } catch {
        return { submitted: false, note: 'The pane could not be read.' };
      }
      const prompt = detectApprovalPrompt(screen);
      if (prompt) {
        const lines = prompt.split('\n').filter(l => l.trim());
        const first = lines.find(l => /\?|trust|permission|proceed/i.test(l)) ?? lines[0] ?? 'a prompt';
        return { submitted: false, note: `Claude is waiting on a prompt in the pane ("${first.trim().slice(0, 80)}"). The user has to answer it there; the brief is typed once the input box is ready.` };
      }
    }
    if (result === true) return { submitted: true };
    return { submitted: false, problem: { state: 'unsent', reason: `Claude showed neither its input box nor a prompt it knows within ${Math.round(timeoutMs / 1000)} s, so its brief has not been typed. Read the pane: an unrecognised dialog may be waiting for an answer (the brief is typed automatically once the input box shows).` } };
  }

  /**
   * Types the brief into a freshly started Claude once its input box is ready.
   * Passing the brief on the command line fired it before Claude had cleared
   * its trust / permission dialogs, and it was lost. Resolves true if sent.
   */
  async deliverBrief(sessionId: string, briefPath: string): Promise<boolean> {
    const timeoutMs = this.options.timeoutMs ?? DELIVERY_TIMEOUT_MS;
    const pollMs = this.options.pollMs ?? CLAUDE_POLL_MS;
    const stableMs = this.options.stableMs ?? INPUT_BOX_STABLE_MS;
    const start = Date.now();
    let readySince: number | undefined;
    while (Date.now() - start < timeoutMs) {
      await sleep(pollMs);
      let screen: string;
      try {
        screen = await this.io.readContents(sessionId, READY_TAIL_LINES);
      } catch {
        return false; // pane gone
      }
      if (!claudeReadyForInput(screen)) { readySince = undefined; continue; }
      readySince ??= Date.now();
      if (Date.now() - readySince < stableMs) continue;
      const [result] = await this.io.send([{ sessionId, text: briefMessage(briefPath) }], { verify: false });
      return result.ok;
    }
    return false;
  }
}
