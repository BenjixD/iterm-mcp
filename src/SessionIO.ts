import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { escapeAppleScriptLiteral, ownSessionId, retryTransient, typeAndSubmitBody, validateSessionId, withSession } from './ItermScript.js';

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

export const KEY_NAMES = ['Enter', 'Escape', 'Tab', 'ShiftTab', 'Backspace', 'Space', 'Up', 'Down', 'Left', 'Right', 'Home', 'End', 'PageUp', 'PageDown'];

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
 * marker (">" or "❯"), and to run until a border line or the end of the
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
}

export interface WaitResult {
  sessionId: string;
  settled: boolean;
  /** The pane is waiting on a permission or trust prompt only a person should answer. */
  needsApproval?: boolean;
  /** The lines of that prompt. */
  approvalPrompt?: string;
  /** With waitThroughApprovals: an approval prompt appeared and was answered while waiting. */
  approvalAnswered?: boolean;
  /** Watching stopped early because another pane needs approval. */
  interrupted?: boolean;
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
  // opencode: "△ Permission required" above "Allow once   Always allow   Reject".
  /permission required/i,
  /allow once\s+always allow\s+reject/i,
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

function lastLines(text: string, n: number): string {
  return tailLines(text, n);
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
  async send(
    messages: OutgoingMessage[],
    options: { collapseNewlines?: boolean; verify?: boolean; verifyDelayMs?: number } = {}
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
        const hasNewline = /[\r\n]/.test(raw);
        const textExpr = typed === ''
          ? undefined
          : collapse
            ? `"${escapeAppleScriptLiteral(typed)}"`
            : `(${typed.split(/\r?\n/).map(l => `"${escapeAppleScriptLiteral(l)}"`).join(' & return & ')})`;
        await retryTransient(() => this.run(withSession(id, typeAndSubmitBody(textExpr))));
        return { result: { sessionId: id, ok: true, ...(collapse && hasNewline ? { collapsed: true } : {}) }, typed };
      } catch (error) {
        return { result: { sessionId: String(sessionId), ok: false, error: (error as Error).message }, typed };
      }
    }));

    if (options.verify !== false) {
      await sleep(options.verifyDelayMs ?? 1_000);
      await Promise.all(sent.map(async ({ result, typed }) => {
        if (!result.ok || typed === '') return;
        try {
          const screen = await this.readContents(result.sessionId);
          if (looksUnsent(typed, screen)) result.possiblyUnsent = true;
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

  async readContents(sessionId: string): Promise<string> {
    const id = validateSessionId(sessionId);
    return retryTransient(() => this.run(withSession(id, 'return contents')));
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
    const returnOnApproval = options.returnOnApproval !== false;
    const waitThrough = options.waitThroughApprovals === true;
    const start = this.now();
    let stopAll = false;

    const snapshot = (id: string, latest: string, extra: Partial<WaitResult>): WaitResult => ({
      sessionId: id,
      settled: false,
      waitedMs: this.now() - start,
      output: lastLines(latest, outputLines),
      ...(looksScrolled(latest) ? { looksScrolled: true } : {}),
      ...extra,
    });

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
      let sawApproval = false;
      while (true) {
        try {
          latest = await this.readContents(id);
        } catch (error) {
          return { sessionId: id, settled: false, waitedMs: this.now() - start, error: (error as Error).message };
        }
        const t = this.now();
        const approval = detectApprovalPrompt(latest);

        if (approval && !waitThrough) {
          if (returnOnApproval) stopAll = true;
          return snapshot(id, latest, { needsApproval: true, approvalPrompt: approval });
        }
        if (approval) sawApproval = true;

        const key = settleKey(latest);
        if (key !== previous) {
          previous = key;
          stableSince = t;
        } else if (!approval && t - stableSince >= settleMs) {
          // A pane showing an approval prompt never counts as settled.
          return {
            ...snapshot(id, latest, {}),
            settled: true,
            ...(sawApproval ? { approvalAnswered: true } : {}),
          };
        }
        if (t - start >= timeoutMs) {
          return snapshot(id, latest, approval ? { needsApproval: true, approvalPrompt: approval } : {});
        }
        if (stopAll) {
          return snapshot(id, latest, { interrupted: true });
        }
        await sleep(pollMs);
      }
    }));
  }
}
