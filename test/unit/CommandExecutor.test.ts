const mockExecPromiseFn = jest.fn<(command: string) => Promise<{ stdout: string; stderr?: string }>>();
const mockCpu = jest.fn<(ttyPath: string) => Promise<number | null>>();

jest.mock('node:util', () => ({
  promisify: jest.fn().mockReturnValue(mockExecPromiseFn)
}));
jest.mock('node:child_process', () => ({
  exec: jest.fn()
}));
jest.mock('../../src/TtyOutputReader.js', () => ({
  __esModule: true,
  default: {
    retrieveBuffer: jest.fn<() => Promise<string>>().mockResolvedValue('Mocked terminal output')
  }
}));

import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';

// Use dynamic import for ESM compatibility and to ensure mocks are in place

// The executor polls and sleeps; fake timers let those waits pass at once.
const settle = async <T>(promise: Promise<T>) => {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  while (!done) await jest.advanceTimersByTimeAsync(100);
  return promise;
};

describe('CommandExecutor', () => {
  let CommandExecutor: typeof import('../../src/CommandExecutor.js').default;
  let commandExecutor: InstanceType<typeof CommandExecutor>;
  let TtyOutputReader: typeof import('../../src/TtyOutputReader.js').default;

  afterEach(() => { jest.useRealTimers(); });

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    // Dynamically import after mocks
    CommandExecutor = (await import('../../src/CommandExecutor.js')).default;
    TtyOutputReader = (await import('../../src/TtyOutputReader.js')).default;
    jest.spyOn(TtyOutputReader, 'retrieveBuffer').mockResolvedValue('Mocked terminal output');
    mockExecPromiseFn.mockImplementation((command: string) => {
      if (command.includes('get is processing')) {
        return Promise.resolve({ stdout: 'false|/dev/ttys000\n', stderr: '' });
      } else {
        return Promise.resolve({ stdout: '', stderr: '' });
      }
    });
    // Inject the mockExecPromiseFn into CommandExecutor
    mockCpu.mockReset().mockResolvedValue(null);
    // Test doubles for exec and the process tracker.
    commandExecutor = new CommandExecutor(
      mockExecPromiseFn as unknown as ConstructorParameters<typeof CommandExecutor>[0],
      { getForegroundCpuPercent: mockCpu } as unknown as ConstructorParameters<typeof CommandExecutor>[1],
    );
  });

  test('executeCommand passes the command to execPromise', async () => {
    const testCommand = 'echo "Hello World"';
    await settle(commandExecutor.executeCommand(testCommand));
    // Find the call that contains osascript and the user's command (escaped)
    const calledWith = mockExecPromiseFn.mock.calls.find(call =>
      call[0].includes('osascript') && call[0].includes('Hello World')
    );
    expect(calledWith).toBeTruthy();
  });

  test('escapeForAppleScript handles various Unicode characters', async () => {
    const testCommand = 'echo 🚀 café 中文 🎯';
    const escapedCommand = commandExecutor.escapeForAppleScript(testCommand);

    expect(escapedCommand).toBe('echo 🚀 café 中文 🎯');
  });

  test('escapeForAppleScript still escapes control characters', async () => {
    const testCommand = 'echo\ttest\nline';  // tab and newline
    const escapedCommand = commandExecutor.escapeForAppleScript(testCommand);

    // This should use multiline handling since it contains newlines
    expect(escapedCommand).toContain('return');
    expect(escapedCommand).not.toContain('\t');
    expect(escapedCommand).not.toContain('\n');
  });

  test('single-line control characters never become \\u escapes', () => {
    expect(commandExecutor.escapeForAppleScript('a\tb')).toBe('a\\tb');
    expect(commandExecutor.escapeForAppleScript('a\rb')).toBe('a" & (ASCII character 13) & "b');
    expect(commandExecutor.escapeForAppleScript('a\x1bb')).toBe('a" & (ASCII character 27) & "b');
    expect(commandExecutor.escapeForAppleScript('a\x7fb')).toBe('a" & (ASCII character 127) & "b');
    expect(commandExecutor.escapeForAppleScript('a\x00b')).toBe('ab');
    expect(commandExecutor.escapeForAppleScript('a\tb\rc\x1bd')).not.toMatch(/\\u/);
  });

  test('multiline control characters are escaped the same way', () => {
    const escaped = commandExecutor.escapeForAppleScript('a\tb\rc\x1bd\ne\x00f');
    expect(escaped).toBe('"a\\tb" & (ASCII character 13) & "c" & (ASCII character 27) & "d" & return & "ef"');
    expect(escaped).not.toMatch(/[\x00-\x1F\x7F]/);
  });

  test('quotes, backslashes and single quotes are still escaped on both paths', () => {
    expect(commandExecutor.escapeForAppleScript(`say "hi" \\ it's`)).toBe(`say \\"hi\\" \\\\ it'\\''s`);
    expect(commandExecutor.escapeForAppleScript(`"x"\n'y'`)).toBe(`"\\"x\\"" & return & "'\\''y'\\''"`);
  });

  test('executeCommand sends control characters as a parenthesised expression', async () => {
    await settle(commandExecutor.executeCommand('a\tb\x1bc'));
    const script = mockExecPromiseFn.mock.calls.map(c => c[0]).find(c => c.includes('write text ("a'));
    expect(script).toContain('write text ("a\\tb" & (ASCII character 27) & "c") newline NO');
    expect(script).not.toMatch(/\\u00/);
  });

  test('a single-line command with a tab, ESC and a single quote builds a valid script and survives the shell', async () => {
    const { execFileSync } = await import('node:child_process');
    await settle(commandExecutor.executeCommand("echo it's\tdone\x1b[0m"));
    const typed = mockExecPromiseFn.mock.calls.map(c => c[0]).find(c => c.includes('write text ('));
    expect(typed).toBeTruthy();
    // The shell sees the single quote closed, escaped and reopened: it'\''s
    expect(typed).toContain("it'\\''s");

    // Let the real shell take the command line apart, as it does for osascript: the argument is the AppleScript.
    const script = execFileSync('/bin/sh', ['-c', typed!.replace('/usr/bin/osascript -e ', 'printf %s ')], { encoding: 'utf8' });
    const writeLine = script.split('\n').find(l => l.includes('write text ('));
    expect(writeLine!.trim()).toBe(`write text ("echo it's\\tdone" & (ASCII character 27) & "[0m") newline NO`);
    expect(script).not.toMatch(/[\x00-\x08\x0B-\x1F\x7F]/);
    expect(script).not.toContain('\t');
    expect(script).not.toMatch(/\\u00/);
    expect(script).toContain('write text (ASCII character 13) newline NO');
  });

  describe('waiting for the command', () => {
    const withPs = (cpu: number | null, processing = 'false') => {
      mockCpu.mockResolvedValue(cpu);
      mockExecPromiseFn.mockImplementation((command: string) => {
        if (command.includes('get is processing')) return Promise.resolve({ stdout: `${processing}|/dev/ttys000\n` });
        return Promise.resolve({ stdout: '' });
      });
    };
    const busyPs = 95;
    const quietPs = 0;

    test('returns the buffer unchanged when the command finishes', async () => {
      withPs(quietPs);
      const started = Date.now();
      const out = await settle(commandExecutor.executeCommand('ls', undefined, { timeoutMs: 10_000 }));
      expect(out).toBe('Mocked terminal output');
      expect(Date.now() - started).toBeLessThan(5000);
    });

    test('a long command costs one osascript per check, each check also reads the tty, and the checks space out', async () => {
      let probes = 0;
      const times: number[] = [];
      mockCpu.mockResolvedValue(0);
      mockExecPromiseFn.mockImplementation((command: string) => {
        if (command.includes('get is processing')) {
          times.push(Date.now());
          return Promise.resolve({ stdout: `${++probes < 6 ? 'true' : 'false'}|/dev/ttys000\n` });
        }
        return Promise.resolve({ stdout: '' });
      });
      await settle(commandExecutor.executeCommand('make', undefined, { timeoutMs: 20_000 }));
      const scripts = mockExecPromiseFn.mock.calls.map(c => c[0]);
      expect(scripts.length).toBe(1 + 6); // typing the command, then 6 checks; no separate tty lookup
      expect(scripts.some(s => s.includes('return (get tty)'))).toBe(false);
      expect(mockCpu).toHaveBeenCalledWith('/dev/ttys000');
      const gaps = times.slice(1).map((t, i) => t - times[i]);
      expect(gaps[3]).toBeGreaterThan(gaps[0] + 50); // 100, 150, 225, 338, 400 ms apart: growing
    });

    test('a command that keeps the CPU busy returns after the timeout with a note', async () => {
      withPs(busyPs);
      const started = Date.now();
      const out = await settle(commandExecutor.executeCommand('make', undefined, { timeoutMs: 600 }));
      expect(Date.now() - started).toBeLessThan(5000);
      expect(out.startsWith('Mocked terminal output\n\n[iterm-mcp: ')).toBe(true);
      expect(out).toContain('may still be running');
    });

    test('iTerm reporting "is processing" forever also hits the timeout', async () => {
      withPs(quietPs, 'true');
      const out = await settle(commandExecutor.executeCommand('sleep 999', undefined, { timeoutMs: 400 }));
      expect(out).toContain('may still be running');
      expect(mockCpu).not.toHaveBeenCalled();
    });

    test('isWaitingForUserInput returns real values', async () => {
      withPs(busyPs);
      expect(await settle(commandExecutor.isWaitingForUserInput('/dev/ttys000', Date.now() + 400))).toBe(false);
      withPs(quietPs);
      expect(await settle(commandExecutor.isWaitingForUserInput('/dev/ttys000', Date.now() + 10_000))).toBe(true);
      withPs(null);
      expect(await settle(commandExecutor.isWaitingForUserInput('/dev/ttys000'))).toBe(true);
      expect(mockCpu).toHaveBeenLastCalledWith('/dev/ttys000');
    });
  });
});
