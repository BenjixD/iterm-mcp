import { jest, describe, expect, test, beforeEach, afterEach } from '@jest/globals';
import CommandExecutor, { writeToTerminalReply } from '../../../src/terminal/CommandExecutor.js';
import TtyOutputReader from '../../../src/terminal/TtyOutputReader.js';

const mockRun = jest.fn<(script: string) => Promise<string>>();
const mockCpu = jest.fn<(ttyPath: string) => Promise<number | null>>();

// The executor polls and sleeps; fake timers let those waits pass at once.
const settle = async <T>(promise: Promise<T>) => {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  while (!done) await jest.advanceTimersByTimeAsync(100);
  return promise;
};

describe('CommandExecutor', () => {
  let commandExecutor: CommandExecutor;

  afterEach(() => { jest.useRealTimers(); });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.spyOn(TtyOutputReader, 'retrieveBuffer').mockResolvedValue('Mocked terminal output');
    mockRun.mockImplementation(async script => (script.includes('get is processing') ? 'false|/dev/ttys000\n' : ''));
    mockCpu.mockReset().mockResolvedValue(null);
    commandExecutor = new CommandExecutor(
      mockRun,
      { getForegroundCpuPercent: mockCpu } as unknown as ConstructorParameters<typeof CommandExecutor>[1],
    );
  });

  test('executeCommand types the command into the pane', async () => {
    const testCommand = 'echo "Hello World"';
    await settle(commandExecutor.executeCommand(testCommand));
    const calledWith = mockRun.mock.calls.find(call => call[0].includes('Hello World'));
    expect(calledWith).toBeTruthy();
  });

  test('executeCommand sends control characters as a parenthesised expression', async () => {
    await settle(commandExecutor.executeCommand('a\tb\x1bc'));
    const script = mockRun.mock.calls.map(c => c[0]).find(c => c.includes('write text ("a'));
    expect(script).toContain('write text ("a\\tb" & (ASCII character 27) & "c") newline NO');
    expect(script).not.toMatch(/\\u00/);
  });

  test('a command with a single quote reaches osascript as it is, with no shell in between', async () => {
    await settle(commandExecutor.executeCommand("echo it's\tdone\x1b[0m"));
    const typed = mockRun.mock.calls.map(c => c[0]).find(c => c.includes('write text ('));
    const writeLine = typed!.split('\n').find(l => l.includes('write text ('));
    expect(writeLine!.trim()).toBe(`write text ("echo it's\\tdone" & (ASCII character 27) & "[0m") newline NO`);
    expect(typed).not.toMatch(/[\x00-\x08\x0B-\x1F\x7F]/);
    expect(typed).toContain('write text (ASCII character 13) newline NO');
  });

  test('an empty command only presses Return', async () => {
    await settle(commandExecutor.executeCommand(''));
    const typed = mockRun.mock.calls.map(c => c[0]).find(c => c.includes('write text'));
    expect(typed).toContain('write text (ASCII character 13) newline NO');
    expect(typed).not.toContain('delay');
  });

  describe('waiting for the command', () => {
    const withPs = (cpu: number | null, processing = 'false') => {
      mockCpu.mockResolvedValue(cpu);
      mockRun.mockImplementation(async script => (script.includes('get is processing') ? `${processing}|/dev/ttys000
` : ''));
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
      mockRun.mockImplementation(async script => {
        if (!script.includes('get is processing')) return '';
        times.push(Date.now());
        return `${++probes < 6 ? 'true' : 'false'}|/dev/ttys000
`;
      });
      await settle(commandExecutor.executeCommand('make', undefined, { timeoutMs: 20_000 }));
      const scripts = mockRun.mock.calls.map(c => c[0]);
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

const NOTE = `[iterm-mcp: stopped waiting after 120s; the command may still be running. Read the terminal output to check.]`;

describe('writeToTerminalReply', () => {
  test('counts the lines the pane gained', () => {
    const reply = writeToTerminalReply('a\nb', 'a\nb\nc\nd\ne');
    expect(reply).toMatch(/^3 new lines/);
    expect(reply).not.toMatch(/may still be running/);
  });

  test('says nothing new was seen when the screen redrew in place', () => {
    expect(writeToTerminalReply('a\nb', 'x\ny')).toMatch(/^No new lines/);
  });

  test('cuts the timeout note off before counting, and says the command may still be running', () => {
    const reply = writeToTerminalReply('a\nb', `a\nb\nc\nd\n\n${NOTE}`);
    expect(reply).toMatch(/^2 new lines/);
    expect(reply).toMatch(/the command may still be running/);
  });

  test('a timed-out command with no new output still gets the warning', () => {
    const reply = writeToTerminalReply('a\nb', `a\nb\n\n${NOTE}`);
    expect(reply).toMatch(/^No new lines/);
    expect(reply).toMatch(/the command may still be running/);
  });

  test('text that merely contains the prefix mid-line is not taken for the note', () => {
    const reply = writeToTerminalReply('a', `a\nsaw [iterm-mcp: x] earlier\nb`);
    expect(reply).toMatch(/^2 new lines/);
    expect(reply).not.toMatch(/may still be running/);
  });
});
