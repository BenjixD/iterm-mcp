import { describe, expect, test } from '@jest/globals';
import { orchestratorPane } from '../../../src/mcp/handlers/orchestratorPane.js';
import { planningNote } from '../../../src/mcp/handlers/panes.js';

const deps = (over: Partial<Parameters<typeof orchestratorPane>[1]> = {}) => ({
  agentSessionId: () => undefined,
  serverIsOpencode: () => false,
  ownPane: () => undefined,
  source: () => undefined,
  checkClaimed: async () => undefined,
  ...over,
}) as NonNullable<Parameters<typeof orchestratorPane>[1]>;

describe('orchestratorPane', () => {
  test('a Claude Code server uses the pane it runs in', async () => {
    expect(await orchestratorPane(undefined, deps({ ownPane: () => 'OWN' }))).toEqual({ pane: 'OWN' });
  });

  test('a Claude Code server without a pane leaves it to the caller (as before)', async () => {
    expect(await orchestratorPane(undefined, deps())).toEqual({ pane: undefined });
  });

  test('opencode: a pane from the registry or the title is used as is', async () => {
    for (const source of ['registry', 'title']) {
      expect(await orchestratorPane(undefined, deps({ agentSessionId: () => 'ses_1', ownPane: () => 'P', source: () => source }))).toEqual({ pane: 'P' });
    }
  });

  test('opencode: a pane guessed from focus is used with a note', async () => {
    const r = await orchestratorPane(undefined, deps({ agentSessionId: () => 'ses_1', ownPane: () => 'P', source: () => 'focus' }));
    expect(r.pane).toBe('P');
    expect(r.note).toContain('guessed');
  });

  test('opencode: an unknown caller is an error, not the env or frontmost pane', async () => {
    await expect(orchestratorPane(undefined, deps({ agentSessionId: () => 'ses_1', ownPane: () => undefined, source: () => 'none' })))
      .rejects.toThrow(/Can't tell which pane is yours.*orchestratorSessionId.*isSelf/s);
  });

  test('opencode without per-call info: the environment pane is the service\'s, so it is an error', async () => {
    await expect(orchestratorPane(undefined, deps({ serverIsOpencode: () => true, ownPane: () => 'SERVICE' }))).rejects.toThrow("Can't tell which pane is yours");
  });

  test('opencode: a passed pane is checked, and says why it is refused', async () => {
    const d = deps({ agentSessionId: () => 'ses_1', checkClaimed: async (_a, pane) => `pane ${pane} is not running opencode` });
    await expect(orchestratorPane('SERVICE', d)).rejects.toThrow(/Can't plan the layout against SERVICE.*not running opencode.*\$ITERM_SESSION_ID/s);
  });

  test('opencode: a passed pane that checks out is used', async () => {
    expect(await orchestratorPane('MINE', deps({ agentSessionId: () => 'ses_1' }))).toEqual({ pane: 'MINE' });
  });

  test('a passed pane is trusted under Claude Code', async () => {
    expect(await orchestratorPane('MINE', deps({ ownPane: () => 'OWN' }))).toEqual({ pane: 'MINE' });
  });
});

describe('planningNote', () => {
  test('names the measured pane and its size', () => {
    expect(planningNote({ sessionId: '776B', columns: 245, rows: 63 })).toBe('Planned against your pane 776B (245x63). ');
    expect(planningNote(undefined)).toBe('');
  });
});
