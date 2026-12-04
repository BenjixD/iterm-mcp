/**
 * Reads an agent pane's screen the way an orchestrator would: which CLI it
 * is, whether it is working, what its last STATUS line says, and which lines
 * are conversation rather than input box, footer or sidebar. Lets
 * wait_for_sessions report a state instead of making the model work it out
 * from raw screen text every round.
 */

export type AgentUi = 'claude' | 'opencode';

/**
 * approval: waiting on a permission or trust prompt only a person answers.
 * working: busy (spinner / "esc to interrupt" showing).
 * done | blocked | needs-input: idle, and its last STATUS line says so.
 * idle: at its prompt with no STATUS line.
 */
export type PaneState = 'approval' | 'working' | 'done' | 'blocked' | 'needs-input' | 'idle';

export interface PaneStatus {
  kind: 'done' | 'blocked' | 'needs-input';
  /** The whole STATUS line. */
  line: string;
}

/** Footer text only a running Claude Code input box shows (a shell prompt never does). */
export const CLAUDE_UI_PATTERN = /\? for shortcuts|shift\+tab to cycle|esc to interrupt|accept edits on|plan mode on|auto mode on|bypass permissions on/i;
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

/**
 * The conversation part of the screen: no input box, footer or opencode
 * sidebar, trailing spaces trimmed, runs of blank lines collapsed to one.
 */
export function contentLines(screen: string, ui: AgentUi | undefined = detectUi(screen)): string[] {
  let lines = screen.split('\n').map(l => l.replace(/\s+$/, ''));

  if (ui === 'opencode') {
    // The input box is the "┃" block just above the "╹▀▀▀" border; the footer is below it.
    let cut = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes('╹▀')) { cut = i; break; }
    }
    if (cut !== -1) {
      while (cut > 0 && /^\s*┃/.test(lines[cut - 1])) cut--;
      lines = lines.slice(0, cut);
    }
    const width = Math.max(0, ...lines.map(l => l.length));
    lines = lines.map(l => withoutSidebar(l, width));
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

// A STATUS line the agent wrote. Lines starting with a "┃" gutter (opencode)
// or a ">" / "❯" prompt (Claude) echo the user's own messages, such as a
// brief that mentions the STATUS format, so they don't count.
const STATUS_LINE = /^[\s⏺●•]*STATUS:\s*(done|blocked|needs-input)\b/i;

export function lastStatus(lines: string[]): PaneStatus | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (/^\s*[┃>❯]/.test(line)) continue;
    const m = line.match(STATUS_LINE);
    if (m) return { kind: m[1].toLowerCase() as PaneStatus['kind'], line: line.trim().replace(/^[⏺●•]\s*/, '') };
  }
  return undefined;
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
  state?: PaneState;
  status?: PaneStatus;
  content: string[];
}

/** What wait_for_sessions wants to know about one screen. `approval` comes from detectApprovalPrompt. */
export function readPane(screen: string, approval: boolean): PaneReading {
  const ui = detectUi(screen);
  const content = contentLines(screen, ui);
  if (!ui && !approval) return { content };
  const status = lastStatus(content);
  let state: PaneState;
  if (approval) state = 'approval';
  else if (isBusy(screen, ui)) state = 'working';
  else state = status?.kind ?? 'idle';
  return { ui, state, ...(status ? { status } : {}), content };
}

/**
 * Pane output as the model should see it: without the agent UI's chrome
 * (separator rules, "Brewed for 3s" timers, an empty input prompt) or the
 * STATUS line already reported on its own, and with blank runs collapsed.
 */
export function compactOutput(output: string, statusLine?: string): string {
  const kept = output.split('\n')
    .map(line => line.replace(/\s+$/, ''))
    .filter(line => !/^\s*[─━-]{8,}.*$/.test(line))
    .filter(line => !/^\s*[✻✽✶✳✢·*]\s+\S+ for \d+[smh]/.test(line))
    .filter(line => !/^\s*[❯>]\s*$/.test(line))
    .filter(line => !/^\s*⏵⏵ /.test(line))
    .filter(line => !/^\s*\? for shortcuts\s*$/.test(line))
    .filter(line => !(statusLine && line.trim() === statusLine.trim()));
  const collapsed: string[] = [];
  for (const line of kept) {
    if (line.trim() === '' && (collapsed.length === 0 || collapsed[collapsed.length - 1].trim() === '')) continue;
    collapsed.push(line);
  }
  while (collapsed.length && collapsed[collapsed.length - 1].trim() === '') collapsed.pop();
  return collapsed.join('\n');
}
