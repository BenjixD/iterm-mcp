import { jest, describe, expect, test } from '@jest/globals';
import { conciseError, findSessionLines, isItermNotRunning, isTransientItermError, ITERM_NOT_RUNNING, retryTransient, textExpression, withSession } from '../../../src/terminal/applescript.js';
import { focusPaneScript } from '../../../src/terminal/sessionScripts.js';

describe('withSession and retryTransient', () => {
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
    expect(script).toContain('if (item si of sessionIds) is "ABC-1" then');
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
    expect(script).toContain('set sessionIds to (get id of sessions of tab ti of w)');
    expect(script).not.toContain('id of session si of tab ti of w');
    // The pane is still addressed by position, once found.
    expect(script).toContain('set targetSession to session si of tab ti of w');
  });
});

describe('textExpression', () => {
  test('plain text is one quoted literal, with quotes and backslashes escaped', () => {
    expect(textExpression('echo hi')).toBe('"echo hi"');
    expect(textExpression('say "hi" \\ it\'s & more')).toBe('"say \\"hi\\" \\\\ it\'s & more"');
    expect(textExpression('echo 🚀 café 中文')).toBe('"echo 🚀 café 中文"');
  });

  test('lines are joined with return, in parentheses', () => {
    expect(textExpression('a\nb')).toBe('("a" & return & "b")');
    expect(textExpression('a\r\nb')).toBe('("a" & return & "b")');
    expect(textExpression('"x"\n\'y\'')).toBe('("\\"x\\"" & return & "\'y\'")');
  });

  test('control characters never become \\u escapes or raw characters', () => {
    expect(textExpression('a\tb')).toBe('"a\\tb"');
    expect(textExpression('a\rb')).toBe('("a" & (ASCII character 13) & "b")');
    expect(textExpression('a\x1bb')).toBe('("a" & (ASCII character 27) & "b")');
    expect(textExpression('a\x7fb')).toBe('("a" & (ASCII character 127) & "b")');
    expect(textExpression('a\x00b')).toBe('"ab"');
    expect(textExpression('a\tb\rc\x1bd\ne\x00f')).toBe('("a\\tb" & (ASCII character 13) & "c" & (ASCII character 27) & "d" & return & "ef")');
    expect(textExpression('a\tb\rc\x1bd')).not.toMatch(/\\u|[\x00-\x1F\x7F]/);
  });
});

describe('focusPaneScript', () => {
  test('activates iTerm, then selects the window, the tab and the pane that hold the session, after a not-found check', () => {
    const script = focusPaneScript('ABC-123');
    const order = ['if (item si of sessionIds) is "ABC-123" then', 'error "iTerm session not found: ABC-123"', 'activate', 'select targetWindow', 'select targetTab', 'select targetSession'];
    const at = order.map(part => script.indexOf(part));
    expect(at.every(i => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(script).toContain('set targetTab to tab ti of w');
    expect(script).not.toContain('contents of');
  });

  test('rejects an id that is not a plain session id', () => {
    expect(() => focusPaneScript('x" & do shell script "rm')).toThrow('Invalid session id');
  });

  test('the lookup only keeps a tab when asked to', () => {
    expect(findSessionLines('ABC').join('\n')).not.toContain('targetTab');
    expect(findSessionLines('ABC', 'targetSession', 'targetWindow', 'targetTab').join('\n')).toContain('set targetTab to tab ti of w');
  });
});

describe('iTerm not running', () => {
  // What osascript says today when iTerm is closed: the long scripts fail to compile, the short ones fail to find the app.
  const compileFailure = new Error('Command failed: /usr/bin/osascript -e tell application "iTerm2"\n  set sep to (ASCII character 9)\n  set currentId to id of current session of current window\nend tell\n122:129: syntax error: Expected end of line but found identifier. (-2741)\n');
  const notFound = new Error('Command failed: /usr/bin/osascript -e tell application "iTerm2" to get id of windows\n0:2: execution error: Can\u2019t get application "iTerm2". (-1728)\n');

  test('both failures are named as iTerm not running, and are not retried', async () => {
    for (const error of [compileFailure, notFound]) {
      expect(isItermNotRunning(error)).toBe(true);
      expect(conciseError(error)).toBe(ITERM_NOT_RUNNING);
      expect(isTransientItermError(error)).toBe(false);
      const failing = jest.fn<() => Promise<string>>().mockRejectedValue(error);
      await expect(retryTransient(failing, 3, 1)).rejects.toBe(error);
      expect(failing).toHaveBeenCalledTimes(1);
    }
  });

  test('other failures keep their message, and a window that moved is still retried', () => {
    const other = new Error('Command failed: /usr/bin/osascript -e tell application "Finder"\n1:2: syntax error: Expected end of line. (-2741)\n');
    expect(isItermNotRunning(other)).toBe(false);
    expect(isItermNotRunning(new Error('execution error: Can\u2019t get window 3. (-1728)'))).toBe(false);
    expect(isTransientItermError(new Error('execution error: Can\u2019t get window 3. (-1728)'))).toBe(true);
    expect(conciseError(new Error('execution error: iTerm session not found: X (-2700)'))).toBe('iTerm session not found: X');
  });
});
