import { readFileSync } from 'node:fs';
import { describe, expect, test } from '@jest/globals';

const skill = readFileSync(new URL('../../../skills/iterm-project-status/SKILL.md', import.meta.url), 'utf8');

/** The Code Mode script of the automation for `event`, as the skill's recipe writes it. */
function recipeCode(event: string): string {
  const start = skill.indexOf(`event: "${event}"`);
  const open = skill.indexOf('code: `', start) + 'code: `'.length;
  const close = skill.indexOf('` } });', open);
  expect(start).toBeGreaterThan(-1);
  // Evaluate the template literal the way opencode's execute does, so "\\n" becomes "\n".
  return new Function(`return \`${skill.slice(open, close)}\``)() as string;
}

const taskUpdated = (data: Record<string, unknown>) => {
  const run = new Function('input', recipeCode('task.updated')) as (input: unknown) => { send?: { prompt: string } } | undefined;
  return run({ event: { data: { projectId: 'p', taskId: 'T-1', status: { state: 'TASK_STATE_WORKING' }, from: 'orchestrator', to: 'api', by: 'api', ...data } } });
};

describe('iterm-project-status task.updated recipe', () => {
  test('does not narrow the subscription with states, which would drop submitted messages to the orchestrator', () => {
    const line = skill.slice(skill.indexOf('event: "task.updated"'), skill.indexOf('action:', skill.indexOf('event: "task.updated"')));
    expect(line).not.toContain('states');
  });

  test('wakes on a submitted task addressed to the orchestrator', () => {
    const r = taskUpdated({ taskId: 'T-5', status: { state: 'TASK_STATE_SUBMITTED' }, from: 'api', to: 'orchestrator', by: 'api', summary: 'blocked on the schema' });
    expect(r?.send?.prompt).toContain('[iterm-mcp task] T-5 api → orchestrator: submitted');
    expect(r?.send?.prompt).toContain('\nblocked on the schema');
  });

  test('wakes on action states and stalled tasks', () => {
    for (const state of ['INPUT_REQUIRED', 'AUTH_REQUIRED', 'COMPLETED', 'FAILED', 'CANCELED', 'REJECTED']) {
      expect(taskUpdated({ status: { state: `TASK_STATE_${state}` } })?.send).toBeDefined();
    }
    expect(taskUpdated({ stalled: true })?.send?.prompt).toContain('(stalled)');
    expect(taskUpdated({ status: { state: 'TASK_STATE_INPUT_REQUIRED' } })?.send?.prompt).toContain('input-required');
  });

  test('stays quiet for working pings, new tasks between workers, and its own changes', () => {
    expect(taskUpdated({})).toBeUndefined();
    expect(taskUpdated({ status: { state: 'TASK_STATE_SUBMITTED' }, from: 'api', to: 'web', by: 'api' })).toBeUndefined();
    expect(taskUpdated({ status: { state: 'TASK_STATE_COMPLETED' }, by: 'orchestrator' })).toBeUndefined();
    expect(taskUpdated({ status: { state: 'TASK_STATE_SUBMITTED' }, from: 'api', to: 'orchestrator', by: 'orchestrator' })).toBeUndefined();
  });
});

describe('iterm-project-status worker.attention recipe', () => {
  test('wakes with the label, pane, kind and reason', () => {
    const run = new Function('input', recipeCode('worker.attention')) as (input: unknown) => { send: { prompt: string } };
    const { send } = run({ event: { data: { projectId: 'p', label: 'api', sessionId: 'S1', kind: 'approval', reason: 'Permission required' } } });
    expect(send.prompt).toBe('[iterm-mcp attention] api (p, pane S1): approval\nPermission required\nHandle it as iterm-project-status says (Handling news).');
  });
});
