import type { FinishedWork, RetireContext } from '../worktrees/index.js';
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

/** Whether a worker has finished its work, from its tasks alone: none open, and the newest one changed completed by the worker. */
export function finishedWork(tasks: Pick<TaskStore, 'list'>, projectId: string, label: string, sessionId: string): FinishedWork {
  const mine = forPane(tasks.list(projectId, { to: label, unordered: true }), sessionId);
  const openTasks = mine.filter(task => !isTerminalState(task.status.state)).length;
  const stamp = (task: (typeof mine)[number]) => Date.parse(task.status.timestamp ?? '') || 0;
  const newest = mine.reduce<(typeof mine)[number] | undefined>((best, task) => (!best || stamp(task) > stamp(best) ? task : best), undefined);
  // Completed by the worker itself (its message is the agent's), not closed by the monitor as an FYI.
  const byWorker = newest?.status.message?.role === 'ROLE_AGENT';
  const completedAt = newest && newest.status.state === toTaskState('completed') && byWorker && stamp(newest) > 0 ? stamp(newest) : undefined;
  return { openTasks, ...(completedAt !== undefined ? { completedAt } : {}) };
}
