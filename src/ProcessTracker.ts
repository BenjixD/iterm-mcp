import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { recordSpawn } from './Spawns.js';

const execFilePromise = promisify(execFile);

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'nu']);

type ExecFile = (file: string, args: string[]) => Promise<{ stdout: string }>;

/**
 * Reads what runs in a terminal's foreground and how busy it is.
 *
 * `CommandExecutor` uses it to tell whether a command is still working or the
 * pane has gone quiet; `AgentPanes` uses it to tell whether an agent has quit.
 */
class ProcessTracker {
  private readonly run: ExecFile;

  constructor(execFileOverride?: ExecFile) {
    this.run = execFileOverride ?? ((file, args) => {
      recordSpawn('ps');
      return execFilePromise(file, args);
    });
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

  /**
   * Is a shell the only thing in the tty's foreground, i.e. nothing runs in
   * it? False when another program runs there, and when the tty can't be read.
   */
  async isShellInForeground(ttyPath: string): Promise<boolean> {
    try {
      const { stdout } = await this.run('ps', ['-t', basename(ttyPath), '-o', 'pid=,pgid=,tpgid=,comm=']);
      const commands: string[] = [];
      for (const line of stdout.split('\n')) {
        const m = line.match(/^\s*\d+\s+(\d+)\s+(\d+)\s+(.+?)\s*$/);
        if (m && m[1] === m[2]) commands.push(basename(m[3].replace(/^-/, '')));
      }
      return commands.length > 0 && commands.every(c => SHELLS.has(c));
    } catch {
      return false;
    }
  }

  /**
   * isShellInForeground for several ttys with one `ps` call. ps fails as a
   * whole when one tty no longer exists (its pane closed); then each is
   * asked on its own, so one dead pane does not hide the others.
   */
  async shellsInForeground(ttyPaths: string[]): Promise<Map<string, boolean>> {
    const result = new Map<string, boolean>();
    const names = new Map(ttyPaths.map(p => [basename(p), p]));
    if (names.size === 0) return result;
    if (names.size === 1) {
      const [path] = ttyPaths;
      result.set(path, await this.isShellInForeground(path));
      return result;
    }
    try {
      const { stdout } = await this.run('ps', ['-t', [...names.keys()].join(','), '-o', 'pid=,pgid=,tpgid=,tty=,comm=']);
      const commands = new Map<string, string[]>();
      for (const line of stdout.split('\n')) {
        const m = line.match(/^\s*\d+\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
        if (m && m[1] === m[2]) commands.set(m[3], [...(commands.get(m[3]) ?? []), basename(m[4].replace(/^-/, ''))]);
      }
      for (const [name, path] of names) {
        const list = commands.get(name) ?? [];
        result.set(path, list.length > 0 && list.every(c => SHELLS.has(c)));
      }
    } catch {
      await Promise.all([...names.values()].map(async path => result.set(path, await this.isShellInForeground(path))));
    }
    return result;
  }
}

export default ProcessTracker;
