import { jest, describe, expect, test, beforeEach } from '@jest/globals';
import SessionManager, { type CreateSessionOptions } from '../../../src/terminal/SessionManager.js';
import type { RunAppleScript } from '../../../src/terminal/ItermScript.js';
import { withSession, normalizeSessionId, ownSessionId, retryTransient, isTransientItermError } from '../../../src/terminal/ItermScript.js';

describe('SessionManager.createSession', () => {
  let runner: jest.Mock<RunAppleScript>;
  let manager: SessionManager;

  beforeEach(() => {
    delete process.env.ITERM_SESSION_ID;
    runner = jest.fn<RunAppleScript>();
    manager = new SessionManager(runner);
  });

  const fakeOutput = (count: number) =>
    ['12345', ...Array.from({ length: count }, (_, i) => `uuid-${i}`)].join('\n') + '\n';

  test('a single-pane window', async () => {
    runner.mockResolvedValue(fakeOutput(1));
    const result = await manager.createSession({ location: 'window' });
    const script = runner.mock.calls[0][0];

    expect(script).toContain('create window with default profile');
    expect(script).not.toContain('split');
    expect(result).toEqual({
      windowId: '12345',
      location: 'window',
      rows: 1,
      columns: 1,
      sessions: [{ row: 0, column: 0, sessionId: 'uuid-0' }],
    });
  });

  test('builds a 3x4 grid with 11 splits and row-major session ids', async () => {
    runner.mockResolvedValue(fakeOutput(12));
    const result = await manager.createSession({ location: 'window', rows: 3, columns: 4 });
    const script = runner.mock.calls[0][0];

    expect(script.match(/split vertically/g)).toHaveLength(3);
    expect(script.match(/split horizontally/g)).toHaveLength(4 * 2);
    expect(result.sessions).toHaveLength(12);
    expect(result.sessions[5]).toEqual({ row: 1, column: 1, sessionId: 'uuid-5' });
    expect(result.sessions[11]).toEqual({ row: 2, column: 3, sessionId: 'uuid-11' });
  });

  test('splits 4 columns by bisection for even widths', () => {
    const script = manager.buildCreateScript('window', 1, 4);
    const splits = script.split('\n').filter(l => l.includes('split vertically')).map(l => l.trim());
    expect(splits).toEqual([
      'tell s_0_0 to set s_0_2 to (split vertically with default profile)',
      'tell s_0_0 to set s_0_1 to (split vertically with default profile)',
      'tell s_0_2 to set s_0_3 to (split vertically with default profile)',
    ]);
  });

  test('every grid variable is defined before it is used', () => {
    for (let rows = 1; rows <= 3; rows++) {
      for (let cols = 1; cols <= 4; cols++) {
        const script = manager.buildCreateScript('window', rows, cols);
        const defined = new Set();
        for (const line of script.split('\n')) {
          const used = [...line.matchAll(/tell (s_\d_\d)/g)].map(m => m[1]);
          used.forEach(v => expect(defined.has(v)).toBe(true));
          const set = line.match(/set (s_\d_\d) to/);
          if (set) defined.add(set[1]);
        }
        expect(defined.size).toBe(rows * cols);
      }
    }
  });

  test('defaults to splitting the session this server runs in, kept top-left', async () => {
    process.env.ITERM_SESSION_ID = 'w0t1p0:OWN-UUID';
    runner.mockResolvedValue(fakeOutput(4));
    const result = await manager.createSession({ rows: 2, columns: 2 });
    const script = runner.mock.calls[0][0];

    expect(result.location).toBe('current');
    expect(script).not.toContain('create window');
    expect(script).not.toContain('create tab');
    expect(script).not.toContain('activate');
    expect(script).toContain('if (item si of paneIds) is "OWN-UUID" then');
    expect(script).toContain('set winIds to (get id of windows)');
    expect(script).not.toContain('contents of');
    expect(script).toContain('set s_0_0 to session si of tab ti of w');
    // Falls back to the focused session if the env id is stale.
    expect(script).toContain('set s_0_0 to current session of targetWindow');
    expect(script.match(/split (vertically|horizontally)/g)).toHaveLength(3);
    expect(result.sessions[0]).toEqual({ row: 0, column: 0, sessionId: 'uuid-0', isOriginal: true });
    expect(result.splitTarget).toBe('own');
    expect(result.sessions[1].isOriginal).toBeUndefined();
  });

  test('splits the focused session when not running inside iTerm', () => {
    const script = manager.buildCreateScript('current', 1, 2);
    expect(script).not.toContain('repeat with w in windows');
    expect(script).toContain('set s_0_0 to current session of targetWindow');
  });

  test('an explicit sessionId must exist (no fallback)', async () => {
    runner.mockResolvedValue(fakeOutput(2));
    await manager.createSession({ columns: 2, sessionId: 'OTHER-1' });
    const script = runner.mock.calls[0][0];
    expect(script).toContain('if (item si of paneIds) is "OTHER-1" then');
    expect(script).toContain('if s_0_0 is missing value then error "iTerm session not found: OTHER-1" & (my lookupDetail(lookupErrors))');
    expect(script).not.toContain('current session of targetWindow');
  });

  test('creates a tab in the current window when location is tab', async () => {
    runner.mockResolvedValue(fakeOutput(2));
    await manager.createSession({ location: 'tab', columns: 2 });
    expect(runner.mock.calls[0][0]).toContain('create tab with default profile');
  });

  test('uses and escapes a named profile', () => {
    const script = manager.buildCreateScript('window', 1, 2, 'My "Dev" \\ Profile');
    expect(script).toContain('create window with profile "My \\"Dev\\" \\\\ Profile"');
    expect(script).toContain('split vertically with profile "My \\"Dev\\" \\\\ Profile"');
  });

  test.each([
    [{ rows: 4 }, 'rows must be an integer between 1 and 3'],
    [{ rows: 0 }, 'rows must be an integer between 1 and 3'],
    [{ columns: 5 }, 'columns must be an integer between 1 and 4'],
    [{ columns: 1.5 }, 'columns must be an integer between 1 and 4'],
    [{ location: 'pane' }, 'location must be "current", "window" or "tab"'],
    [{ location: 'tab', sessionId: 'ABC' }, 'sessionId can only be used with location "current"'],
    [{ sessionId: 'a"b' }, 'Invalid session id'],
  ])('rejects invalid options %p', async (options: Record<string, unknown>, message: string) => {
    // Some of the options are invalid on purpose.
    await expect(manager.createSession(options as CreateSessionOptions)).rejects.toThrow(message);
    expect(runner).not.toHaveBeenCalled();
  });

  test('throws if iTerm returns the wrong number of sessions', async () => {
    runner.mockResolvedValue(fakeOutput(3));
    await expect(manager.createSession({ rows: 2, columns: 2 })).rejects.toThrow('Unexpected response');
  });
});

describe('SessionManager.listSessions / closeSession', () => {
  test('parses tab-separated session listing', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue(
      'ROW\t111\t1\tabc-1\tzsh\t/dev/ttys001\ttrue\nROW\t111\t1\tabc-2\tvim\t/dev/ttys002\tfalse\n'
    );
    const sessions = await new SessionManager(runner).listSessions();
    expect(sessions).toEqual([
      { windowId: '111', tabIndex: 1, sessionId: 'abc-1', name: 'zsh', tty: '/dev/ttys001', isCurrent: true },
      { windowId: '111', tabIndex: 1, sessionId: 'abc-2', name: 'vim', tty: '/dev/ttys002', isCurrent: false },
    ]);
  });

  test('reads id, name and tty of a tab as lists, with the per-pane read only as a fallback', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    await new SessionManager(runner).listSessions();
    const script = runner.mock.calls[0][0];
    expect(script).toContain('set paneIds to (get id of sessions of tab ti of w)');
    expect(script).toContain('set paneNames to (get name of sessions of tab ti of w)');
    expect(script).toContain('set paneTtys to (get tty of sessions of tab ti of w)');
    const bulk = script.indexOf('if bulk then');
    const fallback = script.indexOf('(name of s)');
    expect(bulk).toBeGreaterThan(-1);
    expect(fallback).toBeGreaterThan(script.indexOf('else', bulk));
    // Row and error formats are unchanged.
    expect(script.match(/"ROW" & sep/g)).toHaveLength(2);
    expect(script.match(/"ERR" & sep/g)).toHaveLength(3);
  });

  test('no generated script uses "contents of" inside the iTerm tell block', async () => {
    const scripts = [];
    const runner = jest.fn(async (script: string) => { scripts.push(script); return ''; });
    const manager = new SessionManager(runner);
    await manager.listSessions();
    await manager.closeSession('ABC');
    scripts.push(manager.buildCreateScript('current', 2, 2, undefined, { sessionId: 'ABC' }));
    for (const script of scripts) expect(script).not.toContain('contents of');
  });

  test('list errors are reported, not turned into an empty list', async () => {
    const failing = jest.fn<RunAppleScript>().mockResolvedValue('ERR\twindow 42221: Can’t get tab 1. (-1728)\n');
    await expect(new SessionManager(failing).listSessions())
      .rejects.toThrow('Could not list iTerm sessions: window 42221: Can’t get tab 1. (-1728)');

    const partial = jest.fn<RunAppleScript>().mockResolvedValue('ROW\t1\t1\tA\tzsh\t/dev/ttys001\tfalse\nERR\twindow 2: boom (-1)\n');
    const manager = new SessionManager(partial);
    expect(await manager.listSessions()).toHaveLength(1);
    expect(manager.lastListErrors).toEqual(['window 2: boom (-1)']);

    expect(await new SessionManager(jest.fn<RunAppleScript>().mockResolvedValue('')).listSessions()).toEqual([]);
  });

  test('reports when it had to split the focused pane instead of its own', async () => {
    process.env.ITERM_SESSION_ID = 'w0t0p0:OWN-UUID';
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('42221|fallback:window 42221: oops (-1728); \nuuid-0\nuuid-1\n');
    const result = await new SessionManager(runner).createSession({ columns: 2 });
    expect(result.splitTarget).toBe('focused');
    expect(result.fallbackReason).toContain('own pane (OWN-UUID) was not found');
    expect(result.fallbackReason).toContain('oops (-1728)');
    delete process.env.ITERM_SESSION_ID;
  });

  test('closes a session by id and rejects unsafe ids', async () => {
    const runner = jest.fn<RunAppleScript>().mockResolvedValue('');
    const manager = new SessionManager(runner);
    await manager.closeSession('ABC-123');
    expect(runner.mock.calls[0][0]).toContain('if (item si of paneIds) is "ABC-123" then');
    expect(runner.mock.calls[0][0]).toContain('close targetSession');
    await expect(manager.closeSession('x" & do shell script "rm')).rejects.toThrow('Invalid session id');
  });
});

describe('ItermScript', () => {
  test('ownSessionId reads the UUID from ITERM_SESSION_ID', () => {
    expect(ownSessionId({ ITERM_SESSION_ID: 'w0t1p0:9B3C-AA' })).toBe('9B3C-AA');
    expect(ownSessionId({})).toBeUndefined();
    expect(ownSessionId({ ITERM_SESSION_ID: 'w0t0p0:bad"id' })).toBeUndefined();
  });

  test('withSession without id targets the current session', () => {
    expect(withSession(undefined, 'return contents')).toContain('tell current session of current window');
  });

  test('withSession with id addresses windows by id, never by position', () => {
    const script = withSession('ABC-1', 'return contents');
    expect(script).toContain('set winIds to (get id of windows)');
    expect(script).toContain('set wid to item wi of winIds');
    expect(script).toContain('set w to window id wid');
    expect(script).not.toMatch(/repeat with \w+ in windows/);
    // Inside a tell to iTerm, "contents" is iTerm's pane-text property.
    expect(script).not.toContain('contents of');
    // Lookup errors are kept and attached to the not-found error.
    expect(script).toContain('on error errMsg number errNum');
    expect(script).toContain('on lookupDetail(errs)');
    expect(script).toContain('& (my lookupDetail(lookupErrors))');
    expect(script).toContain('if (item si of paneIds) is "ABC-1" then');
    expect(script).toContain('error "iTerm session not found: ABC-1"');
    // The body runs against the resolved session, outside the walk.
    expect(script.indexOf('tell targetSession')).toBeGreaterThan(script.lastIndexOf('end repeat'));
  });

  test('retryTransient retries index errors but not others', async () => {
    const flaky = jest.fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('execution error: iTerm got an error: Invalid index. (-1719)'))
      .mockResolvedValue('ok');
    expect(await retryTransient(flaky, 3, 1)).toBe('ok');
    expect(flaky).toHaveBeenCalledTimes(2);

    const broken = jest.fn<() => Promise<string>>().mockRejectedValue(new Error('syntax error'));
    await expect(retryTransient(broken, 3, 1)).rejects.toThrow('syntax error');
    expect(broken).toHaveBeenCalledTimes(1);
  });

  test('a pane that is not found is not retried, unless lookup errors name an index problem', async () => {
    expect(isTransientItermError(new Error('iTerm session not found: X'))).toBe(false);
    expect(isTransientItermError(new Error('iTerm session not found: X [lookup errors: window 3: Invalid index (-1719); ]'))).toBe(true);
    const gone = jest.fn<() => Promise<string>>().mockRejectedValue(new Error('execution error: iTerm session not found: X (-2700)'));
    await expect(retryTransient(gone, 3, 1)).rejects.toThrow('not found');
    expect(gone).toHaveBeenCalledTimes(1);
  });

  test('the lookup reads the pane ids of a tab as one list', () => {
    const script = withSession('ABC-1', 'return 1');
    expect(script).toContain('set paneIds to (get id of sessions of tab ti of w)');
    expect(script).not.toContain('id of session si of tab ti of w');
    // The pane is still addressed by position, once found.
    expect(script).toContain('set targetSession to session si of tab ti of w');
  });

  test('normalizeSessionId treats blank as undefined and validates', () => {
    expect(normalizeSessionId(undefined)).toBeUndefined();
    expect(normalizeSessionId('  ')).toBeUndefined();
    // $ITERM_SESSION_ID form: the pane id is the part after the colon.
    expect(normalizeSessionId('w0t0p0:ABC')).toBe('ABC');
    expect(normalizeSessionId('ABC')).toBe('ABC');
    expect(() => normalizeSessionId("a'b")).toThrow('Invalid session id');
  });
});

describe('SessionManager batch operations', () => {
  test('closeSessions closes concurrently, de-duplicates, and reports failures', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const runner = jest.fn(async (script: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, 20));
      inFlight--;
      if (script.includes('"GONE"')) throw new Error('iTerm session not found: GONE');
      if (script.includes('"BAD"')) throw new Error('Command failed: /usr/bin/osascript -e tell application "iTerm2"\n...\n1096:1193: execution error: iTerm2 got an error: Can’t close it. (-10000)');
      return '';
    });
    const results = await new SessionManager(runner).closeSessions(['A', 'B', 'A', 'GONE', 'BAD']);
    expect(maxInFlight).toBe(4);
    expect(results).toEqual([
      { sessionId: 'A', ok: true },
      { sessionId: 'B', ok: true },
      { sessionId: 'GONE', ok: true, alreadyClosed: true },
      { sessionId: 'BAD', ok: false, error: 'iTerm2 got an error: Can’t close it.' },
    ]);
  });

  test('createSessions runs layouts in order and reports each', async () => {
    delete process.env.ITERM_SESSION_ID;
    const order: string[] = [];
    const runner = jest.fn(async (script: string) => {
      order.push(script.includes('create window') ? 'window' : 'current');
      return script.includes('create window') ? '9\nw1\nw2\n' : '8\nc1\nc2\n';
    });
    const results = await new SessionManager(runner).createSessions([
      { columns: 2 },
      { location: 'window', columns: 2 },
      { rows: 9 },
    ]);
    expect(order).toEqual(['current', 'window']);
    expect(results[0].ok && results[0].result.sessions[0].isOriginal).toBe(true);
    expect(results[1].ok && results[1].result.windowId).toBe('9');
    expect(results[2]).toEqual({ ok: false, error: 'rows must be an integer between 1 and 3 (got 9)' });
  });
});
