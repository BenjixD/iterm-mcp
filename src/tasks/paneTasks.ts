import { itermMeta, type Task, toTaskState } from '../protocol/index.js';
import TaskStore from './TaskStore.js';

/** The states of a task its assignee still has to work on. */
export const OPEN_STATES = [toTaskState('submitted'), toTaskState('working')];

/** Of an assignee's tasks, those given to this pane: a task from before the agent was relaunched elsewhere is not its to remind. */
export function forPane(tasks: Task[], sessionId: string): Task[] {
  return tasks.filter(task => {
    const { toSessionId } = itermMeta(task);
    return !toSessionId || toSessionId === sessionId;
  });
}

/** Records that the agent was reminded of the task (a later update of the task clears it, so the reminder repeats only for a new state). */
export function markReminded(store: Pick<TaskStore, 'update'>, projectId: string, taskId: string): Task | undefined {
  return store.update(projectId, taskId, { by: 'system', stallNudged: true });
}
