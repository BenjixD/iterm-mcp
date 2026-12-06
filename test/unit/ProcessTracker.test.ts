import { jest, describe, expect, test } from '@jest/globals';
import ProcessTracker from '../../src/ProcessTracker.js';

const tracker = (stdout: string | Error) => {
  const run = jest.fn(async (_file: string, _args: string[]) => {
    if (stdout instanceof Error) throw stdout;
    return { stdout };
  });
  return { run, tracker: new ProcessTracker(run) };
};

describe('ProcessTracker', () => {
  test('makes one ps call for the tty name, without a shell', async () => {
    const { run, tracker: t } = tracker('');
    await t.getForegroundCpuPercent('/dev/ttys003');
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith('ps', ['-t', 'ttys003', '-o', 'pid=,pgid=,tpgid=,%cpu=']);
  });

  test('sums only the processes in the foreground group (pgid equals tpgid)', async () => {
    const { tracker: t } = tracker([
      '  100   100   300   0.0',
      '  101   100   300  50.0',
      '  300   300   300   4.5',
      '  301   300   300  12.0',
      '  302   302   300  80.0',
    ].join('\n') + '\n');
    expect(await t.getForegroundCpuPercent('/dev/ttys003')).toBeCloseTo(16.5);
  });

  test('returns null when no process is in the foreground group', async () => {
    const { tracker: t } = tracker('  100   100   300   0.0\n');
    expect(await t.getForegroundCpuPercent('/dev/ttys003')).toBeNull();
  });

  test('returns null for empty output', async () => {
    const { tracker: t } = tracker('');
    expect(await t.getForegroundCpuPercent('/dev/ttys003')).toBeNull();
  });

  test('returns null when ps fails', async () => {
    const { tracker: t } = tracker(new Error('ps: /dev/ttys999: no such tty'));
    expect(await t.getForegroundCpuPercent('/dev/ttys999')).toBeNull();
  });

  describe('isShellInForeground', () => {
    test('a shell alone in the foreground group (login shells have a leading dash)', async () => {
      const { run, tracker: t } = tracker('  100   100   100 -zsh\n');
      expect(await t.isShellInForeground('/dev/ttys003')).toBe(true);
      expect(run).toHaveBeenCalledWith('ps', ['-t', 'ttys003', '-o', 'pid=,pgid=,tpgid=,comm=']);
      expect(await tracker('  100   100   100 /bin/bash\n').tracker.isShellInForeground('/dev/ttys003')).toBe(true);
    });

    test('an agent in the foreground, even under a shell', async () => {
      const { tracker: t } = tracker([
        '  100   100   300 -zsh',
        '  300   300   300 /Users/me/.local/bin/claude',
      ].join('\n') + '\n');
      expect(await t.isShellInForeground('/dev/ttys003')).toBe(false);
    });

    test('a path with spaces is read whole', async () => {
      const { tracker: t } = tracker('  300   300   300 /Applications/My App/node\n');
      expect(await t.isShellInForeground('/dev/ttys003')).toBe(false);
    });

    test('false when nothing is in the foreground or ps fails', async () => {
      expect(await tracker('').tracker.isShellInForeground('/dev/ttys003')).toBe(false);
      expect(await tracker(new Error('no such tty')).tracker.isShellInForeground('/dev/ttys999')).toBe(false);
    });
  });
});
