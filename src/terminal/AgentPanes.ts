/** Looks at what runs in agent panes: their ttys, and which agents have quit. Not responsible for reading screens. */

import { RunAppleScript, defaultRunner } from './applescript.js';
import { readPaneTtys } from './paneReads.js';
import ProcessTracker from './ProcessTracker.js';

/**
 * Pane ttys (cached: they never change) and, from them, whether an agent has
 * quit. The screen can't show that (the agent's last frame stays in the
 * scrollback), so this looks at the tty: when only a shell runs in its
 * foreground, nothing typed into the pane reaches an agent.
 */
export default class AgentPanes {
  private run: RunAppleScript;
  private tracker: ProcessTracker;
  private ttys = new Map<string, string>();

  constructor(runner?: RunAppleScript, tracker?: ProcessTracker) {
    this.run = runner ?? defaultRunner;
    this.tracker = tracker ?? new ProcessTracker();
  }

  /** True when a shell, not an agent, is what runs in the pane. False when that can't be told. */
  async exited(sessionId: string): Promise<boolean> {
    return (await this.exitedMany([sessionId])).has(sessionId);
  }

  /**
   * Which of these panes have exited. The ttys not known yet are read with
   * one AppleScript, and the process lists with one `ps`. A pane whose tty
   * or process list can't be read counts as not exited.
   */
  async exitedMany(sessionIds: string[]): Promise<Set<string>> {
    const ids = [...new Set(sessionIds)];
    await this.loadTtys(ids).catch(() => undefined);
    const known = ids.filter(id => this.ttys.has(id));
    if (known.length === 0) return new Set();
    const shells = await this.tracker.shellsInForeground(known.map(id => this.ttys.get(id)!)).catch(() => new Map<string, boolean>());
    return new Set(known.filter(id => shells.get(this.ttys.get(id)!)));
  }

  /** A pane's tty path (like /dev/ttys003), or undefined if the pane can't be found. Rejects if iTerm can't be asked. */
  async ttyOf(sessionId: string): Promise<string | undefined> {
    await this.loadTtys([sessionId]);
    return this.ttys.get(sessionId);
  }

  /** Reads the ttys not cached yet with one AppleScript. Panes that can't be found stay unknown. */
  private async loadTtys(sessionIds: string[]): Promise<void> {
    const unknown = sessionIds.filter(id => !this.ttys.has(id));
    if (unknown.length === 0) return;
    for (const [id, read] of await readPaneTtys(this.run, unknown)) {
      const tty = 'contents' in read ? read.contents.trim() : '';
      if (tty) this.ttys.set(id, tty);
    }
  }
}

/** What send_to_sessions and write_to_terminal answer for a pane whose agent has quit. */
export function exitedError(label?: string): string {
  return `${label ? `The agent "${label}"` : 'The agent in this pane'} has exited: the pane shows a shell, so the text would be typed into the shell. Use relaunch_agent to start it again, then task_send the work.`;
}
