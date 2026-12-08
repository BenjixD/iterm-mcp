import { conciseError } from '../terminal/ItermScript.js';

/**
 * The error a tool call fails with. A failed osascript's message holds the
 * whole script (about 1.5 KB); the caller needs only the line that says what
 * went wrong. Other errors pass through untouched.
 */
export function toolError(error: unknown): unknown {
  const brief = conciseError(error);
  return brief === (error as Error)?.message ? error : new Error(brief);
}
