// Reading files that tool arguments name.
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { expandHome } from './paths.js';

/** The text of a file a tool argument (`messageFile`, `taskFile`) names: `~` expanded, relative to the working directory. Throws if it is missing or empty. */
export function readTextFile(path: string, argument: string): string {
  const file = resolve(expandHome(path));
  let text: string;
  try {
    if (!statSync(file).isFile()) throw new Error('not a file');
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`${argument} does not exist or is not a readable file: ${file}`);
  }
  if (!text.trim()) throw new Error(`${argument} is empty: ${file}`);
  return text.trim();
}
