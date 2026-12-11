import { describe, expect, test } from '@jest/globals';
import { eventPrompt } from '../../../src/events/prompt.js';

const task = (state: string, extra: Record<string, unknown> = {}) =>
  eventPrompt('task.updated', { taskId: 'T-1', from: 'orchestrator', to: 'api', by: 'api', status: { state: `TASK_STATE_${state.toUpperCase().replace('-', '_')}` }, ...extra })!;
const lastLine = (prompt: string) => prompt.split('\n').pop()!;

describe('the next step in a task.updated prompt', () => {
  test.each([
    ['completed', /^task_get for the result, then task_send the next task/],
    ['input-required', /^task_get for the question; answer with task_reply/],
    ['auth-required', /tell the user, then task_reply/],
    ['failed', /^task_get for the reason, then task_send again or report/],
    ['rejected', /^task_get for the reason, then task_send again or report/],
    ['canceled', /^Note it/],
  ])('%s has its own line', (state, line) => {
    expect(lastLine(task(state))).toMatch(line);
  });

  test('a task sent to the orchestrator is answered with task_update, not task_reply', () => {
    const prompt = task('submitted', { from: 'api', to: 'orchestrator' });
    expect(lastLine(prompt)).toMatch(/^task_get, answer it, then close it with task_update \(state: completed/);
  });

  test('a stalled task says where to look, whatever its state', () => {
    expect(lastLine(task('working', { stalled: true }))).toMatch(/^wait_for_sessions for a prompt or crash/);
  });

  test('a stalled task sent to the orchestrator is still answered, not chased', () => {
    expect(lastLine(task('submitted', { from: 'api', to: 'orchestrator', stalled: true }))).toMatch(/^task_get, answer it/);
  });

  test('a state with no line of its own still points at the skill', () => {
    expect(lastLine(task('working'))).toMatch(/iterm-project-status/);
  });

  test('no common case loads the skill', () => {
    for (const state of ['completed', 'input-required', 'auth-required', 'failed', 'rejected', 'canceled']) expect(task(state)).not.toMatch(/iterm-project-status/);
  });
});

describe('the next step in a worker.attention prompt', () => {
  const attention = (kind: string) => eventPrompt('worker.attention', { projectId: 'team', label: 'api', sessionId: 'W1', kind })!;

  test.each([
    ['approval', /never answer it yourself/],
    ['exited', /^relaunch_agent, then task_send/],
    ['model-unavailable', /^relaunch_agent with an allowed model/],
    ['stopped', /^wait_for_sessions to see why/],
    ['stalled', /^wait_for_sessions for a prompt or crash/],
    ['unread', /^Read its pane/],
    ['retired', /^Report it in one line/],
    ['retire-blocked', /never push for it/],
  ])('%s has its own line', (kind, line) => {
    expect(lastLine(attention(kind))).toMatch(line);
  });

  test('an unknown kind points at the skill', () => {
    expect(lastLine(attention('something-new'))).toMatch(/iterm-project-status/);
  });

  test('other events have no prompt', () => {
    expect(eventPrompt('other', {})).toBeUndefined();
  });
});
