import { PaneRead, PaneReadBatcher, RunAppleScript, callerAgentSessionId, conciseError, defaultRunner, escapeAppleScriptLiteral, ownSessionId, readContentsScript, readPanes, retryTransient, sleep, typeAndSubmitBody, validateSessionId, withSession } from './ItermScript.js';
import { AgentUi, PaneReading, PaneState, detectUi, linesAfter, readPane, compactOutput } from './PaneState.js';
import AgentPanes, { exitedError } from './AgentPanes.js';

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
  /**
   * True if, a moment after pressing Return, the end of the message still
   * appears in the bottom lines of the pane — it may be sitting unsent in a
   * prompt. A heuristic: check the pane before acting on it.
   */
  possiblyUnsent?: boolean;
}

/** Named keys for sendKeys, as AppleScript string expressions. */
const KEYS: Record<string, string> = {
  enter: '(ASCII character 13)',
  return: '(ASCII character 13)',
  escape: '(ASCII character 27)',
  esc: '(ASCII character 27)',
  tab: '(ASCII character 9)',
  shifttab: '((ASCII character 27) & "[Z")',
  backspace: '(ASCII character 127)',
  space: '" "',
  up: '((ASCII character 27) & "[A")',
  down: '((ASCII character 27) & "[B")',
  right: '((ASCII character 27) & "[C")',
  left: '((ASCII character 27) & "[D")',
  home: '((ASCII character 27) & "[H")',
  end: '((ASCII character 27) & "[F")',
  pageup: '((ASCII character 27) & "[5~")',
  pagedown: '((ASCII character 27) & "[6~")',
};

const KEY_NAMES = ['Enter', 'Escape', 'Tab', 'ShiftTab', 'Backspace', 'Space', 'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown'];

export function keyExpression(key: string): string {
  const named = KEYS[key.toLowerCase().replace(/[\s_-]/g, '')];
  if (named) return named;
  // A single printable character, e.g. "y" or "2" to answer a menu.
  if ([...key].length === 1 && /^[\x20-\x7E]$/.test(key)) return `"${escapeAppleScriptLiteral(key)}"`;
  throw new Error(`Unknown key "${key}". Use one of ${KEY_NAMES.join(', ')}, or a single printable character.`);
}

/** Strips box-drawing characters and collapses whitespace. */
function normalize(text: string): string {
  return text.replace(/[\u2500-\u257F]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Does the end of `message` still show in the pane's input box?
 *
 * The input box is taken to start at the last line that begins with a prompt
 * marker (">", "❯" or "›"), and to run until a border line or the end of the
 * screen. That excludes the echo of an already-submitted message, which sits
 * above the input box. Without a prompt line, the last two non-empty lines are
 * checked. A heuristic for flagging panes to look at, not a guarantee.
 */
export function looksUnsent(message: string, screen: string): boolean {
  const tail = normalize(message).slice(-24).replace(/ /g, '');
  if (tail.length < 4) return false;

  const lines = screen.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[>❯›]/.test(normalize(lines[i]))) { start = i; break; }
  }

  let box: string[];
  if (start === -1) {
    box = lines.filter(l => normalize(l) !== '').slice(-2);
  } else {
    box = [];
    for (let i = start; i < lines.length && box.length < 8; i++) {
      if (i > start && normalize(lines[i]) === '') break; // border or blank: end of the box
      box.push(lines[i]);
    }
  }
  return box.map(normalize).join('').replace(/ /g, '').includes(tail);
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
  /** For agent panes: see PaneState (working, idle, approval, starting, model-unavailable, unsent or exited). */
  state?: PaneState;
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

const APPROVAL_PATTERNS = [
  /do you want to (proceed|make this edit|create|run|allow|use|fetch|delete|overwrite)/i,
  /do you trust the files in this folder/i,
  /yes, and don'?t ask again/i,
  /no, and tell claude what to do differently/i,
  /^\s*[❯>]\s*1\.\s*yes\b/im,
  // Claude Code, when --add-dir names a folder it hasn't seen.
  /is this a directory you created or one you trust/i,
  // The same dialog, whose sentence wraps over two lines in a narrow pane.
  /adding a new directory/i,
  /this session hasn'?t worked here before/i,
  // opencode: "△ Permission required" above "Allow once   Always allow   Reject".
  /permission required/i,
  /allow once\s+always allow\s+reject/i,
  // Claude Code 2.1.337's trust question for a new folder: "Quick safety check: Is this a
  // project you created or one you trust?" with "Yes, I trust this folder".
  /is this a project you created or one you trust/i,
  /quick safety check/i,
  /yes, i trust this folder/i,
];

/**
 * If the bottom of the screen shows a Claude Code or opencode approval prompt
 * (a permission request or the folder-trust question), return its lines.
 * A heuristic based on the prompt wording.
 */
export function detectApprovalPrompt(screen: string): string | null {
  const lines = screen.replace(/\s+$/, '').split('\n');
  const bottom = lines.slice(-30);
  const hit = bottom.findIndex(line => APPROVAL_PATTERNS.some(p => p.test(line)));
  if (hit === -1) return null;
  const from = Math.max(0, hit - 6);
  return bottom.slice(from, Math.min(bottom.length, hit + 8))
    .map(l => l.replace(/[\u2500-\u257F]/g, ' ').replace(/\s+$/, ''))
    .filter(l => l.trim() !== '')
    .join('\n');
}

/** Does the screen show Claude Code's hint that its view is scrolled up? */
export function looksScrolled(screen: string): boolean {
  return /jump to bottom/i.test(screen.split('\n').slice(-8).join('\n'));
}

/** When this server last typed into each pane. */
const lastSentAt = new Map<string, number>();
/**
 * Per caller and pane: the content lines wait() last returned, so the next
 * wait can return only what's new. One server may serve several opencode
 * sessions, so it is keyed by caller too.
 */
const seenContent = new Map<string, string[]>();
const seenKey = (sessionId: string) => `${callerAgentSessionId() ?? ownSessionId() ?? ''}\u0000${sessionId}`;

/** Forgets sends and seen output (for tests). */
export function resetWaitMemory(): void {
  lastSentAt.clear();
  seenContent.clear();
}

/**
 * What has to stop changing for a pane to count as settled. opencode's top
 * line lists recent sessions, with a spinner next to any that is running, so
 * an idle opencode pane kept changing while any other session (say, the
 * orchestrator) worked. Spinners there are ignored; spinners anywhere else
 * still count, since they mean the pane's own agent is busy.
 */
export function settleKey(screen: string): string {
  const nl = screen.indexOf('\n');
  const first = nl === -1 ? screen : screen.slice(0, nl);
  const rest = nl === -1 ? '' : screen.slice(nl);
  return first.replace(/[\u2800-\u28FF]/g, ' ') + rest;
}

/**
 * An agent that was just sent a message may not show it is working for a
 * moment; until then an idle screen doesn't mean the reply is in.
 */
const SEND_GRACE_MS = 3_000;
/**
 * Lines of each pane that wait() reads per round, at least. A pane's text
 * includes its scrollback (hundreds of lines); the screen, its input box and the
 * latest reply are all near the bottom.
 */
const WAIT_TAIL_LINES = 400;
/** Lines returned for a pane that is still working when another pane ends an "any" wait. */
const PEEK_LINES = 5;

/**
 * The last `n` lines of a screen, with trailing spaces trimmed and each run
 * of blank lines collapsed to one. Full-screen apps such as opencode pad the
 * screen with empty rows (or rows holding only a "┃" gutter) between the
 * conversation and the input box, which otherwise used up the whole budget.
 */
export function tailLines(text: string, n: number): string {
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    const blank = /^[\s┃│]*$/.test(line);
    if (blank) {
      if (out.length && out[out.length - 1] !== '') out.push('');
    } else {
      out.push(line);
    }
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.slice(-n).join('\n');
}

let sharedPanes: AgentPanes | undefined;
let sharedReads: PaneReadBatcher | undefined;

/**
 * Talks to several iTerm sessions at once: send to many panes without
 * waiting, and wait on many panes concurrently.
 */
export default class SessionIO {
  private run: RunAppleScript;
  private now: () => number;
  private reads: PaneReadBatcher;
  private panes: Pick<AgentPanes, 'exited'> & Partial<Pick<AgentPanes, 'exitedMany'>>;

  constructor(runner?: RunAppleScript, now: () => number = Date.now, panes?: SessionIO['panes']) {
    this.run = runner || defaultRunner;
    this.now = now;
    this.reads = runner ? new PaneReadBatcher(this.run) : (sharedReads ??= new PaneReadBatcher(this.run));
    // Every tool call makes a SessionIO; the default one shares its pane ttys, which never change.
    this.panes = panes ?? (runner ? new AgentPanes(this.run) : (sharedPanes ??= new AgentPanes()));
  }

  /**
   * Types each message into its pane and presses Return, all concurrently,
   * without waiting for a response. Newlines would submit a Claude prompt
   * early, so by default they are collapsed into spaces. A pane listed in
   * agentPanes whose agent has exited is refused, not typed into.
   */
  async send(
    messages: OutgoingMessage[],
    options: { collapseNewlines?: boolean; verify?: boolean; verifyDelayMs?: number; agentPanes?: string[] } = {}
  ): Promise<SendResult[]> {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error('messages must be a non-empty array');
    }
    const collapse = options.collapseNewlines !== false;
    const own = ownSessionId();

    const sent = await Promise.all(messages.map(async ({ sessionId, text }): Promise<{ result: SendResult; typed: string }> => {
      const raw = String(text ?? '');
      const typed = collapse ? raw.replace(/\s*[\r\n]+\s*/g, ' ').trim() : raw;
      try {
        const id = validateSessionId(String(sessionId ?? ''));
        if (id === own) throw new Error('Refusing to type into the session this MCP server is running in (your own pane)');
        if (options.agentPanes?.includes(id) && await this.panes.exited(id)) throw new Error(exitedError());
        const hasNewline = /[\r\n]/.test(raw);
        const textExpr = typed === ''
          ? undefined
          : collapse
            ? `"${escapeAppleScriptLiteral(typed)}"`
            : `(${typed.split(/\r?\n/).map(l => `"${escapeAppleScriptLiteral(l)}"`).join(' & return & ')})`;
        await retryTransient(() => this.run(withSession(id, typeAndSubmitBody(textExpr))));
        lastSentAt.set(id, this.now());
        return { result: { sessionId: id, ok: true, ...(collapse && hasNewline ? { collapsed: true } : {}) }, typed };
      } catch (error) {
        return { result: { sessionId: String(sessionId), ok: false, error: conciseError(error) }, typed };
      }
    }));

    if (options.verify !== false) {
      await sleep(options.verifyDelayMs ?? 600);
      await Promise.all(sent.map(async ({ result, typed }) => {
        if (!result.ok || typed === '') return;
        try {
          const screen = await this.readContents(result.sessionId);
          // A shell echoes what is typed at its prompt, which would always look unsent.
          if (detectUi(screen) && looksUnsent(typed, screen)) result.possiblyUnsent = true;
        } catch {
          // Verification is best effort.
        }
      }));
    }
    return sent.map(s => s.result);
  }

  /**
   * Presses keys in one pane, in order, without pressing Return afterwards.
   * For example ["End"] to jump to the bottom of a scrolled view, or
   * ["Down", "Enter"] to pick a menu option.
   */
  async sendKeys(sessionId: string, keys: string[]): Promise<void> {
    const id = validateSessionId(sessionId);
    if (id === ownSessionId()) throw new Error('Refusing to send keys to the session this MCP server is running in (your own pane)');
    if (!Array.isArray(keys) || keys.length === 0) throw new Error('keys must be a non-empty array');
    const body = keys
      .map(k => `write text ${keyExpression(String(k))} newline NO`)
      .join('\n    delay 0.05\n    ');
    await retryTransient(() => this.run(withSession(id, body)));
  }

  /** A pane's text, scrollback included, or only its last `tailLines` lines. */
  async readContents(sessionId: string, tailLines?: number): Promise<string> {
    return this.reads.read(sessionId, tailLines);
  }

  /** Which of these registered agent panes show a shell because their agent quit. */
  private async exitedAgents(ids: string[]): Promise<Set<string>> {
    if (this.panes.exitedMany) return this.panes.exitedMany(ids);
    const exited = await Promise.all(ids.map(async id => (await this.panes.exited(id)) ? id : undefined));
    return new Set(exited.filter((id): id is string => id !== undefined));
  }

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
    const timeoutMs = options.timeoutMs ?? 120_000;
    const settleMs = options.settleMs ?? 3_000;
    const idleMs = options.idleMs ?? 1_000;
    const startingMs = options.startingMs ?? 15_000;
    const pollMs = options.pollMs ?? 500;
    const outputLines = options.outputLines ?? 40;
    const returnOnApproval = options.returnOnApproval !== false;
    const waitThrough = options.waitThroughApprovals === true;
    const maxApprovalWaitMs = options.maxApprovalWaitMs ?? 180_000;
    const any = options.returnWhen === 'any';
    const newOnly = options.newOnly !== false;
    const agentPanes = new Set(options.agentPanes ?? []);
    const tailLines = Math.max(WAIT_TAIL_LINES, outputLines * 3);
    const start = this.now();
    let stopAll = false;
    // "any" mode: panes that are quiet with nothing new, and how many panes are still being watched.
    const quiet = new Set<string>();
    let active = ids.length;
    const finish = (result: WaitResult): WaitResult => {
      active--;
      if (any && quiet.size >= active) stopAll = true;
      return result;
    };

    /**
     * One pane's result. `remember` records the content as seen by this
     * caller, so the next wait returns only what follows it; only done for
     * results the caller gets in full.
     */
    const result = (id: string, latest: string, reading: PaneReading, extra: Partial<WaitResult>, remember: boolean): WaitResult => {
      const key = seenKey(id);
      const previous = newOnly ? seenContent.get(key) : undefined;
      const fresh = previous ? linesAfter(previous, reading.content) : undefined;
      const lines = fresh ?? reading.content;
      const limit = extra.interrupted && reading.state === 'working' ? Math.min(PEEK_LINES, outputLines) : outputLines;
      if (remember) seenContent.set(key, reading.content.slice(-200));
      return {
        sessionId: id,
        settled: false,
        waitedMs: this.now() - start,
        ...(reading.ui ? { ui: reading.ui } : {}),
        ...(reading.state ? { state: reading.state } : {}),
        ...(reading.reason ? { reason: reading.reason } : {}),
        ...(reading.confidence ? { confidence: reading.confidence } : {}),
        // Drop the agent UI's chrome before taking the last lines, so they are content.
        output: compactOutput(lines.join('\n')).split('\n').slice(-limit).join('\n'),
        ...(fresh !== undefined ? { outputIsNew: true } : {}),
        ...(fresh !== undefined && fresh.length === 0 ? { unchanged: true } : {}),
        ...(looksScrolled(latest) ? { looksScrolled: true } : {}),
        ...extra,
      };
    };

    /**
     * One pane's state between rounds: `step` takes the pane's latest read
     * and returns its result once that is final.
     */
    const watch = (id: string) => {
      let previous: string | undefined;
      let stableSince = this.now();
      let idleSince: number | undefined;
      let sawBusy = false;
      let latest = '';
      let reading: PaneReading = { content: [] };
      let sawApproval = false;
      let approvalSince: number | undefined;

      const step = (read: PaneRead, exited: boolean): WaitResult | undefined => {
        if ('error' in read) {
          if (any) stopAll = true;
          return finish({ sessionId: id, settled: false, waitedMs: this.now() - start, error: conciseError(read.error) });
        }
        latest = read.contents;
        const t = this.now();
        const approval = detectApprovalPrompt(latest);
        reading = readPane(latest, approval !== null, exited);

        if (exited) {
          if (any) stopAll = true;
          return finish(result(id, latest, reading, { settled: true }, true));
        }
        if (approval && !waitThrough) {
          if (returnOnApproval || any) stopAll = true;
          return finish(result(id, latest, reading, { needsApproval: true, approvalPrompt: approval }, true));
        }
        if (approval) {
          sawApproval = true;
          approvalSince ??= t;
          // Don't wait silently on a prompt nobody is answering.
          if (t - approvalSince >= maxApprovalWaitMs) {
            if (returnOnApproval || any) stopAll = true;
            return finish(result(id, latest, reading, { needsApproval: true, approvalPrompt: approval, approvalPendingMs: t - approvalSince }, true));
          }
        } else {
          approvalSince = undefined;
        }
        if (reading.state === 'working') sawBusy = true;

        let settled = false;
        const key = settleKey(latest);
        if (key !== previous) {
          previous = key;
          stableSince = t;
        } else if (!approval && reading.state !== 'starting' && t - stableSince >= settleMs) {
          // A pane showing an approval prompt never counts as settled, and a
          // starting agent's screen is still while it loads.
          settled = true;
        }
        if (reading.ui && !approval && reading.state !== 'working') {
          idleSince ??= t;
          const sentAt = lastSentAt.get(id);
          const replyMayNotHaveStarted = sentAt !== undefined && t - sentAt < SEND_GRACE_MS && !sawBusy;
          const quietFor = reading.state === 'starting' ? Math.max(idleMs, startingMs) : idleMs;
          if (t - idleSince >= quietFor && !replyMayNotHaveStarted) settled = true;
        } else if (reading.ui) {
          idleSince = undefined;
        }

        if (settled) {
          const extra = { settled: true, ...(sawApproval ? { approvalAnswered: true } : {}) };
          if (!any) return finish(result(id, latest, reading, extra, true));
          const peek = result(id, latest, reading, extra, false);
          if (!peek.unchanged) {
            stopAll = true;
            return finish(result(id, latest, reading, extra, true));
          }
          // Quiet with nothing new: keep watching, unless everything is quiet.
          if (peek.unchanged) quiet.add(id); else quiet.delete(id);
          if (stopAll || quiet.size >= active) {
            stopAll = true;
            return finish(result(id, latest, reading, extra, true));
          }
        } else {
          quiet.delete(id);
        }

        if (t - start >= timeoutMs) {
          return finish(result(id, latest, reading, approval ? { needsApproval: true, approvalPrompt: approval } : {}, false));
        }
        if (stopAll) {
          return finish(result(id, latest, reading, { interrupted: true }, false));
        }
        return undefined;
      };

      return { id, step };
    };

    const results: WaitResult[] = new Array(ids.length);
    const watching = new Map<number, ReturnType<typeof watch>>();
    ids.forEach((rawId, index) => {
      try {
        watching.set(index, watch(validateSessionId(String(rawId ?? ''))));
      } catch (error) {
        results[index] = finish({ sessionId: String(rawId), settled: false, waitedMs: 0, error: conciseError(error) });
      }
    });

    while (watching.size > 0) {
      const paneIds = [...new Set([...watching.values()].map(w => w.id))];
      let reads: Map<string, PaneRead>;
      try {
        reads = await readPanes(this.run, paneIds, tailLines);
      } catch (error) {
        // The script itself failed (iTerm not running, say): every pane gets the error.
        reads = new Map(paneIds.map(id => [id, { error: conciseError(error) }]));
      }
      const exitedNow = await this.exitedAgents(paneIds.filter(id => agentPanes.has(id) && reads.get(id) && !('error' in reads.get(id)!)));
      const advance = () => {
        for (const [index, pane] of [...watching]) {
          const done = pane.step(reads.get(pane.id) ?? { error: `iTerm session not found: ${pane.id}` }, exitedNow.has(pane.id));
          if (done) {
            results[index] = done;
            watching.delete(index);
          }
        }
      };
      advance();
      // Once the wait is ending, panes handled earlier in this round are told, from the same read.
      if (stopAll) advance();
      if (watching.size > 0) await sleep(pollMs);
    }
    return results;
  }
}
