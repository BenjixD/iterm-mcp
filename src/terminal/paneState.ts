/**
 * Pure screen analysis, no I/O: reads an agent pane's text the way an
 * orchestrator would. Which CLI it is (Claude Code or opencode), whether it is
 * working, waiting on an approval prompt or has quit, which lines are
 * conversation rather than input box, footer or sidebar, and how to tidy
 * output for the model. The state is pane health only; what an agent achieved
 * comes from its tasks (task_wait).
 */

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

/** Cuts opencode's sidebar, which shares rows with the conversation far to the right. */
function withoutSidebar(line: string, width: number): string {
  const gap = /\s{8,}(?=\S)/g;
  let m: RegExpExecArray | null;
  while ((m = gap.exec(line))) {
    if (m.index + m[0].length >= width * 0.6) return line.slice(0, m.index);
  }
  return line;
}

// Rows of opencode's sidebar that mark where its column starts.
const SIDEBAR_MARKER = /(?<=\s{2})(Context|▼ MCP|▶ MCP|[\d,.]+K? tokens|\d+% used|\$[\d.]+ spent|• \S+\s+(Connected|Failed|Disabled|Connecting\S*))\s*$/;

/**
 * The column where opencode's sidebar starts, read from rows it always
 * shows (Context, token count, MCP list). Undefined when the pane is too
 * narrow for opencode to show a sidebar.
 */
export function opencodeSidebarColumn(lines: string[]): number | undefined {
  const counts = new Map<number, number>();
  for (const line of lines) {
    const m = line.match(SIDEBAR_MARKER);
    if (m?.index !== undefined && m.index >= 20) counts.set(m.index, (counts.get(m.index) ?? 0) + 1);
  }
  let best: number | undefined;
  for (const [col, n] of counts) if (n >= 2 && (best === undefined || n > counts.get(best)!)) best = col;
  return best;
}

/** opencode's tab bar of recent sessions, on the top row: "  Fix login   • New session      +". */
function isOpencodeTabBar(line: string): boolean {
  return /\S.*\s\+\s*$/.test(line) && !/^\s*┃/.test(line);
}

/**
 * The row width of a reflowed opencode screen, or undefined if it isn't
 * reflowed. When a pane is narrowed after opencode drew it, iTerm can join
 * its rows, each padded to the old width, into one long line, so the input
 * box border "╹▀▀▀" ends up far from the start of its line. The old width is
 * the one that puts the border back at column 2 and makes the most chunks
 * start like a row (with spaces or a gutter).
 */
export function reflowWidth(lines: string[]): number | undefined {
  let border = -1;
  for (const line of lines) {
    const i = line.indexOf('╹');
    if (i !== -1) border = i;
  }
  if (border <= 10) return undefined;
  let best: { score: number; width: number } | undefined;
  for (let width = 40; width <= 300; width++) {
    if (border > width && (border - 2) % width !== 0) continue;
    let starts = 0;
    let rowLike = 0;
    for (const line of lines) {
      for (let k = width; k < line.length; k += width) {
        starts++;
        if (' ┃╹'.includes(line[k])) rowLike++;
      }
    }
    if (starts === 0) continue;
    const score = rowLike / starts;
    if (!best || score > best.score) best = { score, width };
  }
  return best && best.score >= 0.8 ? best.width : undefined;
}

/** Splits rows that iTerm joined back into rows of the given width. */
function unreflow(lines: string[], width: number): string[] {
  return lines.flatMap(line => {
    if (line.length <= width) return [line];
    const rows: string[] = [];
    for (let k = 0; k < line.length; k += width) rows.push(line.slice(k, k + width).replace(/\s+$/, ''));
    return rows;
  });
}

/** Was this opencode screen reflowed (rows joined), so readings from it are less certain? */
export function isReflowed(screen: string): boolean {
  return reflowWidth(screen.split('\n').map(l => l.replace(/\s+$/, ''))) !== undefined;
}

/**
 * An opencode screen without its tab bar and sidebar, so only the
 * conversation column, input box and footer are left.
 */
export function cropOpencode(screen: string): string[] {
  let lines = screen.split('\n').map(l => l.replace(/\s+$/, ''));
  const reflowed = reflowWidth(lines);
  if (reflowed !== undefined) lines = unreflow(lines, reflowed);
  const first = lines.findIndex(l => l.trim() !== '');
  if (first !== -1 && first <= 1 && isOpencodeTabBar(lines[first])) lines[first] = '';
  const border = lines.map(l => l.includes('╹▀')).lastIndexOf(true);
  const body = border === -1 ? lines : lines.slice(0, border);
  const col = opencodeSidebarColumn(body);
  if (col !== undefined) {
    for (let i = 0; i < body.length; i++) lines[i] = lines[i].slice(0, col).replace(/\s+$/, '');
  } else {
    const width = Math.max(0, ...body.map(l => l.length));
    for (let i = 0; i < body.length; i++) lines[i] = withoutSidebar(lines[i], width);
  }
  return lines;
}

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

export interface OpencodeInputBox {
  /** Text typed in the box and not yet sent. */
  text: string[];
  /** The "Build · Claude Sonnet 5.5 Anthropic" row at the bottom of the box. */
  modelLine?: string;
}

/** opencode's input box: the "┃" rows just above its "╹▀▀▀" border, the last of them naming the agent and model. */
export function opencodeInputBox(screen: string): OpencodeInputBox | undefined {
  const lines = cropOpencode(screen);
  const border = lines.map(l => l.includes('╹▀')).lastIndexOf(true);
  if (border === -1) return undefined;
  let start = border;
  while (start > 0 && /^\s*┃/.test(lines[start - 1])) start--;
  const rows = lines.slice(start, border).map(l => l.replace(/^\s*┃/, '').trim());
  const filled = rows.map((r, i) => [r, i] as const).filter(([r]) => r !== '');
  const last = filled[filled.length - 1];
  const modelLine = last && / · /.test(last[0]) ? last[0] : undefined;
  const text = (modelLine ? filled.slice(0, -1) : filled)
    .map(([r]) => r)
    // Rows of only gutters or borders (left over from a reflowed screen) hold no text.
    .filter(r => /[\p{L}\p{N}]/u.test(r))
    .filter(r => !/^Ask anything\b/i.test(r));
  return { text, ...(modelLine ? { modelLine } : {}) };
}

/**
 * The model opencode says is unavailable, from its input box ("Build ·
 * claude-opus-5-5 (unavailable) anthropic") or its "Model unavailable" toast.
 */
export function opencodeUnavailableModel(screen: string): string | undefined {
  const line = opencodeInputBox(screen)?.modelLine;
  const m = line?.match(/^(?:\S+ · )?(.+?)\s*\(unavailable\)\s*(\S*)/i);
  if (m) return m[2] ? `${m[2]}/${m[1]}` : m[1];
  const toast = screen.replace(/[┃│]/g, ' ').replace(/\s+/g, ' ').match(/Model unavailable\s*x?\s*(\S+) is not available in this session'?s location/i);
  return toast?.[1];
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

/**
 * Pane output as the model should see it: without the agent UI's chrome
 * (separator rules, "Brewed for 3s" timers, an empty input prompt), and with
 * blank runs collapsed.
 */
export function compactOutput(output: string): string {
  return collapseBlanks(dedent(chromeFree(output.split('\n').map(line => line.replace(/\s+$/, '')))));
}

/**
 * What read_terminal_output returns: trailing spaces cut and blank runs
 * collapsed on every pane; an agent UI's chrome is dropped too, but a plain
 * shell pane's lines are never judged (a rule line there may be real output).
 * For opencode that includes the input box and footer, except text typed in
 * the box and a model it calls unavailable, which are kept as "[input box]"
 * lines. `keepChrome` leaves the opencode screen whole (e.g. while a
 * permission prompt is up, which sits where the input box is).
 */
export function tidyOutput(output: string, { keepChrome = false }: { keepChrome?: boolean } = {}): string {
  const ui = detectUi(output);
  if (ui === 'opencode' && !keepChrome) {
    const box = opencodeInputBox(output);
    const kept = [...(box?.text ?? []), ...(box?.modelLine && /unavailable/i.test(box.modelLine) ? [box.modelLine] : [])];
    return collapseBlanks(dedent([...contentLines(output, 'opencode'), ...kept.map(t => `[input box] ${t}`)]));
  }
  const lines = output.split('\n').map(line => line.replace(/\s+$/, ''));
  return collapseBlanks(ui ? dedent(chromeFree(lines)) : lines);
}

/**
 * opencode draws its messages behind a "┃" gutter and indents the rest: without
 * the gutter, and with the indentation every line shares taken off, the text is
 * the same and shorter. Only done when every line is indented, so unrelated
 * text keeps its layout.
 */
function dedent(lines: string[]): string[] {
  const plain = lines.map(line => line.replace(/^(\s*)┃ ?/, '$1'));
  const body = plain.filter(line => line.trim() !== '');
  const indent = body.length ? Math.min(...body.map(line => line.match(/^ */)![0].length)) : 0;
  return indent >= 2 ? plain.map(line => line.slice(Math.min(indent, line.length))) : plain;
}

function chromeFree(lines: string[]): string[] {
  return lines
    .filter(line => !/^\s*Press ctrl\+b to move running work to the background\s*$/.test(line))
    .filter(line => !/^\s*[─━-]{8,}.*$/.test(line))
    .filter(line => !/^\s*[✻✽✶✳✢·*]\s+\S+ for \d+[smh]/.test(line))
    .filter(line => !/^\s*[❯>]\s*$/.test(line))
    .filter(line => !/^\s*⏵⏵ /.test(line))
    .filter(line => !/^\s*\? for shortcuts\s*$/.test(line));
}

function collapseBlanks(kept: string[]): string {
  const collapsed: string[] = [];
  for (const line of kept) {
    if (line.trim() === '' && (collapsed.length === 0 || collapsed[collapsed.length - 1].trim() === '')) continue;
    collapsed.push(line);
  }
  while (collapsed.length && collapsed[collapsed.length - 1].trim() === '') collapsed.pop();
  return collapsed.join('\n');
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
