/**
 * Watches several panes until they settle: reads them together every round,
 * tracks each pane's state (working, idle, waiting on an approval prompt,
 * exited) and decides when it is done. Not responsible for typing into panes
 * (SessionIO) or for formatting results (waitFormat).
 */

import { RunAppleScript, conciseError, sleep, validateSessionId } from './applescript.js';
import { callerAgentSessionId, callerSessionId } from './caller.js';
import { PaneRead, readPanes } from './paneReads.js';
import { AgentUi, PaneReading, PaneStatus, detectApprovalPrompt, linesAfter, looksScrolled, readPane, settleKey } from './paneState.js';
import { compactOutput } from './paneOutput.js';
import type AgentPanes from './AgentPanes.js';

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
  /**
   * Stop watching every pane as soon as any pane is waiting on an approval
   * (permission or trust prompt), so the caller can tell the user. Default true.
   */
  returnOnApproval?: boolean;
  /**
   * Keep watching panes that show an approval prompt until the user has
   * answered it and the pane settles again (or the timeout). Default false.
   */
  waitThroughApprovals?: boolean;
  /**
   * With waitThroughApprovals: a prompt still unanswered after this long ends
   * the wait anyway (needsApproval, approvalPendingMs), so the user can be
   * reminded instead of the caller waiting silently. Default 180000.
   */
  maxApprovalWaitMs?: number;
  /** Ids of panes that are registered agents: they are checked for a quit agent (state "exited"). */
  agentPanes?: string[];
  /**
   * "all" (default): return once every pane has settled. "any": return as
   * soon as one pane settles with something new or needs approval; the rest
   * come back with `interrupted: true` and their current state. Panes that
   * are quiet with nothing new since the last wait don't end an "any" wait.
   */
  returnWhen?: 'all' | 'any';
  /**
   * Agent panes (Claude Code, opencode) count as settled once they have not
   * been working for this long, instead of waiting for settleMs of no
   * change. Default 1000.
   */
  idleMs?: number;
  /**
   * An agent pane with no reply on screen yet (state "starting") counts as
   * settled only after this long, so a worker that is still starting up
   * isn't reported as idle. Default 15000.
   */
  startingMs?: number;
  /**
   * Return only the lines added since the last wait returned this pane to
   * the same caller (default true). Falls back to the last lines if the
   * earlier output can't be found on screen.
   */
  newOnly?: boolean;
}

export interface WaitResult {
  sessionId: string;
  settled: boolean;
  /** The pane is waiting on a permission or trust prompt only a person should answer. */
  needsApproval?: boolean;
  /** The lines of that prompt. */
  approvalPrompt?: string;
  /** With waitThroughApprovals: how long the prompt had been waiting when maxApprovalWaitMs ended the wait. */
  approvalPendingMs?: number;
  /** With waitThroughApprovals: an approval prompt appeared and was answered while waiting. */
  approvalAnswered?: boolean;
  /** Watching stopped early because another pane needs attention. */
  interrupted?: boolean;
  /** Which agent CLI the pane shows, if recognised. */
  ui?: AgentUi;
  /** For agent panes: see PaneStatus (working, idle, approval, starting, model-unavailable, unsent or exited). */
  state?: PaneStatus;
  /** Why the pane is in its state, for exited, model-unavailable, unsent and starting. */
  reason?: string;
  /** "low" when the state is a guess from the screen that may be wrong (see PaneReading). */
  confidence?: 'low';
  /** opencode: the pane shows another session (tab) than the one its agent was launched on. */
  otherTab?: { showing: string; launched: string; running?: boolean };
  /** `output` holds only lines added since this pane was last returned to you. */
  outputIsNew?: boolean;
  /** Nothing was added since this pane was last returned to you. */
  unchanged?: boolean;
  /**
   * The pane shows Claude Code's "Jump to bottom" hint, so its view is
   * scrolled up and the output may be old. Only detects that hint.
   */
  looksScrolled?: boolean;
  waitedMs: number;
  output?: string;
  error?: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_SETTLE_MS = 3_000;
const DEFAULT_IDLE_MS = 1_000;
const DEFAULT_STARTING_MS = 15_000;
const DEFAULT_POLL_MS = 500;
const DEFAULT_OUTPUT_LINES = 40;
const DEFAULT_MAX_APPROVAL_WAIT_MS = 180_000;

/**
 * An agent that was just sent a message may not show it is working for a
 * moment; until then an idle screen doesn't mean the reply is in.
 */
const SEND_GRACE_MS = 3_000;
/**
 * Lines of each pane read per round, at least. A pane's text includes its
 * scrollback (hundreds of lines); the screen, its input box and the latest
 * reply are all near the bottom.
 */
const MIN_READ_LINES = 400;
/** Lines returned for a pane that is still working when another pane ends an "any" wait. */
const PEEK_LINES = 5;
/** How much of the content a wait remembers per pane to find what is new next time. */
const SEEN_TAIL_LINES = 200;

/** When this server last typed into each pane. */
const lastSentAt = new Map<string, number>();
/**
 * Per caller and pane: the content lines a wait last returned, so the next
 * wait can return only what's new. One server may serve several opencode
 * sessions, so it is keyed by caller too.
 */
const seenContent = new Map<string, string[]>();
const seenKey = (sessionId: string) => `${callerAgentSessionId() ?? callerSessionId() ?? ''}\u0000${sessionId}`;

/** Notes that text was typed into a pane just now (see SEND_GRACE_MS). */
export function recordSend(sessionId: string, at: number): void {
  lastSentAt.set(sessionId, at);
}

/** Forgets sends and seen output (for tests). */
export function resetWaitMemory(): void {
  lastSentAt.clear();
  seenContent.clear();
}

interface WaitSettings {
  timeoutMs: number;
  settleMs: number;
  idleMs: number;
  startingMs: number;
  pollMs: number;
  outputLines: number;
  returnOnApproval: boolean;
  waitThroughApprovals: boolean;
  maxApprovalWaitMs: number;
  returnAny: boolean;
  newOnly: boolean;
  agentPanes: Set<string>;
  readLines: number;
}

function resolveSettings(options: WaitOptions): WaitSettings {
  const outputLines = options.outputLines ?? DEFAULT_OUTPUT_LINES;
  return {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    settleMs: options.settleMs ?? DEFAULT_SETTLE_MS,
    idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
    startingMs: options.startingMs ?? DEFAULT_STARTING_MS,
    pollMs: options.pollMs ?? DEFAULT_POLL_MS,
    outputLines,
    returnOnApproval: options.returnOnApproval !== false,
    waitThroughApprovals: options.waitThroughApprovals === true,
    maxApprovalWaitMs: options.maxApprovalWaitMs ?? DEFAULT_MAX_APPROVAL_WAIT_MS,
    returnAny: options.returnWhen === 'any',
    newOnly: options.newOnly !== false,
    agentPanes: new Set(options.agentPanes ?? []),
    readLines: Math.max(MIN_READ_LINES, outputLines * 3),
  };
}

/** What the panes of one wait call share: when it began, whether it is ending, and which panes are quiet. */
class WaitRun {
  /** Set once the wait is ending: panes still being watched return as interrupted. */
  stopAll = false;
  private readonly startedAt: number;
  private readonly quiet = new Set<string>();
  private active: number;

  constructor(readonly settings: WaitSettings, readonly now: () => number, paneCount: number) {
    this.startedAt = now();
    this.active = paneCount;
  }

  elapsedMs(): number {
    return this.now() - this.startedAt;
  }

  timedOut(at: number): boolean {
    return at - this.startedAt >= this.settings.timeoutMs;
  }

  /** Records that a pane is done. In "any" mode, the wait ends once every pane still watched is quiet. */
  finish(result: WaitResult): WaitResult {
    this.active--;
    if (this.settings.returnAny && this.quiet.size >= this.active) this.stopAll = true;
    return result;
  }

  /** Marks a settled pane as having nothing new. Returns true when every pane still watched is quiet. */
  markQuiet(sessionId: string): boolean {
    this.quiet.add(sessionId);
    return this.quiet.size >= this.active;
  }

  markBusy(sessionId: string): void {
    this.quiet.delete(sessionId);
  }

  /**
   * One pane's result. `remember` records the content as seen by this
   * caller, so the next wait returns only what follows it; only done for
   * results the caller gets in full.
   */
  result(sessionId: string, screen: string, reading: PaneReading, extra: Partial<WaitResult>, remember: boolean): WaitResult {
    const { newOnly, outputLines } = this.settings;
    const key = seenKey(sessionId);
    const previous = newOnly ? seenContent.get(key) : undefined;
    const fresh = previous ? linesAfter(previous, reading.content) : undefined;
    const lines = fresh ?? reading.content;
    const limit = extra.interrupted && reading.state === 'working' ? Math.min(PEEK_LINES, outputLines) : outputLines;
    if (remember) seenContent.set(key, reading.content.slice(-SEEN_TAIL_LINES));
    return {
      sessionId,
      settled: false,
      waitedMs: this.elapsedMs(),
      ...(reading.ui ? { ui: reading.ui } : {}),
      ...(reading.state ? { state: reading.state } : {}),
      ...(reading.reason ? { reason: reading.reason } : {}),
      ...(reading.confidence ? { confidence: reading.confidence } : {}),
      // Drop the agent UI's chrome before taking the last lines, so they are content.
      output: compactOutput(lines.join('\n')).split('\n').slice(-limit).join('\n'),
      ...(fresh !== undefined ? { outputIsNew: true } : {}),
      ...(fresh !== undefined && fresh.length === 0 ? { unchanged: true } : {}),
      ...(looksScrolled(screen) ? { looksScrolled: true } : {}),
      ...extra,
    };
  }
}

/** One pane's state between rounds: step() takes the pane's latest read and returns its result once that is final. */
class PaneWatch {
  private lastScreenKey: string | undefined;
  private unchangedSince: number;
  private idleSince: number | undefined;
  private sawBusy = false;
  private sawApproval = false;
  private approvalSince: number | undefined;

  constructor(readonly sessionId: string, private readonly run: WaitRun) {
    this.unchangedSince = run.now();
  }

  step(read: PaneRead, exited: boolean): WaitResult | undefined {
    const { run } = this;
    const { returnAny, returnOnApproval } = run.settings;
    if ('error' in read) {
      if (returnAny) run.stopAll = true;
      return run.finish({ sessionId: this.sessionId, settled: false, waitedMs: run.elapsedMs(), error: conciseError(read.error) });
    }

    const screen = read.contents;
    const at = run.now();
    const approval = detectApprovalPrompt(screen);
    const reading = readPane(screen, approval !== null, exited);
    const finish = (extra: Partial<WaitResult>, remember: boolean) => run.finish(run.result(this.sessionId, screen, reading, extra, remember));

    if (exited) {
      if (returnAny) run.stopAll = true;
      return finish({ settled: true }, true);
    }
    const approvalEnd = this.approvalEnd(approval, at);
    if (approvalEnd) {
      if (returnOnApproval || returnAny) run.stopAll = true;
      return finish(approvalEnd, true);
    }
    if (reading.state === 'working') this.sawBusy = true;

    // Both checks update state, so both run every round.
    const screenStill = this.screenStill(screen, reading, approval, at);
    const agentIdle = this.agentIdle(reading, approval, at);
    if (screenStill || agentIdle) {
      const settled = this.settledResult(screen, reading, finish);
      if (settled) return settled;
    } else {
      run.markBusy(this.sessionId);
    }

    if (run.timedOut(at)) return finish(approval ? { needsApproval: true, approvalPrompt: approval } : {}, false);
    if (run.stopAll) return finish({ interrupted: true }, false);
    return undefined;
  }

  /**
   * What to return now for a pane that shows an approval prompt, or undefined
   * to keep watching: with waitThroughApprovals, until the prompt has gone
   * unanswered for maxApprovalWaitMs, so nobody waits silently on it.
   */
  private approvalEnd(approval: string | null, at: number): Partial<WaitResult> | undefined {
    if (!approval) {
      this.approvalSince = undefined;
      return undefined;
    }
    const prompt = { needsApproval: true, approvalPrompt: approval };
    const { waitThroughApprovals, maxApprovalWaitMs } = this.run.settings;
    if (!waitThroughApprovals) return prompt;
    this.sawApproval = true;
    this.approvalSince ??= at;
    const pendingMs = at - this.approvalSince;
    return pendingMs >= maxApprovalWaitMs ? { ...prompt, approvalPendingMs: pendingMs } : undefined;
  }

  /** Has the screen stopped changing for settleMs? A prompt never counts, nor does a starting agent's still screen. */
  private screenStill(screen: string, reading: PaneReading, approval: string | null, at: number): boolean {
    const key = settleKey(screen);
    if (key !== this.lastScreenKey) {
      this.lastScreenKey = key;
      this.unchangedSince = at;
      return false;
    }
    return !approval && reading.state !== 'starting' && at - this.unchangedSince >= this.run.settings.settleMs;
  }

  /** Has a recognised agent pane been idle (not working) long enough, and has its reply had time to start? */
  private agentIdle(reading: PaneReading, approval: string | null, at: number): boolean {
    if (!reading.ui) return false;
    if (approval || reading.state === 'working') {
      this.idleSince = undefined;
      return false;
    }
    this.idleSince ??= at;
    const sentAt = lastSentAt.get(this.sessionId);
    const replyMayNotHaveStarted = sentAt !== undefined && at - sentAt < SEND_GRACE_MS && !this.sawBusy;
    const { idleMs, startingMs } = this.run.settings;
    const quietFor = reading.state === 'starting' ? Math.max(idleMs, startingMs) : idleMs;
    return at - this.idleSince >= quietFor && !replyMayNotHaveStarted;
  }

  /**
   * The result for a pane that has settled, or undefined in "any" mode when
   * it has nothing new and other panes are still being watched.
   */
  private settledResult(screen: string, reading: PaneReading, finish: (extra: Partial<WaitResult>, remember: boolean) => WaitResult): WaitResult | undefined {
    const { run } = this;
    const extra = { settled: true, ...(this.sawApproval ? { approvalAnswered: true } : {}) };
    if (!run.settings.returnAny) return finish(extra, true);
    const peek = run.result(this.sessionId, screen, reading, extra, false);
    if (!peek.unchanged) {
      run.stopAll = true;
      return finish(extra, true);
    }
    const everythingQuiet = run.markQuiet(this.sessionId);
    if (run.stopAll || everythingQuiet) {
      run.stopAll = true;
      return finish(extra, true);
    }
    return undefined;
  }
}

/** The panes of a SessionIO, as far as waiting needs them: which registered agents have quit. */
export type AgentExits = Pick<AgentPanes, 'exitedMany'>;

export default class PaneWaiter {
  constructor(private readonly run: RunAppleScript, private readonly now: () => number, private readonly panes: AgentExits) {}

  /**
   * Watches every pane. Each round reads all panes still being watched with
   * one AppleScript (see readPanes), then moves each pane's state along. A
   * pane settles when it stops changing for `settleMs`, or, for a recognised
   * agent pane, once it has not been working for `idleMs`. Returns when every
   * pane has settled ("all"), when the first one settles with something new
   * ("any"), or at `timeoutMs`.
   */
  async wait(options: WaitOptions): Promise<WaitResult[]> {
    const ids = options.sessionIds;
    if (!Array.isArray(ids) || ids.length === 0) throw new Error('sessionIds must be a non-empty array');
    const settings = resolveSettings(options);
    const run = new WaitRun(settings, this.now, ids.length);

    const results: WaitResult[] = new Array(ids.length);
    const watching = new Map<number, PaneWatch>();
    ids.forEach((rawId, index) => {
      try {
        watching.set(index, new PaneWatch(validateSessionId(String(rawId ?? '')), run));
      } catch (error) {
        results[index] = run.finish({ sessionId: String(rawId), settled: false, waitedMs: 0, error: conciseError(error) });
      }
    });

    while (watching.size > 0) {
      const sessionIds = [...new Set([...watching.values()].map(watch => watch.sessionId))];
      const reads = await this.readRound(sessionIds, settings.readLines);
      const readable = sessionIds.filter(id => settings.agentPanes.has(id) && reads.get(id) && !('error' in reads.get(id)!));
      const exited = await this.panes.exitedMany(readable);
      const advance = () => {
        for (const [index, watch] of [...watching]) {
          const read = reads.get(watch.sessionId) ?? { error: `iTerm session not found: ${watch.sessionId}` };
          const done = watch.step(read, exited.has(watch.sessionId));
          if (done) {
            results[index] = done;
            watching.delete(index);
          }
        }
      };
      advance();
      // Once the wait is ending, panes handled earlier in this round are told, from the same read.
      if (run.stopAll) advance();
      if (watching.size > 0) await sleep(settings.pollMs);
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
