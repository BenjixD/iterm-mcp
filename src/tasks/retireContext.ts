import type { RetireContext } from '../worktrees/index.js';
import { isTerminalState, toTaskState } from '../protocol/index.js';
import TaskStore from './TaskStore.js';
import { forPane } from './paneTasks.js';
import { compactTask } from './views.js';

const PULL_REQUEST = /https:\/\/[^\s)>"']+\/pull\/\d+/;

/**
 * What the retire check needs to know about a worker's tasks: how many are
 * still open (any non-final state, a question waiting for an answer included),
 * and what its last completed task said and named (a pull request URL).
 */
export function retireContext(tasks: Pick<TaskStore, 'list'>, projectId: string, label: string, sessionId: string): Pick<RetireContext, 'openTasks' | 'summary' | 'pr'> {
  const mine = forPane(tasks.list(projectId, { to: label }), sessionId);
  const open = mine.filter(task => !isTerminalState(task.status.state));
  const done = mine.find(task => task.status.state === toTaskState('completed'));
  if (!done) return { openTasks: open.length };
  const view = compactTask(done);
  const pr = [view.lastMessage, ...view.artifacts.map(a => a.value ?? '')].map(text => PULL_REQUEST.exec(text)?.[0]).find(Boolean);
  return { openTasks: open.length, ...(view.lastMessage ? { summary: view.lastMessage } : {}), ...(pr ? { pr } : {}) };
}
