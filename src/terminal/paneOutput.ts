/**
 * Pane text as the model should read it: agent UI chrome dropped, blank runs
 * collapsed, last lines taken. Not responsible for deciding what a pane is doing (paneState).
 */

import { cropOpencode, opencodeInputBox } from './opencodeScreen.js';
import { contentLines, detectUi } from './paneState.js';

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
