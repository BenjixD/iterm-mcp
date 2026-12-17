/**
 * Pane groups: a group is a name (a project's) that its panes carry, so they can be
 * found, extended and closed together. The name lives on each pane as an iTerm user
 * variable (GROUP_VARIABLE), not in a file of ours: it survives a restart of this
 * server or CLI, it goes when the pane does (nothing to clean up after a pane the user
 * closed by hand), and it follows the pane if the user drags it to another window.
 * Nothing here relies on the calling process being inside iTerm.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { defaultHome, sleep, withNamedLock } from '../shared/index.js';
import { validateSessionId } from './applescript.js';
import { type LayoutLimits, layoutLimitsFromEnv, type WorkerLayout } from './layout.js';
import SessionManager, { type SessionInfo } from './SessionManager.js';

const MAX_GROUP_LENGTH = 100;

/** How often closePane tries, and the pause (times the attempt number) between tries. */
const CLOSE_PANE_ATTEMPTS = 3;
const CLOSE_PANE_RETRY_MS = 300;

/** A group name: any printable text, so a project's name works as it is. */
export function validateGroup(group: string): string {
  const name = group.trim();
  if (name === '' || name.length > MAX_GROUP_LENGTH || /[\x00-\x1F\x7F]/.test(name)) {
    throw new Error(`group must be 1 to ${MAX_GROUP_LENGTH} printable characters (got ${JSON.stringify(group)})`);
  }
  return name;
}

export interface OpenPaneOptions {
  /** The group the pane joins. If it has panes, the new pane joins their tab (or a new window when that tab is too cluttered). */
  group?: string;
  title?: string;
  /** What the pane's shell runs, as one shell command line (quote it yourself). Without it the pane is a shell prompt. */
  command?: string;
  /** The folder the command runs in. */
  cwd?: string;
  /** "window": a new window, even if the group has panes. "side" and "bottom": how to split `near`, when the group has no pane yet. Default: join the group, else split `near`, else a new window. */
  layout?: WorkerLayout;
  /** A pane to split when the group has none. Never taken from the environment. */
  near?: string;
  profile?: string;
  limits?: LayoutLimits;
  /** Only agent-teams' `team start --spawn` sets this. A pane titled `orchestrator` is refused without it: the orchestrator is the user's own session, never a pane made for it. */
  spawn?: boolean;
}

/** The title agent-teams gives the orchestrator (its label). */
const ORCHESTRATOR_TITLE = 'orchestrator';

export interface OpenedPane {
  sessionId: string;
  windowId: string;
  /** Where it went: "window" (a new window), "side" or "bottom" (split in an existing tab). */
  layout: WorkerLayout;
  group?: string;
  /** Why a new window was opened instead of a split, when it was. */
  reason?: string;
}

export interface ClosedGroup {
  group: string;
  /** Every pane that was closed. */
  sessions: string[];
  /** The windows closed whole: all their panes were the group's. */
  windows: string[];
  /** Windows that also hold other panes: only the group's panes were closed. */
  sharedWindows: string[];
}

/** One word of a POSIX shell command line: as it is when that is safe, else single-quoted. */
export function shellWord(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** What the pane's shell is typed: the title, a `cd`, then the command. */
function commandLineOf(options: OpenPaneOptions): string | undefined {
  if (!options.command?.trim()) return undefined;
  const parts: string[] = [];
  if (options.title) parts.push(`printf '\\033]0;%s\\007' ${shellWord(options.title)}`);
  parts.push(options.cwd ? `cd ${shellWord(options.cwd)} && ${options.command}` : options.command);
  return parts.join('; ');
}

const lockPath = (group: string) => join(defaultHome(), 'locks', `group-${createHash('sha1').update(group).digest('hex').slice(0, 16)}.lock`);

/** Opens, finds and closes the panes of groups, over a SessionManager. */
export default class PaneGroups {
  constructor(private manager: SessionManager = new SessionManager()) {}

  /** The panes of a group, or with no group every pane with its group, if any. */
  async list(group?: string): Promise<SessionInfo[]> {
    const wanted = group === undefined ? undefined : validateGroup(group);
    return (await this.manager.listSessions({ groups: true })).filter(s => wanted === undefined || s.group === wanted);
  }

  /** Gives panes a group (the panes the caller just made). */
  async tag(sessionIds: string[], group: string): Promise<void> {
    const name = validateGroup(group);
    await Promise.all(sessionIds.map(id => this.manager.startPane(id, { group: name })));
  }

  /**
   * Opens one pane. In a group that has panes it splits one of them (the roomiest pane
   * of the group's tab with the fewest panes; createWorkerPanes opens a new window when
   * that tab would be too cluttered); else it splits `near`, else it opens a window. Opens
   * of the same group take turns, so several at once do not each open a window. A pane
   * that cannot be set up is closed again.
   */
  async open(options: OpenPaneOptions): Promise<OpenedPane> {
    if (!options.spawn && options.title?.trim().toLowerCase() === ORCHESTRATOR_TITLE) {
      throw new Error(`a pane is never opened for the orchestrator: it is the user's own session. Only a spawned team (agent-teams \`team start --spawn\`) passes spawn / --spawn.`);
    }
    const group = options.group === undefined ? undefined : validateGroup(options.group);
    const near = options.near ? validateSessionId(options.near) : undefined;
    const run = () => this.openPane({ ...options, group, near });
    return group ? withNamedLock(lockPath(group), run) : run();
  }

  private async openPane(options: OpenPaneOptions): Promise<OpenedPane> {
    const { group } = options;
    const members = group ? await this.list(group) : [];
    const placed = await this.place(members, options);
    try {
      await this.manager.startPane(placed.sessionId, { group, title: options.title, commandLine: commandLineOf(options) });
    } catch (error) {
      await this.manager.closeSession(placed.sessionId).catch(() => undefined);
      throw error;
    }
    return { ...placed, ...(group ? { group } : {}) };
  }

  private async place(members: SessionInfo[], options: OpenPaneOptions): Promise<OpenedPane> {
    const limits = options.limits ?? layoutLimitsFromEnv();
    if (options.layout === 'window' || (members.length === 0 && !options.near)) {
      const { windowId, sessionId } = await this.manager.createWindow(options.profile);
      return { sessionId, windowId, layout: 'window' };
    }
    const result = members.length > 0
      ? await this.manager.createWorkerPanes({ workers: 1, addTo: await this.roomiest(members), profile: options.profile, limits, workerPanes: members.map(m => m.sessionId) })
      : await this.manager.createWorkerPanes({ workers: 1, sessionId: options.near, layout: options.layout ?? 'auto', profile: options.profile, limits });
    return { sessionId: result.workers[0].sessionId, windowId: result.windowId, layout: result.layout, ...(result.reason ? { reason: result.reason } : {}) };
  }

  /** The largest pane of the group's tab that has the fewest of its panes (the first listed on a tie): the pane to split. */
  private async roomiest(members: SessionInfo[]): Promise<string> {
    const tabs = new Map<string, SessionInfo[]>();
    for (const m of members) tabs.set(`${m.windowId}:${m.tabIndex}`, [...(tabs.get(`${m.windowId}:${m.tabIndex}`) ?? []), m]);
    const tab = [...tabs.values()].reduce((a, b) => (b.length < a.length ? b : a));
    const sizes = await Promise.all(tab.map(m => this.manager.paneSize(m.sessionId).catch(() => ({ sessionId: m.sessionId, columns: 0, rows: 0 }))));
    return sizes.reduce((a, b) => (b.columns * b.rows > a.columns * a.rows ? b : a)).sessionId;
  }

  /**
   * Closes a pane and checks by the pane list that it is gone. A pane that is already
   * gone is not an error (`alreadyClosed`), so closing twice is safe. A close that fails,
   * or leaves the pane listed (iTerm can take a while to drop a pane whose program is
   * shutting down, or error as its window closes with it), is checked against the list
   * and tried again before it is reported: what matters is that the pane is gone.
   */
  async closePane(sessionId: string): Promise<{ sessionId: string; alreadyClosed: boolean }> {
    validateSessionId(sessionId);
    let failure: unknown;
    for (let attempt = 1; attempt <= CLOSE_PANE_ATTEMPTS; attempt++) {
      try {
        const [result] = await this.manager.closeSessions([sessionId]);
        if (!result.ok) throw new Error(result.error ?? `Could not close ${sessionId}`);
        if (result.alreadyClosed) return { sessionId, alreadyClosed: true };
        const left = await this.manager.waitUntilGone([sessionId]);
        if (left.length === 0) return { sessionId, alreadyClosed: false };
        failure = new Error(`Pane ${sessionId} is still open after closing`);
      } catch (error) {
        failure = error;
        if (await this.isGone(sessionId)) return { sessionId, alreadyClosed: false };
      }
      if (attempt < CLOSE_PANE_ATTEMPTS) await sleep(CLOSE_PANE_RETRY_MS * attempt);
    }
    throw failure;
  }

  /** Brings a pane's window and tab to the front and selects it. A pane that is not open is an error: there is nothing to focus. */
  async focusPane(sessionId: string): Promise<{ sessionId: string }> {
    validateSessionId(sessionId);
    await this.manager.focusSession(sessionId);
    return { sessionId };
  }

  /** Whether the pane is no longer listed; false when the list cannot be read. */
  private async isGone(sessionId: string): Promise<boolean> {
    try {
      return !(await this.manager.listSessions()).some(s => s.sessionId === sessionId);
    } catch {
      return false;
    }
  }

  /** Closes a window and its panes, checked by the panes (see SessionManager.closeWindow). */
  async closeWindow(windowId: string): Promise<{ windows: string[]; sessions: string[] }> {
    return { windows: [windowId], sessions: await this.manager.closeWindow(windowId) };
  }

  /**
   * Closes a group's panes. A window whose panes are all the group's is closed whole; in
   * a window that also holds other panes (the orchestrator's, say) only the group's are
   * closed. Checked by the panes left, not by the window list. A group with no panes
   * closes nothing and is not an error.
   */
  async closeGroup(group: string): Promise<ClosedGroup> {
    const name = validateGroup(group);
    const all = await this.manager.listSessions({ groups: true });
    const members = all.filter(s => s.group === name);
    const closed: ClosedGroup = { group: name, sessions: members.map(m => m.sessionId), windows: [], sharedWindows: [] };
    const loose: string[] = [];
    for (const windowId of new Set(members.map(m => m.windowId))) {
      const inWindow = all.filter(s => s.windowId === windowId);
      if (inWindow.every(s => s.group === name)) {
        await this.manager.closeWindow(windowId);
        closed.windows.push(windowId);
      } else {
        closed.sharedWindows.push(windowId);
        loose.push(...inWindow.filter(s => s.group === name).map(s => s.sessionId));
      }
    }
    if (loose.length > 0) {
      const failed = (await this.manager.closeSessions(loose)).filter(r => !r.ok);
      if (failed.length > 0) throw new Error(`Could not close ${failed.map(f => `${f.sessionId}: ${f.error}`).join('; ')}`);
      const left = await this.manager.waitUntilGone(loose);
      if (left.length > 0) throw new Error(`Still open after closing: ${left.join(', ')}`);
    }
    return closed;
  }
}
