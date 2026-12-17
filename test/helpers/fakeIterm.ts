import type { RunAppleScript } from '../../src/terminal/applescript.js';

export interface FakePane {
  windowId: string;
  tabIndex: number;
  sessionId: string;
  name: string;
  group?: string;
  /** What was typed into it (write text). */
  typed: string[];
  columns: number;
  rows: number;
}

/** The pane id a one-pane script (findSessionLines) looks for. */
const singleId = (script: string) => script.match(/\) is "([^"]+)" then/)?.[1];

/**
 * A fake iTerm for tests of windows, panes and groups: it keeps windows and panes,
 * and answers the scripts SessionManager runs for listing (with groups), creating a
 * window, splitting, sizing, starting a pane, and closing a pane or window. `scripts`
 * holds everything that ran. With `stuck`, a closed window leaves its panes listed.
 */
export class FakeIterm {
  panes: FakePane[] = [];
  scripts: string[] = [];
  stuck = false;
  /** The panes that were focused, in order. */
  focused: string[] = [];
  private nextWindow = 100;
  private nextPane = 1;

  /** Adds a pane the test set up, e.g. the orchestrator's or the user's own. */
  addPane(windowId: string, init: Partial<FakePane> = {}): FakePane {
    const pane: FakePane = { windowId, tabIndex: 1, sessionId: `P${this.nextPane++}`, name: 'zsh', typed: [], columns: 200, rows: 50, ...init };
    this.panes.push(pane);
    return pane;
  }

  windowIds = (): string[] => [...new Set(this.panes.map(p => p.windowId))];
  pane = (sessionId: string): FakePane | undefined => this.panes.find(p => p.sessionId === sessionId);
  inGroup = (group: string): FakePane[] => this.panes.filter(p => p.group === group);

  run: RunAppleScript = async (script: string) => {
    this.scripts.push(script);
    const id = singleId(script);
    const target = id === undefined ? undefined : this.pane(id);
    const missing = () => new Error(`iTerm session not found: ${id}`);

    const closeWindow = script.match(/close window id (\d+)/)?.[1];
    if (closeWindow) {
      if (!this.stuck) this.panes = this.panes.filter(p => p.windowId !== closeWindow);
      return '';
    }
    if (script.includes('select targetSession')) {
      if (!target) throw missing();
      this.focused.push(target.sessionId);
      return '';
    }
    if (script.includes('close targetSession')) {
      if (!target) throw missing();
      this.panes = this.panes.filter(p => p !== target);
      return '';
    }
    if (script.includes('"ROW"')) {
      const groups = script.includes('user.itermMcpGroup');
      return this.panes.map(p => ['ROW', p.windowId, p.tabIndex, p.sessionId, p.name, `/dev/${p.sessionId}`, 'false', ...(groups ? [p.group ?? ''] : [])].join('\t')).join('\n') + '\n';
    }
    if (script.includes('set variable named') || script.includes('write text')) {
      if (!target) throw missing();
      const group = script.match(/set variable named "user\.itermMcpGroup" to "([^"]*)"/)?.[1];
      if (group !== undefined) target.group = group;
      const name = script.match(/set name to "([^"]*)"/)?.[1];
      if (name !== undefined) target.name = name;
      const typed = script.match(/write text (.*)/)?.[1];
      if (typed !== undefined) target.typed.push(typed);
      return '';
    }
    if (script.includes('columns of targetSession')) {
      if (!target) throw missing();
      return `${target.sessionId}|${target.columns}|${target.rows}`;
    }
    if (script.includes('return id of current session of w')) {
      return this.openWindow().sessionId;
    }
    if (script.includes('(create window')) {
      const pane = this.openWindow();
      return `${pane.windowId}|\n${pane.sessionId}\n`;
    }
    if (target && script.includes('(id of orch)')) {
      const cells = [...script.matchAll(/\(id of c_(\d+)_(\d+)\)/g)].map(m => [m[1], m[2]]);
      const added = cells.map(() => this.addPane(target.windowId, { tabIndex: target.tabIndex, columns: 100, rows: 25 }));
      return `${target.windowId}|${target.sessionId}\n${added.map((p, i) => `${p.sessionId}|${cells[i][0]}|${cells[i][1]}|100x25`).join('\n')}\n`;
    }
    if (target && script.includes('(id of c_1)')) {
      const count = [...script.matchAll(/\(id of c_(\d+)\)/g)].length;
      const added = Array.from({ length: count }, () => this.addPane(target.windowId, { tabIndex: target.tabIndex, columns: 100, rows: 25 }));
      return `${target.windowId}|\n${added.map((p, i) => `${p.sessionId}|0|${i + 1}|100x25`).join('\n')}\n`;
    }
    throw new Error(`FakeIterm does not know this script:\n${script}`);
  };

  private openWindow(): FakePane {
    return this.addPane(String(this.nextWindow++));
  }
}
