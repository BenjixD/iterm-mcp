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

const HANDLE = 'Handle it as iterm-project-status says (Handling news).';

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

/** The message that wakes the orchestrator for a `task.updated` or `worker.attention` event; undefined for other events. */
export function eventPrompt(name: string, data: Record<string, unknown>): string | undefined {
  if (name === 'task.updated') {
    return `[iterm-mcp task] ${data.taskId} ${data.from} → ${data.to}: ${stateName(data)}${data.stalled ? ' (stalled)' : ''}${data.summary ? `\n${data.summary}` : ''}\n${HANDLE}`;
  }
  if (name === 'worker.attention') {
    return `[iterm-mcp attention] ${data.label} (${data.projectId}, pane ${data.sessionId}): ${data.kind}${data.reason ? `\n${data.reason}` : ''}\n${HANDLE}`;
  }
  return undefined;
}
