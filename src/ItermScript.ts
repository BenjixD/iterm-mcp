/**
 * Helpers for building AppleScript that targets a specific iTerm2 session.
 *
 * Every session in iTerm2 has a unique `id` (a UUID). When a session id is
 * supplied, the generated script walks all windows/tabs/sessions to find it;
 * otherwise it falls back to the current session of the current window, which
 * preserves the original behaviour of this MCP server.
 */

const SESSION_ID_PATTERN = /^[A-Za-z0-9:\-]+$/;

export function validateSessionId(sessionId: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`Invalid session id: ${sessionId}`);
  }
  return sessionId;
}

/**
 * Normalizes an optional session id argument coming from a tool call.
 * Empty / missing values mean "use the current session".
 */
export function normalizeSessionId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const str = String(value).trim();
  if (str === '') return undefined;
  return validateSessionId(str);
}

/**
 * Wraps an AppleScript body so it runs inside `tell <session>`.
 * The body may `return` a value.
 */
export function withSession(sessionId: string | undefined, body: string): string {
  if (!sessionId) {
    return `tell application "iTerm2"
  tell current session of current window
    ${body}
  end tell
end tell`;
  }

  const id = validateSessionId(sessionId);
  return `tell application "iTerm2"
  repeat with w in windows
    repeat with t in tabs of w
      repeat with s in sessions of t
        if (id of s) is "${id}" then
          tell s
            ${body}
          end tell
          return
        end if
      end repeat
    end repeat
  end repeat
  error "iTerm session not found: ${id}"
end tell`;
}

/**
 * Escapes a value for use inside an AppleScript double-quoted string literal.
 */
export function escapeAppleScriptLiteral(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * The iTerm session this process is running in, if any.
 *
 * iTerm2 sets ITERM_SESSION_ID (e.g. "w0t1p0:9B3C...") in every shell it
 * starts, and child processes inherit it — so when Claude Code runs in an
 * iTerm pane, this MCP server sees that pane's id. The part after the colon
 * is the id AppleScript uses.
 */
export function ownSessionId(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.ITERM_SESSION_ID?.trim();
  if (!raw) return undefined;
  const id = raw.includes(':') ? raw.slice(raw.indexOf(':') + 1) : raw;
  return SESSION_ID_PATTERN.test(id) ? id : undefined;
}
