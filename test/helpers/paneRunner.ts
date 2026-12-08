import type { RunAppleScript } from '../../src/terminal/applescript.js';

const FIELD_SEP = '\u001f';
const RECORD_SEP = '\u001e';

/** The pane id a one-pane script (withSession) looks for. */
const singleId = (script: string) => script.match(/\) is "([^"]+)" then/)?.[1];

/** The pane ids a batched read (readPanesScript) looks for. */
const batchIds = (script: string): string[] | undefined => {
  const list = script.match(/set wanted to \{([^}]*)\}/)?.[1];
  return list === undefined ? undefined : [...list.matchAll(/"([^"]+)"/g)].map(m => m[1]);
};

/**
 * A fake iTerm for tests: answers pane reads, single or batched, with
 * `screenOf(id)`. Returning undefined means the pane doesn't exist; throwing
 * fails that pane's read. Any other script gets `other`'s answer.
 */
export function paneRunner(
  screenOf: (id: string, script: string) => string | undefined | Promise<string | undefined>,
  other: (script: string) => string | Promise<string> = () => '',
): RunAppleScript {
  return async (script: string) => {
    const ids = batchIds(script);
    if (ids) {
      let out = '';
      for (const id of ids) {
        try {
          const screen = await screenOf(id, script);
          if (screen !== undefined) out += `${id}${FIELD_SEP}ok${FIELD_SEP}${screen}${RECORD_SEP}`;
        } catch (error) {
          out += `${id}${FIELD_SEP}error${FIELD_SEP}${(error as Error).message}${RECORD_SEP}`;
        }
      }
      return `${out}${FIELD_SEP}lookup${FIELD_SEP}${RECORD_SEP}\n`;
    }
    const id = /\bcontents\b/.test(script) ? singleId(script) : undefined;
    if (id) {
      const screen = await screenOf(id, script);
      if (screen === undefined) throw new Error(`iTerm session not found: ${id}`);
      return screen;
    }
    return other(script);
  };
}
