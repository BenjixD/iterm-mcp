/**
 * opencode's screen geometry: tab bar and sidebar beside the conversation, rows
 * that iTerm joined when the pane was narrowed, and the input box. Pure text analysis.
 */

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
