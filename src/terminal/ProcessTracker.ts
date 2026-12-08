/**
 * Everything this server asks of `ps`: what runs on a tty and how busy it is,
 * and this process's ancestors. Not responsible for deciding what an
 * agent is (that is the agents layer).
 */

import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { recordSpawn } from '../shared/spawns.js';

const execFilePromise = promisify(execFile);

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'nu']);

/** True when every command is a shell (and there is at least one). */
const onlyShells = (commands: string[]) => commands.length > 0 && commands.every(c => SHELLS.has(c));

/** A `ps` comm value as a program name: a login shell shows as "-zsh", a path as its last part. */
const programName = (comm: string) => basename(comm.replace(/^-/, ''));

export interface ProcessEntry {
  pid: number;
  ppid: number;
  /** Path of the executable. May contain spaces ("Application Support"). */
  comm: string;
  /** Full command line. */
  args: string;
}

/** This process's parent, grandparent and so on, nearest first. */
export function processAncestors(): ProcessEntry[] {
  // Two listings, as comm and args may both contain spaces and must each be
  // the last column to be read whole.
  const ps = (field: string) => execFileSync('/bin/ps', ['-A', '-o', `pid=,ppid=,${field}=`], { encoding: 'utf8', timeout: 5_000 });
  const rows = (output: string) => output.split('\n')
    .map(line => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter((row): row is RegExpMatchArray => row !== null);
  const argsByPid = new Map(rows(ps('args')).map(([, pid, , args]) => [Number(pid), args]));
  const byPid = new Map<number, ProcessEntry>();
  for (const [, pidText, ppid, comm] of rows(ps('comm'))) {
    const pid = Number(pidText);
    byPid.set(pid, { pid, ppid: Number(ppid), comm, args: argsByPid.get(pid) ?? comm });
  }
  const chain: ProcessEntry[] = [];
  const seen = new Set<number>();
  let pid = process.ppid;
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid);
    const entry = byPid.get(pid);
    if (!entry) break;
    chain.push(entry);
    pid = entry.ppid;
  }
  return chain;
}

type ExecFile = (file: string, args: string[]) => Promise<{ stdout: string }>;

/** Asks `ps` what runs on a tty. TerminalWriter tells from it whether a command is still busy; AgentPanes whether an agent has quit. */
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
   * The `comm` (executable) or `args` (full command line) of every process
   * on a tty, background ones too, one entry per process. Rejects if `ps`
   * fails (for example when the tty no longer exists).
   */
  async commandsOnTty(ttyPath: string, field: 'comm' | 'args'): Promise<string[]> {
    const { stdout } = await this.run('ps', ['-t', basename(ttyPath), '-o', `${field}=`]);
    return stdout.split('\n').map(line => line.trim()).filter(Boolean);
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
        const match = line.match(/^\s*\d+\s+(\d+)\s+(\d+)\s+(.+?)\s*$/);
        if (match && match[1] === match[2]) commands.push(programName(match[3]));
      }
      return onlyShells(commands);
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
    const names = new Map(ttyPaths.map(path => [basename(path), path]));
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
        const match = line.match(/^\s*\d+\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
        if (!match || match[1] !== match[2]) continue;
        const [, , , tty, comm] = match;
        commands.set(tty, [...(commands.get(tty) ?? []), programName(comm)]);
      }
      for (const [name, path] of names) {
        result.set(path, onlyShells(commands.get(name) ?? []));
      }
    } catch {
      await Promise.all([...names.values()].map(async path => result.set(path, await this.isShellInForeground(path))));
    }
    return result;
  }
}

export default ProcessTracker;
