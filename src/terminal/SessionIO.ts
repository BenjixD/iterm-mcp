/**
 * Typing into iTerm panes (text, named keys) and reading them, for several
 * panes at once. Waiting for panes to finish is PaneWaiter's job; what a
 * screen means is paneState's.
 */

import { RunAppleScript, conciseError, defaultRunner, escapeAppleScriptLiteral, retryTransient, textExpression, typeAndSubmitBody, validateSessionId, withSession } from './applescript.js';
import { sleep } from '../shared/index.js';
import { callerSessionId } from './caller.js';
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

export interface SendOptions {
  /** Turn newlines into spaces (default true), since a newline would submit a Claude prompt early. */
  collapseNewlines?: boolean;
  /** Check afterwards whether the text still sits in the input box (default true). */
  verify?: boolean;
  verifyDelayMs?: number;
  /** Ids of registered agent panes: those whose agent has exited are refused. */
  agentPanes?: string[];
}

/** What typeMessage typed, kept to verify it afterwards. */
interface TypedMessage {
  result: SendResult;
  typed: string;
}

/** How long to let a pane process Return before checking whether the text was submitted. */
const DEFAULT_VERIFY_DELAY_MS = 600;
/** Pause between keys in sendKeys, so each is handled before the next arrives. */
const KEY_PAUSE_SECONDS = 0.05;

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
  async send(messages: OutgoingMessage[], options: SendOptions = {}): Promise<SendResult[]> {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error('messages must be a non-empty array');
    }
    const collapseNewlines = options.collapseNewlines !== false;
    const sent = await Promise.all(messages.map(message => this.typeMessage(message, collapseNewlines, options.agentPanes ?? [])));

    if (options.verify !== false) {
      await sleep(options.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS);
      await Promise.all(sent.map(({ result, typed }) => this.flagIfUnsent(result, typed)));
    }
    return sent.map(({ result }) => result);
  }

  /** Types `text` into one pane and presses Return, without verifying or waiting. Rejects on failure. */
  async typeLine(sessionId: string, text: string): Promise<void> {
    await this.submit(this.pane(sessionId, 'type into'), text);
  }

  private async typeMessage({ sessionId, text }: OutgoingMessage, collapseNewlines: boolean, agentPanes: string[]): Promise<TypedMessage> {
    const raw = String(text ?? '');
    const typed = collapseNewlines ? raw.replace(/\s*[\r\n]+\s*/g, ' ').trim() : raw;
    try {
      const id = this.pane(sessionId, 'type into');
      if (agentPanes.includes(id) && await this.panes.exited(id)) throw new Error(exitedError());
      await this.submit(id, typed);
      const collapsed = collapseNewlines && /[\r\n]/.test(raw);
      return { result: { sessionId: id, ok: true, ...(collapsed ? { collapsed: true } : {}) }, typed };
    } catch (error) {
      return { result: { sessionId: String(sessionId), ok: false, error: conciseError(error) }, typed };
    }
  }

  private async submit(sessionId: string, text: string): Promise<void> {
    const textToType = text === '' ? undefined : textExpression(text);
    await retryTransient(() => this.run(withSession(sessionId, typeAndSubmitBody(textToType))));
    recordSend(sessionId, this.now());
  }

  /** A valid session id that is not this server's own pane, which must never be typed into. */
  private pane(sessionId: unknown, action: 'type into' | 'send keys to'): string {
    const id = validateSessionId(String(sessionId ?? ''));
    if (id === callerSessionId()) throw new Error(`Refusing to ${action} the session this MCP server is running in (your own pane)`);
    return id;
  }

  /** Sets possiblyUnsent on the result when the typed text still shows in the pane's input box. Best effort. */
  private async flagIfUnsent(result: SendResult, typed: string): Promise<void> {
    if (!result.ok || typed === '') return;
    try {
      const screen = await this.readContents(result.sessionId);
      // A shell echoes what is typed at its prompt, which would always look unsent.
      if (detectUi(screen) && looksUnsent(typed, screen)) result.possiblyUnsent = true;
    } catch {
      // The pane may be gone by now; the send itself already succeeded.
    }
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

  /** A pane's text, scrollback included, or only its last `tailLines` lines. */
  async readContents(sessionId: string, tailLines?: number): Promise<string> {
    return this.reads.read(sessionId, tailLines);
  }

  /** Watches the panes until they settle (see PaneWaiter.wait). */
  wait(options: WaitOptions): Promise<WaitResult[]> {
    return this.waiter.wait(options);
  }
}
