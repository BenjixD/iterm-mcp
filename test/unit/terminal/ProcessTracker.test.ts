import { jest, describe, expect, test } from '@jest/globals';
import ProcessTracker, { processAncestors } from '../../../src/terminal/ProcessTracker.js';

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

  describe('shellsInForeground', () => {
    const ps = [
      '  100   100   100 ttys001 -zsh',
      '  200   200   300 ttys002 -zsh',
      '  300   300   300 ttys002 /Users/me/.local/bin/claude',
    ].join('\n') + '\n';

    test('asks about every tty with one ps call and reads each tty on its own', async () => {
      const { run, tracker: t } = tracker(ps);
      const result = await t.shellsInForeground(['/dev/ttys001', '/dev/ttys002', '/dev/ttys003']);
      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith('ps', ['-t', 'ttys001,ttys002,ttys003', '-o', 'pid=,pgid=,tpgid=,tty=,comm=']);
      expect(Object.fromEntries(result)).toEqual({ '/dev/ttys001': true, '/dev/ttys002': false, '/dev/ttys003': false });
    });

    test('one tty is asked the usual way', async () => {
      const { run, tracker: t } = tracker('  100   100   100 -zsh\n');
      expect([...(await t.shellsInForeground(['/dev/ttys001']))]).toEqual([['/dev/ttys001', true]]);
      expect(run).toHaveBeenCalledWith('ps', ['-t', 'ttys001', '-o', 'pid=,pgid=,tpgid=,comm=']);
    });

    test('when ps fails for the lot (a dead tty), each tty is asked on its own', async () => {
      const run = jest.fn(async (_file: string, args: string[]) => {
        if (args[1].includes(',') || args[1] === 'ttys999') throw new Error('no such tty');
        return { stdout: '  100   100   100 -zsh\n' };
      });
      const result = await new ProcessTracker(run).shellsInForeground(['/dev/ttys001', '/dev/ttys999']);
      expect(Object.fromEntries(result)).toEqual({ '/dev/ttys001': true, '/dev/ttys999': false });
      expect(run).toHaveBeenCalledTimes(3);
    });

    test('nothing to ask, nothing run', async () => {
      const { run, tracker: t } = tracker('');
      expect((await t.shellsInForeground([])).size).toBe(0);
      expect(run).not.toHaveBeenCalled();
    });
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

describe('ProcessTracker.commandsOnTty', () => {
  test('lists one entry per process on the tty, background ones included', async () => {
    const { run, tracker: t } = tracker('-zsh\n  /usr/local/bin/opencode  \n\nsleep\n');
    expect(await t.commandsOnTty('/dev/ttys003', 'comm')).toEqual(['-zsh', '/usr/local/bin/opencode', 'sleep']);
    expect(run).toHaveBeenCalledWith('ps', ['-t', 'ttys003', '-o', 'comm=']);
    await t.commandsOnTty('/dev/ttys003', 'args');
    expect(run).toHaveBeenLastCalledWith('ps', ['-t', 'ttys003', '-o', 'args=']);
  });

  test('rejects when ps fails', async () => {
    await expect(tracker(new Error('ps failed')).tracker.commandsOnTty('/dev/ttys999', 'comm')).rejects.toThrow('ps failed');
  });
});

describe('processAncestors', () => {
  test("finds this process's parents, nearest first", () => {
    const chain = processAncestors();
    expect(chain.length).toBeGreaterThan(0);
    expect(chain[0].pid).toBe(process.ppid);
    expect(chain[0].comm).not.toBe('');
  });
});
