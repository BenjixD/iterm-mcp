/** Pane text as the model should read it: trailing spaces cut, blank runs collapsed, last lines taken. */

/**
 * The last `n` lines of a screen, with trailing spaces trimmed and each run
 * of blank lines collapsed to one. Full-screen apps pad the screen with empty
 * rows (or rows holding only a "┃" gutter), which otherwise used up the whole budget.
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
