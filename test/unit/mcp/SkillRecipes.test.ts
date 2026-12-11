import { readFileSync } from 'node:fs';
import { describe, expect, test } from '@jest/globals';

const read = (name: string, file = 'SKILL.md') => readFileSync(new URL(`../../../skills/${name}/${file}`, import.meta.url), 'utf8');
const skills = ['iterm-spawn', 'iterm-fanout', 'iterm-project-status'];

/** The js block with the opencode watch automations. */
const recipe = (name: string) => /```js\n([\s\S]*?)```/.exec(read(name))![1];

type Automation = { name: string; trigger: { type: string; event?: string; args?: Record<string, unknown> }; action: { code: string } };

/** Runs the recipe the way opencode's execute would, with tools that record the automations. */
async function runRecipe(name: string, listMcpEvents: () => Promise<unknown> = async () => ({})) {
  const created: Automation[] = [];
  const tools = { automation: { create: async (a: Automation) => { created.push(a); } }, opencode: { list_mcp_events: listMcpEvents } };
  await new Function('tools', `return (async () => {${recipe(name)}})()`)(tools);
  return { created, tools };
}

const runCode = (code: string, input: Record<string, unknown>, tools = {}) =>
  new Function('input', 'tools', `return (async () => {${code}})()`)(input, tools) as Promise<{ state?: Record<string, unknown>; send?: { prompt: string } } | undefined>;

describe.each(skills)('%s watch recipe', name => {
  test('subscribes to task.updated and worker.attention for the orchestrator, without states', async () => {
    const { created } = await runRecipe(name);
    expect(created.map(a => a.trigger.event ?? a.trigger.type)).toEqual(['task.updated', 'worker.attention', 'every']);
    for (const a of created.slice(0, 2)) {
      expect(a.trigger.args).toEqual({ projectId: '<id>', forOrchestrator: true });
      expect(a.action.code).toBe('return { send: { prompt: input.event.data.prompt } };');
    }
  });

  test('sends the event\'s prompt', async () => {
    const { created } = await runRecipe(name);
    const out = await runCode(created[0].action.code, { event: { data: { prompt: 'hello' } } });
    expect(out).toEqual({ send: { prompt: 'hello' } });
  });

  test('the health timer is quiet while iterm-mcp answers and warns once per outage', async () => {
    const { created } = await runRecipe(name);
    const health = created[2].action.code;
    const up = { opencode: { list_mcp_events: async () => ({}) } };
    const down = { opencode: { list_mcp_events: async () => { throw new Error('closed'); } } };
    expect(await runCode(health, { state: { down: true } }, up)).toEqual({ state: {} });
    const first = await runCode(health, { state: {} }, down);
    expect(first?.state).toEqual({ down: true });
    expect(first?.send?.prompt).toContain('iterm-mcp is down');
    expect(await runCode(health, { state: { down: true } }, down)).toEqual({ state: { down: true } });
  });
});

describe('skills', () => {
  test('the three skills carry the same recipe', () => {
    expect(recipe('iterm-fanout')).toBe(recipe('iterm-spawn'));
    expect(recipe('iterm-project-status')).toBe(recipe('iterm-spawn'));
  });

  test('iterm-spawn and iterm-fanout carry the watch setup, so they do not load iterm-project-status to start', () => {
    for (const name of ['iterm-spawn', 'iterm-fanout']) {
      expect(read(name)).toContain('forOrchestrator: true');
      expect(read(name)).not.toMatch(/automations? in `iterm-project-status`|as "Watching a project"/);
    }
  });

  test('the delegation rule is not limited to while a worker runs, and a small plan is not done by the orchestrator', () => {
    expect(read('iterm-spawn')).not.toContain('while it runs');
    expect(read('iterm-fanout')).not.toContain('do it yourself');
  });

  test('iterm-project-status points at a reference file that has the rare topics', () => {
    const core = read('iterm-project-status');
    const ref = read('iterm-project-status', 'reference.md');
    expect(core).toContain('reference.md');
    for (const heading of ['## Reading agent panes', '## Closing a finished worker', '## Handing over to a fresh orchestrator']) {
      expect(ref).toContain(heading);
      expect(core).not.toContain(heading);
    }
    expect(core).toContain('### Handling news');
  });
});
