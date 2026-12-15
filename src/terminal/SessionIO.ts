/**
 * Typing into iTerm panes (text, named keys) and reading them, for several
 * panes at once. Waiting for panes to finish is PaneWaiter's job.
 */

import { RunAppleScript, conciseError, defaultRunner, escapeAppleScriptLiteral, retryTransient, textExpression, typeAndSubmitBody, validateSessionId, withSession } from './applescript.js';
import { ownPaneId } from './ownPane.js';
import PaneWaiter, { WaitOptions, WaitResult } from './PaneWaiter.js';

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

export interface SendOptions {
  /** Turn newlines into spaces (default true), since a newline would submit a Claude prompt early. */
  collapseNewlines?: boolean;
}

/** Pause between keys in sendKeys, so each is handled before the next arrives. */
const KEY_PAUSE_SECONDS = 0.05;

/**
 * Talks to several iTerm sessions at once: send to many panes without
 * waiting, and wait on many panes concurrently.
 */
export default class SessionIO {
  private run: RunAppleScript;
  private now: () => number;
  private waiter: PaneWaiter;

  constructor(runner?: RunAppleScript, now: () => number = Date.now) {
    this.run = runner || defaultRunner;
    this.now = now;
    this.waiter = new PaneWaiter(this.run, this.now);
  }

  /**
   * Types each message into its pane and presses Return, all concurrently,
   * without waiting for a response. Newlines would submit an agent CLI's
   * prompt early, so by default they are collapsed into spaces.
   */
  async send(messages: OutgoingMessage[], options: SendOptions = {}): Promise<SendResult[]> {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error('messages must be a non-empty array');
    }
    const collapseNewlines = options.collapseNewlines !== false;
    return Promise.all(messages.map(message => this.typeMessage(message, collapseNewlines)));
  }

  private async typeMessage({ sessionId, text }: OutgoingMessage, collapseNewlines: boolean): Promise<SendResult> {
    const raw = String(text ?? '');
    const typed = collapseNewlines ? raw.replace(/\s*[\r\n]+\s*/g, ' ').trim() : raw;
    try {
      const id = this.pane(sessionId, 'type into');
      await this.submit(id, typed);
      const collapsed = collapseNewlines && /[\r\n]/.test(raw);
      return { sessionId: id, ok: true, ...(collapsed ? { collapsed: true } : {}) };
    } catch (error) {
      return { sessionId: String(sessionId), ok: false, error: conciseError(error) };
    }
  }

  private async submit(sessionId: string, text: string): Promise<void> {
    const textToType = text === '' ? undefined : textExpression(text);
    await retryTransient(() => this.run(withSession(sessionId, typeAndSubmitBody(textToType))));
  }

  /** A valid session id that is not this server's own pane, which must never be typed into. */
  private pane(sessionId: unknown, action: 'type into' | 'send keys to'): string {
    const id = validateSessionId(String(sessionId ?? ''));
    if (id === ownPaneId()) throw new Error(`Refusing to ${action} the session this MCP server is running in (your own pane)`);
    return id;
  }

  /**
   * Presses keys in one pane, in order, without pressing Return afterwards.
   * For example ["End"] to jump to the bottom of a scrolled view, or
   * ["Down", "Enter"] to pick a menu option.
   */
  async sendKeys(sessionId: string, keys: string[]): Promise<void> {
    const id = this.pane(sessionId, 'send keys to');
    if (!Array.isArray(keys) || keys.length === 0) throw new Error('keys must be a non-empty array');
    const body = keys
      .map(k => `write text ${keyExpression(String(k))} newline NO`)
      .join(`\n    delay ${KEY_PAUSE_SECONDS}\n    `);
    await retryTransient(() => this.run(withSession(id, body)));
  }

  /** Watches the panes until they settle (see PaneWaiter.wait). */
  wait(options: WaitOptions): Promise<WaitResult[]> {
    return this.waiter.wait(options);
  }
}
