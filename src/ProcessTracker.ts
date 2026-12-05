import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename } from 'node:path';

const execFilePromise = promisify(execFile);

type ExecFile = (file: string, args: string[]) => Promise<{ stdout: string }>;

/**
 * Reads how busy the processes in a terminal's foreground are.
 *
 * `CommandExecutor` uses it to tell whether a command is still working or the
 * pane has gone quiet.
 */
class ProcessTracker {
  private readonly run: ExecFile;

  constructor(execFileOverride?: ExecFile) {
    this.run = execFileOverride ?? execFilePromise;
  }

  /**
   * Total CPU% of the processes in the foreground process group of a tty
   * (for example `/dev/ttys003`), from one `ps` call. Returns null when the tty
   * has no foreground processes or `ps` fails.
   */
  async getForegroundCpuPercent(ttyPath: string): Promise<number | null> {
    try {
      const { stdout } = await this.run('ps', ['-t', basename(ttyPath), '-o', 'pid=,pgid=,tpgid=,%cpu=']);
      let total = 0;
      let found = false;
      for (const line of stdout.split('\n')) {
        const [, pgid, tpgid, cpu] = line.trim().split(/\s+/);
        if (!cpu || pgid !== tpgid) continue;
        found = true;
        total += parseFloat(cpu) || 0;
      }
      return found ? total : null;
    } catch {
      return null;
    }
  }
}

export default ProcessTracker;
