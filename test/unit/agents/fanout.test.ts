import { describe, expect, jest, test } from '@jest/globals';
import { launchFanout, type FanoutDeps } from '../../../src/agents/fanout.js';

const okLaunch = (sessionId: string, label: string) => ({ ok: true as const, result: { sessionId, label, sessionName: label, workingDirectory: '/r', commandLine: '' } });

function deps(over: Partial<FanoutDeps> = {}) {
  const calls: string[] = [];
  const d: FanoutDeps = {
    openPanes: jest.fn(async (n: number) => { calls.push('open'); return { sessionIds: Array.from({ length: n }, (_, i) => `new${i}`), description: `Opened ${n}` }; }),
    launchMany: jest.fn(async (list: any[]) => { calls.push('launch'); return list.map(o => okLaunch(o.sessionId, o.label ?? 'x')); }),
    closePanes: jest.fn(async () => { calls.push('close'); }),
    briefDelivery: jest.fn(() => undefined),
    wait: jest.fn(async (ids: string[]) => { calls.push('wait'); return ids.map(sessionId => ({ sessionId, settled: true, waitedMs: 1, state: 'idle' as const })); }),
    sendTasks: jest.fn(async (_p: string, m: any[]) => { calls.push('send'); return m.map((x, i) => ({ taskId: `T-${i + 1}`, to: x.to, nudged: true })); }),
    ...over,
  };
  return { d, calls };
}

describe('launchFanout', () => {
  test('without tasks it only launches (old behaviour), and rejects an empty list', async () => {
    const { d, calls } = deps();
    const r = await launchFanout([{ sessionId: 's1', workingDirectory: '/r', label: 'a' }], {}, d);
    expect(calls).toEqual(['launch']);
    expect(r.entries[0].task).toBeUndefined();
    await expect(launchFanout([], {}, d)).rejects.toThrow('non-empty');
  });

  test('entries without sessionId get panes in order, before launching', async () => {
    const { d, calls } = deps();
    const r = await launchFanout([
      { workingDirectory: '/r', label: 'a' },
      { sessionId: 's9', workingDirectory: '/r', label: 'b' },
      { workingDirectory: '/r', label: 'c' },
    ], { layout: 'side' }, d);
    expect(calls).toEqual(['open', 'launch']);
    expect(d.openPanes).toHaveBeenCalledWith(2, { layout: 'side' });
    expect((d.launchMany as any).mock.calls[0][0].map((o: any) => o.sessionId)).toEqual(['new0', 's9', 'new1']);
    expect(r.opened?.sessionIds).toEqual(['new0', 'new1']);
  });

  test('a task is sent after the health check, one task_send per project', async () => {
    const { d, calls } = deps();
    const r = await launchFanout([
      { sessionId: 's1', workingDirectory: '/r', label: 'a', projectId: 'p', task: ' do A ' },
      { sessionId: 's2', workingDirectory: '/r', label: 'b', projectId: 'p', task: 'do B' },
    ], {}, d);
    expect(calls).toEqual(['launch', 'wait', 'send']);
    expect(d.sendTasks).toHaveBeenCalledTimes(1);
    expect(d.sendTasks).toHaveBeenCalledWith('p', [{ to: 'a', message: 'do A' }, { to: 'b', message: 'do B' }]);
    expect(r.entries.map(e => (e.task as any).taskId)).toEqual(['T-1', 'T-2']);
  });

  test('an agent on an approval prompt gets no task and says why; the others do', async () => {
    const { d } = deps({
      wait: jest.fn(async (ids: string[]) => ids.map(sessionId => sessionId === 's1'
        ? { sessionId, settled: false, waitedMs: 1, needsApproval: true, approvalPrompt: 'Do you trust the files in this folder?', state: 'approval' as const }
        : { sessionId, settled: true, waitedMs: 1, state: 'idle' as const })),
    });
    const r = await launchFanout([
      { sessionId: 's1', workingDirectory: '/r', label: 'a', projectId: 'p', task: 'A' },
      { sessionId: 's2', workingDirectory: '/r', label: 'b', projectId: 'p', task: 'B' },
    ], {}, d);
    expect(r.entries[0].health?.needsApproval).toBe(true);
    expect(r.entries[0].task).toMatchObject({ sent: false });
    expect(d.sendTasks).toHaveBeenCalledWith('p', [{ to: 'b', message: 'B' }]);
    expect(r.entries[1].task).toMatchObject({ taskId: 'T-1' });
  });

  test('failed or stuck launches and a missing projectId get no task', async () => {
    const { d } = deps({
      launchMany: jest.fn(async () => [
        { ok: false as const, sessionId: 's1', error: 'nope' },
        { ok: false as const, sessionId: 's2', error: 'model', state: 'model-unavailable', launched: true as const },
        okLaunch('s3', 'c'),
      ]),
    });
    const r = await launchFanout([
      { sessionId: 's1', workingDirectory: '/r', projectId: 'p', task: 'A' },
      { sessionId: 's2', workingDirectory: '/r', projectId: 'p', task: 'B' },
      { sessionId: 's3', workingDirectory: '/r', task: 'C' },
    ], {}, d);
    expect(d.wait).not.toHaveBeenCalled();
    expect(d.sendTasks).not.toHaveBeenCalled();
    expect(r.entries.map(e => (e.task as any).sent)).toEqual([false, false, false]);
  });

  test('an agent that is not in its pane yet (a shell shows) gets no task and is reported as not started', async () => {
    const { d } = deps({
      agentsUp: jest.fn(async (ids: string[]) => new Set(ids.filter(id => id !== 's1'))),
    });
    const r = await launchFanout([
      { sessionId: 's1', workingDirectory: '/r', label: 'a', projectId: 'p', task: 'A' },
      { sessionId: 's2', workingDirectory: '/r', label: 'b', projectId: 'p', task: 'B' },
    ], {}, d);
    expect(d.agentsUp).toHaveBeenCalledWith(['s1', 's2']);
    expect((d.agentsUp as any).mock.invocationCallOrder[0]).toBeLessThan((d.wait as any).mock.invocationCallOrder[0]);
    expect(d.wait).toHaveBeenCalledWith(['s2']);
    expect(d.sendTasks).toHaveBeenCalledWith('p', [{ to: 'b', message: 'B' }]);
    expect(r.entries[0].task).toMatchObject({ sent: false });
    expect((r.entries[0].task as any).reason).toMatch(/not running|shell|relaunch_agent/);
    expect(r.entries[1].task).toMatchObject({ taskId: 'T-1' });
  });

  test('when no agent comes up there is no health check and no task_send', async () => {
    const { d } = deps({ agentsUp: jest.fn(async () => new Set<string>()) });
    const r = await launchFanout([{ sessionId: 's1', workingDirectory: '/r', label: 'a', projectId: 'p', task: 'A' }], {}, d);
    expect(d.wait).not.toHaveBeenCalled();
    expect(d.sendTasks).not.toHaveBeenCalled();
    expect(r.entries[0].task).toMatchObject({ sent: false });
  });

  test('a pane opened for an entry whose launch failed is closed again; a given pane is left alone', async () => {
    const { d } = deps({
      launchMany: jest.fn(async () => [
        { ok: false as const, sessionId: 'new0', error: 'label clash' },
        { ok: false as const, sessionId: 's9', error: 'label clash' },
        { ok: false as const, sessionId: 'new1', error: 'model', state: 'model-unavailable', launched: true as const },
      ]),
    });
    const r = await launchFanout([
      { workingDirectory: '/r' }, { sessionId: 's9', workingDirectory: '/r' }, { workingDirectory: '/r' },
    ], {}, d);
    expect(d.closePanes).toHaveBeenCalledWith(['new0']);
    expect(r.entries.map(e => e.paneClosed)).toEqual([true, undefined, undefined]);
  });

  test('the task waits for a Claude brief to be typed, and is held back if it is not', async () => {
    let delivered!: (v: boolean) => void;
    const delivery = new Promise<boolean>(resolve => { delivered = resolve; });
    const order: string[] = [];
    const { d } = deps({
      briefDelivery: jest.fn((id: string) => (id === 's1' ? delivery.then(v => { order.push('delivered'); return v; }) : new Promise<boolean>(() => {}))),
      sendTasks: jest.fn(async (_p: string, m: any[]) => { order.push('send'); return m.map(x => ({ taskId: 'T-1', to: x.to, nudged: true })); }),
    });
    const run = launchFanout([
      { sessionId: 's1', workingDirectory: '/r', label: 'a', projectId: 'p', task: 'A' },
      { sessionId: 's2', workingDirectory: '/r', label: 'b', projectId: 'p', task: 'B' },
    ], {}, d, 50);
    setTimeout(() => delivered(true), 10);
    const r = await run;
    expect(order).toEqual(['delivered', 'send']);
    expect(r.entries[0].task).toMatchObject({ taskId: 'T-1' });
    expect(r.entries[1].task).toMatchObject({ sent: false });
  });
});
