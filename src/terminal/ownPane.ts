/**
 * Which iTerm pane this server runs in. iTerm sets ITERM_SESSION_ID (e.g.
 * "w0t1p0:9B3C...") in every shell, so a server started by a client in a pane
 * inherits it. A server shared by several sessions (opencode's background
 * service) names the pane that started it, which may not be the caller's.
 */

import { isValidSessionId, validateSessionId } from './applescript.js';

/**
 * Normalizes an optional session id argument coming from a tool call.
 * Empty / missing values mean "use the current session".
 */
export function normalizeSessionId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  // Accept $ITERM_SESSION_ID as is: "w0t1p0:9B3C..." names pane "9B3C...".
  const str = String(value).trim().replace(/^w\d+t\d+p\d+:/, '');
  if (str === '') return undefined;
  return validateSessionId(str);
}

/** The pane id in an ITERM_SESSION_ID value ("w0t1p0:9B3C..." → "9B3C..."). */
export function paneFromItermSessionId(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const id = value.includes(':') ? value.slice(value.indexOf(':') + 1) : value;
  return isValidSessionId(id) ? id : undefined;
}

/** The pane this server runs in, or undefined outside iTerm. */
export function ownPaneId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return paneFromItermSessionId(env.ITERM_SESSION_ID);
}
