/**
 * Pure screen analysis, no I/O: reads an agent pane's text the way an
 * orchestrator would. Which CLI it is (Claude Code or opencode), whether it is
 * working, waiting on an approval prompt or has quit, which lines are
 * conversation rather than input box, footer or sidebar, and how to tidy
 * output for the model. The state is pane health only; what an agent achieved
 * comes from its tasks (task_wait).
 */

import { cropOpencode, isReflowed, opencodeInputBox, opencodeUnavailableModel } from './opencodeScreen.js';

export type AgentUi = 'claude' | 'opencode';

/**
 * exited: the agent's process has quit and the pane shows a shell.
 * approval: waiting on a permission or trust prompt only a person answers.
 * working: busy (spinner / "esc to interrupt" showing).
 * model-unavailable: opencode shows its model as "(unavailable)", so nothing
 *   typed into it can be sent (e.g. the repo's config doesn't allow that provider).
 * unsent: idle with text sitting unsent in its input box (opencode).
 * starting: idle with no reply from the agent on screen yet: still starting
 *   up, or waiting for its brief.
 * idle: at its prompt.
 */
export type PaneStatus = 'exited' | 'approval' | 'working' | 'model-unavailable' | 'unsent' | 'starting' | 'idle';

/** Pane states only a person can resolve; an orchestrator is told about them (events reuses this list). */
export const BLOCKED_ON_PERSON = ['approval', 'model-unavailable', 'exited'] as const satisfies readonly PaneStatus[];

/** Footer text only a running Claude Code input box shows (a shell prompt never does). */
export const CLAUDE_UI_PATTERN = /\? for shortcuts|shift\+tab to cycle|esc to interrupt|accept edits on|plan mode on|auto mode on|bypass permissions on|· \/effort|← for agents/i;
const OPENCODE_UI_PATTERN = /ctrl\+p commands|esc interrupt|╹▀▀▀/;

const CLAUDE_BUSY = /esc to interrupt/i;
// opencode's footer reads "⬝■■■⬝ esc interrupt" while a turn runs.
const OPENCODE_BUSY = /(^|\s)esc interrupt/i;

function bottom(screen: string, n: number): string {
  return screen.replace(/\s+$/, '').split('\n').slice(-n).join('\n');
}

export function detectUi(screen: string): AgentUi | undefined {
  const tail = bottom(screen, 12);
  if (OPENCODE_UI_PATTERN.test(tail)) return 'opencode';
  if (CLAUDE_UI_PATTERN.test(tail)) return 'claude';
  return undefined;
}

export function isBusy(screen: string, ui: AgentUi | undefined = detectUi(screen)): boolean {
  if (ui === 'opencode') return OPENCODE_BUSY.test(bottom(screen, 4));
  if (ui === 'claude') return CLAUDE_BUSY.test(bottom(screen, 12));
  return false;
}

const RULE = /^\s*─{20,}\s*$/;
const GUTTER_ONLY = /^[\s┃│╹▀▄]*$/;

// opencode chrome inside the conversation: agent switches and per-reply timing lines.
const OPENCODE_CHROME = [
  /^\s*Switched agent to \S+$/,
  /^\s*▣?\s*\S+ · [^·]+ · \d+(\.\d+)?(ms|s|m)\b( · [\d.]+ tok\/s)?.*$/,
];

/**
 * The conversation part of the screen: no input box, footer or opencode
 * sidebar, trailing spaces trimmed, runs of blank lines collapsed to one.
 */
export function contentLines(screen: string, ui: AgentUi | undefined = detectUi(screen)): string[] {
  let lines = screen.split('\n').map(l => l.replace(/\s+$/, ''));

  if (ui === 'opencode') {
    lines = cropOpencode(screen);
    // The input box is the "┃" block just above the "╹▀▀▀" border; the footer is below it.
    let cut = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes('╹▀')) { cut = i; break; }
    }
    if (cut !== -1) {
      while (cut > 0 && /^\s*┃/.test(lines[cut - 1])) cut--;
      lines = lines.slice(0, cut);
    }
    lines = lines.filter(l => !OPENCODE_CHROME.some(p => p.test(l)));
  } else if (ui === 'claude') {
    // The input box sits between the last two full-width rules, footer below.
    const rules: number[] = [];
    lines.forEach((l, i) => { if (RULE.test(l)) rules.push(i); });
    if (rules.length) lines = lines.slice(0, rules[Math.max(0, rules.length - 2)]);
  }

  const out: string[] = [];
  for (const line of lines) {
    if (GUTTER_ONLY.test(line)) {
      if (out.length && out[out.length - 1] !== '') out.push('');
    } else {
      out.push(line);
    }
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  while (out.length && out[0] === '') out.shift();
  return out;
}

/**
 * The lines of `current` after the point where `previous` ended, or undefined
 * if that point can't be found (the pane was cleared, resized and rewrapped,
 * or the old lines scrolled away).
 */
export function linesAfter(previous: string[], current: string[]): string[] | undefined {
  const block = Math.min(3, previous.length);
  if (block === 0) return undefined;
  // The last line or two of a snapshot may have changed since (a spinner, a
  // line still streaming), so also try anchors that end a little earlier.
  for (let skip = 0; skip <= Math.min(4, previous.length - block); skip++) {
    const end = previous.length - skip;
    const anchor = previous.slice(end - block, end);
    for (let i = current.length - block; i >= 0; i--) {
      if (anchor.every((l, k) => current[i + k] === l)) return current.slice(i + block);
    }
  }
  return undefined;
}

export interface PaneReading {
  ui?: AgentUi;
  /** Only set for agent panes (or panes showing an approval prompt). */
  state?: PaneStatus;
  /** Why the pane is in its state, for states that need action (exited, model-unavailable, unsent, starting). */
  reason?: string;
  /**
   * "low" when the state is a guess that may be wrong: unsent and starting
   * always (they are read from what the screen lacks), and any state of an
   * opencode screen whose rows iTerm joined back together.
   */
  confidence?: 'low';
  content: string[];
}

/** Has the agent written anything yet, as opposed to only its welcome screen and the brief? */
export function hasAgentReply(content: string[], ui: AgentUi): boolean {
  if (ui === 'claude') return content.some(l => /^\s*⏺/.test(l));
  // opencode: the user's messages carry a "┃" gutter; anything else is the agent's.
  // Lines without a letter or digit are art (the logo) or rules, not a reply.
  return content.some(l => !/^\s*┃/.test(l) && /[\p{L}\p{N}]/u.test(l));
}

const EXITED_REASON = 'The agent has quit: this pane now shows a shell, so nothing typed into it reaches the agent. relaunch_agent restarts it from its brief; then task_send the work again.';

/**
 * What wait_for_sessions wants to know about one screen. `approval` comes from
 * detectApprovalPrompt; `exited` is true when the pane's registered agent has
 * quit (its foreground process is a shell), which the screen alone can't show.
 */
export function readPane(screen: string, approval: boolean, exited = false): PaneReading {
  const ui = detectUi(screen);
  const content = contentLines(screen, ui);
  if (exited) return { state: 'exited', reason: EXITED_REASON, content };
  if (!ui && !approval) return { content };
  let state: PaneStatus;
  let reason: string | undefined;
  const unavailable = ui === 'opencode' ? opencodeUnavailableModel(screen) : undefined;
  const replied = ui ? hasAgentReply(content, ui) : true;
  const unsent = ui === 'opencode' ? opencodeInputBox(screen)?.text ?? [] : [];
  if (approval) state = 'approval';
  else if (isBusy(screen, ui)) state = 'working';
  else if (unavailable) {
    state = 'model-unavailable';
    reason = `opencode shows the model ${unavailable} as unavailable here (most likely the repo's opencode config doesn't allow that provider), so nothing typed into this agent can be sent${unsent.length && !replied ? ', and its brief is still sitting unsent' : ''}. Restart it on a model that \`opencode models\` lists in its directory: relaunch_agent with model.`;
  } else if (unsent.length) {
    state = 'unsent';
    reason = replied
      ? 'Text is sitting unsent in the input box (typed by the user, or a message that did not submit). Read the pane; send_keys ["Enter"] submits it.'
      : 'The brief is sitting unsent in the input box, so the agent has not started on it. Read the pane; send_keys ["Enter"] submits it.';
  } else if (!replied) {
    state = 'starting';
    reason = 'No reply from the agent on screen yet: it may still be starting up or waiting for its brief.';
  } else state = 'idle';
  const low = state === 'unsent' || state === 'starting' || (ui === 'opencode' && isReflowed(screen));
  return { ui, state, ...(reason ? { reason } : {}), ...(low ? { confidence: 'low' as const } : {}), content };
}

/** Strips box-drawing characters and collapses whitespace. */
function plainText(text: string): string {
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
  const tail = plainText(message).slice(-24).replace(/ /g, '');
  if (tail.length < 4) return false;

  const lines = screen.split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[>❯›]/.test(plainText(lines[i]))) { start = i; break; }
  }

  let box: string[];
  if (start === -1) {
    box = lines.filter(l => plainText(l) !== '').slice(-2);
  } else {
    box = [];
    for (let i = start; i < lines.length && box.length < 8; i++) {
      if (i > start && plainText(lines[i]) === '') break; // border or blank: end of the box
      box.push(lines[i]);
    }
  }
  return box.map(plainText).join('').replace(/ /g, '').includes(tail);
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
