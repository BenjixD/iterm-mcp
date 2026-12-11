// set_agent_model: switches a running worker to another model without restarting it, now or once its open tasks are done.
import { ProjectStore } from '../projects/index.js';
import { callerSessionId, detectApprovalPrompt, readPane, SessionIO } from '../terminal/index.js';
import { allowedOpencodeModel, claudeModelName, opencodeModelRef } from './agentKind.js';
import { getOpencodeSession, listOpencodeModels, switchOpencodeModel } from './opencodeApi.js';

// opencode workers are switched through opencode's API, Claude Code workers by typing /model.

/** The part of the task tools that ModelSwitcher uses: listing and reading a member's tasks. */
export interface TaskReader {
  call(name: 'task_list' | 'task_get', args: Record<string, unknown>): Promise<unknown>;
}

export interface ModelSwitchDeps {
  listModels: typeof listOpencodeModels;
  switchModel: typeof switchOpencodeModel;
  getSession: typeof getOpencodeSession;
  /** The task tools, as the caller who scheduled a switch (`self` is the caller's pane). */
  tasks: (self: string | undefined) => TaskReader;
}

interface SetModelOptions {
  sessionId: string;
  model: string;
  /** "now" (default), or "after-task": once the worker's current open task is completed, failed, canceled, rejected or waiting for input. */
  when?: 'now' | 'after-task';
}

interface SetModelResult {
  sessionId: string;
  label?: string;
  ui: 'claude' | 'opencode';
  /** The model switched (or to be switched) to. May differ from the one asked for, see warning. */
  model: string;
  scheduled?: boolean;
  warning?: string;
}

interface ScheduledSwitch {
  sessionId: string;
  label?: string;
  model: string;
  scheduledAt: string;
  /** The open tasks the switch waits for. */
  taskIds: string[];
}

/** Switches scheduled with when: "after-task", by pane. In memory: a server restart drops them. */
const scheduled = new Map<string, ScheduledSwitch & { cancel: () => void }>();

export function scheduledSwitches(): ScheduledSwitch[] {
  return [...scheduled.values()].map(({ cancel: _cancel, ...s }) => s);
}

/** Cancels the pane's pending switch; returns it, or undefined if there was none. */
export function cancelScheduledSwitch(sessionId: string): ScheduledSwitch | undefined {
  const entry = scheduled.get(sessionId);
  if (!entry) return undefined;
  entry.cancel();
  scheduled.delete(sessionId);
  const { cancel: _cancel, ...switchInfo } = entry;
  return switchInfo;
}

export function cancelScheduledSwitches(): void {
  for (const s of scheduled.values()) s.cancel();
  scheduled.clear();
}

type Prepared = Awaited<ReturnType<ModelSwitcher['prepare']>>;

export default class ModelSwitcher {
  private store: ProjectStore;
  private io: SessionIO;
  private deps: ModelSwitchDeps;
  private pollMs: number;
  private maxWaitMs: number;

  constructor(store: ProjectStore, io: SessionIO, deps: Partial<ModelSwitchDeps> & Pick<ModelSwitchDeps, 'tasks'>, timing: { pollMs?: number; maxWaitMs?: number } = {}) {
    this.store = store;
    this.io = io;
    this.deps = { listModels: listOpencodeModels, switchModel: switchOpencodeModel, getSession: getOpencodeSession, ...deps };
    this.pollMs = timing.pollMs ?? 5_000;
    this.maxWaitMs = timing.maxWaitMs ?? 8 * 60 * 60_000;
  }

  /** Resolves and checks the target model, without switching. */
  private async prepare(options: SetModelOptions) {
    const model = options.model?.trim();
    if (!model) throw new Error('model is required');
    const screen = await this.io.readContents(options.sessionId);
    const reading = readPane(screen, detectApprovalPrompt(screen) !== null);
    const member = this.store.findMembership(options.sessionId)?.member;
    const agentSessionId = this.store.agentSessionIdOf(options.sessionId);
    const ui = reading.ui ?? (agentSessionId ? 'opencode' : undefined);
    if (!ui) throw new Error(`No Claude Code or opencode agent shows in ${options.sessionId}.`);

    if (ui === 'claude') {
      return { ui, model: claudeModelName(model), label: member?.label, reading } as const;
    }
    if (!agentSessionId) throw new Error(`The opencode agent in ${options.sessionId} wasn't started by launch_agent(s), so its session id isn't known.`);
    let directory = member?.workingDirectory;
    if (!directory) directory = (await this.deps.getSession(agentSessionId).catch(() => ({} as { directory?: string }))).directory;
    let target = model;
    let warning: string | undefined;
    if (directory) {
      const available = await this.deps.listModels(directory).catch(() => [] as string[]);
      if (available.length) ({ model: target, warning } = allowedOpencodeModel(model, available, directory));
    }
    return { ui, model: target, label: member?.label, agentSessionId, warning, reading } as const;
  }

  private async apply(sessionId: string, prepared: Prepared): Promise<void> {
    await this.switchTo(sessionId, prepared);
    this.remember(sessionId, prepared.model);
  }

  /** Keeps the member's model, so a relaunch starts on the one it was switched to. */
  private remember(sessionId: string, model: string): void {
    try {
      const found = this.store.findMembership(sessionId);
      if (found) this.store.addMember(found.project.id, { sessionId, label: found.member.label, model });
    } catch {
      // Bookkeeping only: the switch itself worked.
    }
  }

  private async switchTo(sessionId: string, prepared: Prepared): Promise<void> {
    if (prepared.ui === 'opencode') {
      const ref = opencodeModelRef(prepared.model);
      await this.deps.switchModel(prepared.agentSessionId!, ref);
      const now = await this.deps.getSession(prepared.agentSessionId!).catch(() => undefined);
      if (now?.model && (now.model.id !== ref.id || now.model.providerID !== ref.providerID)) {
        throw new Error(`opencode kept ${now.model.providerID}/${now.model.id} instead of ${prepared.model}.`);
      }
      return;
    }
    const [sent] = await this.io.send([{ sessionId, text: `/model ${prepared.model}` }]);
    if (!sent.ok) throw new Error(sent.error ?? 'Could not type /model');
    if (sent.possiblyUnsent) throw new Error('/model may be sitting unsent in its input box; read the pane.');
  }

  async setModel(options: SetModelOptions): Promise<SetModelResult> {
    if (!options.sessionId) throw new Error('sessionId is required');
    const prepared = await this.prepare(options);
    const result: SetModelResult = {
      sessionId: options.sessionId,
      ...(prepared.label ? { label: prepared.label } : {}),
      ui: prepared.ui,
      model: prepared.model,
      ...('warning' in prepared && prepared.warning ? { warning: prepared.warning } : {}),
    };

    if (options.when === 'after-task') {
      const found = this.store.findMembership(options.sessionId);
      if (!found) throw new Error(`${options.sessionId} is not a member of a project, so it has no tasks to wait for.`);
      const tasks = this.deps.tasks(callerSessionId());
      const taskIds = await this.openTasks(tasks, found.project.id, found.member.label);
      if (taskIds.length > 0) {
        this.scheduleAfterTasks(options.sessionId, prepared, tasks, found.project.id, taskIds);
        return { ...result, scheduled: true };
      }
    }

    if (prepared.ui === 'claude' && prepared.reading.state === 'working') {
      throw new Error(this.workingMessage(options.sessionId));
    }
    await this.apply(options.sessionId, prepared);
    return result;
  }

  /** Switches once `taskIds` are all finished (polling the task tools), replacing any pending switch of the pane. */
  private scheduleAfterTasks(sessionId: string, prepared: Prepared, tasks: TaskReader, projectId: string, taskIds: string[]): void {
    scheduled.get(sessionId)?.cancel();
    let stopped = false;
    const entry: ScheduledSwitch & { cancel: () => void } = {
      sessionId,
      ...(prepared.label ? { label: prepared.label } : {}),
      model: prepared.model,
      scheduledAt: new Date().toISOString(),
      taskIds,
      cancel: () => { stopped = true; },
    };
    scheduled.set(sessionId, entry);
    const started = Date.now();
    void (async () => {
      while (!stopped && Date.now() - started < this.maxWaitMs) {
        await new Promise(r => setTimeout(r, this.pollMs));
        if (stopped) break;
        const open = await this.stillOpen(tasks, projectId, taskIds);
        if (open === undefined || open.length > 0) continue;
        if (prepared.ui === 'claude' && !(await this.claudeIdle(sessionId))) continue;
        if (stopped) break;
        try { await this.apply(sessionId, prepared); } catch { /* best effort; nobody is waiting */ }
        break;
      }
      if (scheduled.get(sessionId) === entry) scheduled.delete(sessionId);
    })();
  }

  private workingMessage(sessionId: string): string {
    return `The Claude agent in ${sessionId} is working; typing /model now would queue it behind its turn. Use when: "after-task", or try again when it is idle.`;
  }

  /** The ids of the tasks assigned to `label` that are still being worked on (submitted or working). */
  private async openTasks(tasks: TaskReader, projectId: string, label: string): Promise<string[]> {
    const ids: string[] = [];
    for (const state of ['submitted', 'working']) {
      const listed = await tasks.call('task_list', { projectId, to: label, state }) as { tasks?: Array<{ id: string }> };
      for (const t of listed.tasks ?? []) ids.push(t.id);
    }
    return ids;
  }

  /** Which of the tasks are still open, or undefined if the daemon could not be asked (try again later). */
  private async stillOpen(tasks: TaskReader, projectId: string, ids: string[]): Promise<string[] | undefined> {
    try {
      const open: string[] = [];
      for (const taskId of ids) {
        const task = await tasks.call('task_get', { projectId, taskId, historyLength: 0 }) as { state?: string };
        if (task.state === 'submitted' || task.state === 'working') open.push(taskId);
      }
      return open;
    } catch {
      return undefined;
    }
  }

  /** Claude Code is not in the middle of a turn (a /model typed then would queue behind it). A pane that can't be read counts as idle. */
  private async claudeIdle(sessionId: string): Promise<boolean> {
    try {
      const screen = await this.io.readContents(sessionId);
      return readPane(screen, detectApprovalPrompt(screen) !== null).state !== 'working';
    } catch {
      return true;
    }
  }
}
