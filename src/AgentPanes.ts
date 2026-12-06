import { RunAppleScript, defaultRunner, readPaneTtys, retryTransient, withSession } from './ItermScript.js';
import ProcessTracker from './ProcessTracker.js';

/**
 * Tells whether the agent in a registered agent pane has quit. The screen
 * can't show it (the agent's last frame stays in the scrollback), so this
 * looks at the pane's tty: when only a shell runs in its foreground, nothing
 * typed into the pane reaches an agent.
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
    try {
      let tty = this.ttys.get(sessionId);
      if (!tty) {
        tty = (await retryTransient(() => this.run(withSession(sessionId, 'return (get tty)')))).trim();
        if (tty) this.ttys.set(sessionId, tty);
      }
      return tty ? await this.tracker.isShellInForeground(tty) : false;
    } catch {
      return false;
    }
  }

  /**
   * `exited` for several panes at once: the ttys not known yet are read with
   * one AppleScript, and the process lists with one `ps`. Returns the panes
   * that have exited.
   */
  async exitedMany(sessionIds: string[]): Promise<Set<string>> {
    const ids = [...new Set(sessionIds)];
    const unknown = ids.filter(id => !this.ttys.has(id));
    if (unknown.length > 0) {
      try {
        for (const [id, read] of await readPaneTtys(this.run, unknown)) {
          const tty = 'contents' in read ? read.contents.trim() : '';
          if (tty) this.ttys.set(id, tty);
        }
      } catch {
        // Those panes count as not exited this time.
      }
    }
    const known = ids.filter(id => this.ttys.has(id));
    const exited = new Set<string>();
    if (known.length === 0) return exited;
    const shells = await this.tracker.shellsInForeground(known.map(id => this.ttys.get(id)!)).catch(() => new Map<string, boolean>());
    for (const id of known) if (shells.get(this.ttys.get(id)!)) exited.add(id);
    return exited;
  }
}

/** What send_to_sessions and write_to_terminal answer for a pane whose agent has quit. */
export function exitedError(label?: string): string {
  return `${label ? `The agent "${label}"` : 'The agent in this pane'} has exited: the pane shows a shell, so the text would be typed into the shell. Use relaunch_agent to start it again, then task_send the work.`;
}
