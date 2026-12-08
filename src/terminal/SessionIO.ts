/**
 * Typing into iTerm panes (text, named keys) and reading them, for several
 * panes at once. Waiting for panes to finish is PaneWaiter's job; what a
 * screen means is paneState's.
 */

import { RunAppleScript, conciseError, defaultRunner, escapeAppleScriptLiteral, retryTransient, sleep, textExpression, typeAndSubmitBody, validateSessionId, withSession } from './applescript.js';
import { ownSessionId } from './caller.js';
import { PaneReadBatcher } from './paneReads.js';
import { detectUi, looksUnsent } from './paneState.js';
import PaneWaiter, { WaitOptions, WaitResult, recordSend } from './PaneWaiter.js';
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
  private panes: Pick<AgentPanes, 'exited' | 'exitedMany'>;
  private waiter: PaneWaiter;

  constructor(runner?: RunAppleScript, now: () => number = Date.now, panes?: SessionIO['panes']) {
    this.run = runner || defaultRunner;
    this.now = now;
    this.reads = runner ? new PaneReadBatcher(this.run) : (sharedReads ??= new PaneReadBatcher(this.run));
    // Every tool call makes a SessionIO; the default one shares its pane ttys, which never change.
    this.panes = panes ?? (runner ? new AgentPanes(this.run) : (sharedPanes ??= new AgentPanes()));
    this.waiter = new PaneWaiter(this.run, this.now, this.panes);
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
        await retryTransient(() => this.run(withSession(id, typeAndSubmitBody(typed === '' ? undefined : textExpression(typed)))));
        recordSend(id, this.now());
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

  /** Watches the panes until they settle (see PaneWaiter.wait). */
  wait(options: WaitOptions): Promise<WaitResult[]> {
    return this.waiter.wait(options);
  }
}
