import type { WorkerEventData } from './types.js';
import { type TaskState, type TaskStateName, toTaskStateName } from '../protocol/index.js';

/**
 * What an orchestrator needs from an event, decided on the server so an
 * automation is `return { send: { prompt: input.event.data.prompt } }` instead of
 * a script the model writes out each time.
 */

/** Task states the orchestrator must act on. */
const ACTION_STATES: readonly TaskStateName[] = ['input-required', 'auth-required', 'completed', 'failed', 'canceled', 'rejected'];

/** The label a worker's `task_send` uses for the orchestrator. */
const ORCHESTRATOR = 'orchestrator';

/** For a kind or state with no line below; rare, and worth loading the skill. */
const HANDLE = 'Handle it as iterm-project-status says (Handling news).';

/** The next step for each task state, in one line, so the common cases need no skill. */
const TASK_STEP: Partial<Record<TaskStateName, string>> = {
  completed: 'task_get for the result, then task_send the next task or offer to close the worker.',
  'input-required': 'task_get for the question; answer with task_reply, or ask the user if the plan does not settle it.',
  'auth-required': 'task_get for what it needs; tell the user, then task_reply.',
  failed: 'task_get for the reason, then task_send again or report to the user.',
  rejected: 'task_get for the reason, then task_send again or report to the user.',
  canceled: 'Note it; task_send again only if it was a mistake.',
};

/** A task sent to the orchestrator is answered with task_update: task_reply is for the sender of a task. */
const TASK_FOR_ME = 'task_get, answer it, then close it with task_update (state: completed, message: the answer).';
const STALLED = 'wait_for_sessions for a prompt or crash, then task_reply to ask where it is; report it if still stalled.';

/** The next step for each kind of worker.attention. */
const ATTENTION_STEP: Partial<Record<WorkerEventData['kind'], string>> = {
  approval: 'Tell the user which pane and what it asks; never answer it yourself.',
  exited: 'relaunch_agent, then task_send the work again.',
  'model-unavailable': 'relaunch_agent with an allowed model and tell the user.',
  stopped: 'wait_for_sessions to see why, then task_reply or relaunch_agent.',
  stalled: STALLED,
  unread: 'Read its pane, then relaunch_agent if the agent is stuck or gone.',
  retired: 'Report it in one line.',
  'retire-blocked': 'task_send it to commit and push; never push for it.',
};

/** Whether the orchestrator should hear about this `task.updated`: it is addressed to it, needs a decision, or is stalled; never its own changes. */
export function taskWakesOrchestrator(data: Record<string, unknown>): boolean {
  if (data.by === ORCHESTRATOR) return false;
  // The monitor's own bookkeeping (a task started, an FYI closed) is no news, unless it flags a stall.
  if (data.by === 'system' && data.stalled !== true) return false;
  if (data.to === ORCHESTRATOR || data.stalled === true) return true;
  const state = stateName(data);
  return state !== undefined && ACTION_STATES.includes(state);
}

function stateName(data: Record<string, unknown>): TaskStateName | undefined {
  const state = (data.status as { state?: TaskState } | undefined)?.state;
  return state === undefined ? undefined : toTaskStateName(state);
}

/** What to do about a task.updated: it is stalled, still open and addressed to the orchestrator, or in a state with a known next step. */
function taskStep(data: Record<string, unknown>): string {
  const state = stateName(data);
  if (data.to === ORCHESTRATOR && (state === 'submitted' || state === 'working')) return TASK_FOR_ME;
  if (data.stalled === true) return STALLED;
  return (state && TASK_STEP[state]) || HANDLE;
}

/** The message that wakes the orchestrator for a `task.updated` or `worker.attention` event; undefined for other events. */
export function eventPrompt(name: string, data: Record<string, unknown>): string | undefined {
  if (name === 'task.updated') {
    return `[iterm-mcp task] ${data.taskId} ${data.from} → ${data.to}: ${stateName(data)}${data.stalled ? ' (stalled)' : ''}${data.summary ? `\n${data.summary}` : ''}\n${taskStep(data)}`;
  }
  if (name === 'worker.attention') {
    return `[iterm-mcp attention] ${data.label} (${data.projectId}, pane ${data.sessionId}): ${data.kind}${data.reason ? `\n${data.reason}` : ''}\n${ATTENTION_STEP[data.kind as WorkerEventData['kind']] ?? HANDLE}`;
  }
  return undefined;
}
