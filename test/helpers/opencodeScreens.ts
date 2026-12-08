import type { PaneRead } from '../../src/terminal/ItermScript.js';

/** An opencode pane: `body` above the input box; `busy` shows the "esc interrupt" status line. */
export const box = (body: string[], opts: { busy?: boolean } = {}) => [
  ...body.map(l => `     ${l}`),
  '',
  '  ┃',
  '  ┃  Build · Claude Sonnet 5.5 Anthropic',
  '  ╹' + '▀'.repeat(80),
  opts.busy ? '   ⬝■■■⬝ esc interrupt   ctrl+p commands' : '  …/repo  ctrl+p commands',
].join('\n');

export const approvalScreen = [
  '     Running the build',
  '  △ Permission required',
  '    $ git push origin feature',
  '    Allow once   Always allow   Reject',
  '  ┃',
  '  ┃  Build · Claude Sonnet 5.5 Anthropic',
  '  ╹' + '▀'.repeat(80),
  '  …/repo  ctrl+p commands',
].join('\n');

/** A batched pane read (`readScreens`) answering from `screens()`; a pane with no screen reads as an error. */
export const screenReads = (screens: () => Record<string, string>) => async (ids: string[]) =>
  new Map<string, PaneRead>(ids.map(id => [id, screens()[id] === undefined ? { error: 'not found' } : { contents: screens()[id] }]));
