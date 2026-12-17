// Runs a parsed command over PaneGroups and says what to print.
import type { PaneGroups } from '../terminal/index.js';
import type { Command } from './parse.js';

export interface Output {
  /** What goes to stdout, one line each. */
  lines: string[];
}

const lines = (...text: string[]): Output => ({ lines: text });

export async function runCommand(command: Exclude<Command, { kind: 'help' }>, groups: PaneGroups): Promise<Output> {
  switch (command.kind) {
    case 'pane-open': {
      const { json, kind: _kind, ...options } = command;
      const pane = await groups.open(options);
      return lines(json ? JSON.stringify(pane) : pane.sessionId);
    }
    case 'pane-close': {
      const closed = await groups.closePane(command.sessionId);
      return command.json ? lines(JSON.stringify(closed)) : lines();
    }
    case 'pane-focus': {
      const focused = await groups.focusPane(command.sessionId);
      return command.json ? lines(JSON.stringify(focused)) : lines();
    }
    case 'pane-list': {
      const panes = (await groups.list(command.group)).map(({ isCurrent: _current, tty: _tty, ...pane }) => pane);
      return command.json
        ? lines(JSON.stringify(panes))
        : lines(...panes.map(p => [p.sessionId, p.windowId, p.tabIndex, p.group ?? '', p.name].join('\t')));
    }
    case 'window-close': {
      const closed = command.windowId !== undefined
        ? await groups.closeWindow(command.windowId)
        : await groups.closeGroup(command.group!);
      return command.json ? lines(JSON.stringify(closed)) : lines();
    }
  }
}
