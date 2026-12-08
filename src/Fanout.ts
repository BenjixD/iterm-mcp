import type { LaunchAgentOptions, LaunchAgentResult } from "./AgentLauncher.js";
import type { WaitResult } from "./SessionIO.js";

export interface FanoutEntry extends Omit<LaunchAgentOptions, "sessionId"> {
  /** Without it the entry gets a new worker pane. */
  sessionId?: string;
  /** Sent to the agent as a task (task_send) once it is up. */
  task?: string;
}

export interface FanoutOptions {
  /** Where new panes go (create_session's layout and addTo) and which pane is yours. */
  layout?: "auto" | "side" | "bottom" | "window";
  addTo?: string;
  orchestratorSessionId?: string;
}

type LaunchOutcome =
  | { ok: true; result: LaunchAgentResult }
  | { ok: false; sessionId: string; label?: string; error: string; state?: string; launched?: true };

export interface TaskSendOutcome { taskId?: string; to: string; nudged: boolean; error?: string; warning?: string; reason?: string; exited?: true; delivered?: 'events'; note?: string }

export interface FanoutDeps {
  openPanes(count: number, options: FanoutOptions): Promise<{ sessionIds: string[]; description: string }>;
  launchMany(list: LaunchAgentOptions[]): Promise<LaunchOutcome[]>;
  /** Resolves true once the brief typed into a Claude agent once ready has gone in; undefined when no brief is pending. */
  briefDelivery(sessionId: string): Promise<boolean> | undefined;
  closePanes(sessionIds: string[]): Promise<void>;
  /**
   * Resolves with the panes whose agent process is in the foreground, once
   * every pane has one or a limit has passed. A pane that still shows a shell
   * (the agent has not started, or failed to) is left out. Without it, every
   * launched pane counts as up.
   */
  agentsUp?(sessionIds: string[]): Promise<Set<string>>;
  wait(sessionIds: string[]): Promise<WaitResult[]>;
  sendTasks(projectId: string, messages: Array<{ to: string; message: string }>): Promise<TaskSendOutcome[]>;
}

export interface FanoutEntryResult {
  /** The launch outcome, as launch_agents reports it. */
  launch: LaunchOutcome;
  /** The pane opened for this entry was closed again because the launch failed. */
  paneClosed?: true;
  /** What the pane looked like when the check ended (only when a task was asked for). */
  health?: Pick<WaitResult, "state" | "reason" | "needsApproval" | "approvalPrompt">;
  /** Set when the entry had a task: sent, or why not. */
  task?: TaskSendOutcome | { sent: false; reason: string };
}

export interface FanoutResult {
  opened?: { sessionIds: string[]; description: string };
  entries: FanoutEntryResult[];
}

/** Pane states in which a task typed into the pane would be lost or misread. */
const BLOCKED = new Set(["approval", "model-unavailable", "unsent", "exited"]);

/**
 * launch_agents: opens worker panes for entries without a sessionId, launches
 * every agent, and, if any entry has a task, checks that the agents came up
 * and sends each healthy one its task. An agent stopped at a permission or
 * trust prompt gets no task: the caller tells the user and sends it later.
 */
export async function launchFanout(entries: FanoutEntry[], options: FanoutOptions, deps: FanoutDeps, briefWaitMs = 20_000): Promise<FanoutResult> {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("agents must be a non-empty array");

  const missing = entries.flatMap((e, i) => (e.sessionId ? [] : [i]));
  let opened: FanoutResult["opened"];
  const withPanes = entries.map(e => ({ ...e }));
  if (missing.length) {
    opened = await deps.openPanes(missing.length, options);
    if (opened.sessionIds.length < missing.length) throw new Error(`Opened ${opened.sessionIds.length} pane(s) for ${missing.length} agent(s).`);
    missing.forEach((entryIndex, k) => { withPanes[entryIndex].sessionId = opened!.sessionIds[k]; });
  }

  const launchList = withPanes.map(({ task: _task, ...rest }) => rest as LaunchAgentOptions);
  const launches = await deps.launchMany(launchList);
  const out: FanoutEntryResult[] = launches.map(launch => ({ launch }));

  // A pane opened for an agent that never started is an empty shell: don't leave it behind.
  const orphans = missing.filter(i => !launches[i].ok && !(launches[i] as { launched?: true }).launched);
  if (orphans.length) {
    await deps.closePanes(orphans.map(i => withPanes[i].sessionId!)).catch(() => {});
    for (const i of orphans) out[i].paneClosed = true;
  }

  const wanted = withPanes.flatMap((e, i) => (e.task?.trim() ? [i] : []));
  if (wanted.length === 0) return { ...(opened ? { opened } : {}), entries: out };

  for (const i of wanted) {
    const launch = launches[i];
    if (!launch.ok) out[i].task = { sent: false, reason: launch.launched ? "The agent started but can't work; fix it with relaunch_agent, then task_send." : "The launch failed." };
    else if (!withPanes[i].projectId) out[i].task = { sent: false, reason: "A task needs projectId: tasks belong to a project." };
  }
  const up = wanted.filter(i => !out[i].task);
  if (up.length === 0) return { ...(opened ? { opened } : {}), entries: out };

  if (deps.agentsUp) {
    const running = await deps.agentsUp(up.map(i => withPanes[i].sessionId!));
    for (const i of up) {
      if (!running.has(withPanes[i].sessionId!)) out[i].task = { sent: false, reason: "The agent is not running in its pane (it shows a shell: it has not started yet or failed to launch), so the task was not typed. Check the pane, use relaunch_agent, then task_send." };
    }
  }
  const checked = up.filter(i => !out[i].task);
  if (checked.length === 0) return { ...(opened ? { opened } : {}), entries: out };

  const ids = checked.map(i => withPanes[i].sessionId!);
  const health = new Map((await deps.wait(ids)).map(r => [r.sessionId, r]));
  const ready: number[] = [];
  for (const i of checked) {
    const r = health.get(withPanes[i].sessionId!);
    if (r) out[i].health = { ...(r.state ? { state: r.state } : {}), ...(r.reason ? { reason: r.reason } : {}), ...(r.needsApproval ? { needsApproval: true, approvalPrompt: r.approvalPrompt } : {}) };
    if (r?.error) out[i].task = { sent: false, reason: r.error };
    else if (r?.needsApproval || (r?.state && BLOCKED.has(r.state))) {
      out[i].task = { sent: false, reason: r.needsApproval ? "The agent is waiting on a permission or trust prompt only the user should answer." : `The agent is ${r.state}${r.reason ? `: ${r.reason}` : ""}.` };
    } else ready.push(i);
  }

  // A Claude agent gets its brief typed once its input box is ready: the task goes after it.
  await Promise.all(ready.map(async i => {
    const delivery = deps.briefDelivery(withPanes[i].sessionId!);
    if (!delivery) return;
    const delivered = await Promise.race([delivery, new Promise<boolean>(resolve => setTimeout(() => resolve(false), briefWaitMs).unref())]);
    if (!delivered) out[i].task = { sent: false, reason: "The agent's brief has not gone in yet (is it at a prompt?)." };
  }));

  const toSend = ready.filter(i => !out[i].task);
  const byProject = new Map<string, number[]>();
  for (const i of toSend) byProject.set(withPanes[i].projectId!, [...(byProject.get(withPanes[i].projectId!) ?? []), i]);
  await Promise.all([...byProject].map(async ([projectId, indexes]) => {
    const labels = indexes.map(i => {
      const launch = launches[i];
      return launch.ok ? launch.result.label : "";
    });
    try {
      const sent = await deps.sendTasks(projectId, indexes.map((i, k) => ({ to: labels[k], message: withPanes[i].task!.trim() })));
      indexes.forEach((i, k) => { out[i].task = sent[k] ?? { sent: false, reason: "task_send returned nothing for this agent." }; });
    } catch (error) {
      indexes.forEach(i => { out[i].task = { sent: false, reason: (error as Error).message }; });
    }
  }));

  return { ...(opened ? { opened } : {}), entries: out };
}
