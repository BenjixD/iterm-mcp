// Handlers for launching and relaunching agents, switching their model and adding remote agents.
import { AgentPanes, normalizeSessionId, SessionIO, SessionManager } from '../../terminal/index.js';
import { AgentLauncher, cancelScheduledSwitch, type FanoutEntry, type FanoutResult, launchFanout, ModelSwitcher, nameOrchestrator, type TaskSendOutcome } from '../../agents/index.js';
import { parseSkills, ProjectStore } from '../../projects/index.js';
import { expandMember, markCharterMember } from '../../teams/index.js';
import { prepareWorktree } from '../../worktrees/index.js';
import TaskTools from "../TaskTools.js";
import { addRemoteAgent, stopHookCommand } from '../../a2a/index.js';
import { parseLayout, requireSessionId, toLaunchOptions } from "./args.js";
import { hiddenRemindersEnabled, optionalString, ORCHESTRATOR_LABEL, textOrFile } from '../../shared/index.js';
import { orchestratorPane } from "./orchestratorPane.js";
import { sessionIdsOfAgents, markOtherTabs, planningNote, workerPaneSettings } from "./panes.js";
import { Handler, text } from "./shared.js";

/** A launcher whose Claude workers get the Stop hook, unless hidden reminders are off. */
const newLauncher = () => new AgentLauncher(undefined, undefined, undefined, undefined, hiddenRemindersEnabled() ? stopHookCommand : undefined);

/** How long launch_agents waits for a launched agent to take over its pane's foreground before it holds the task back. */
const AGENT_START_WAIT_MS = 20_000;
const AGENT_START_POLL_MS = 500;

/** launch_agents' health check of freshly launched agents: how long to wait for them to settle, and no pane text (the health reported is state, reason and approval). */
const HEALTH_CHECK = { timeoutMs: 60_000, settleMs: 3_000, outputLines: 0, maxApprovalWaitMs: 180_000 };

/** The panes (of `ids`) whose agent has taken over the foreground, once all have or AGENT_START_WAIT_MS has passed. */
async function panesWithAgentUp(ids: string[]): Promise<Set<string>> {
  const panes = new AgentPanes();
  const deadline = Date.now() + AGENT_START_WAIT_MS;
  let down = new Set(ids);
  while (down.size > 0) {
    down = await panes.exitedMany([...down]);
    if (down.size === 0 || Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, AGENT_START_POLL_MS));
  }
  return new Set(ids.filter(id => !down.has(id)));
}

/** Names the orchestrators of these projects "Orchestrator: <project>" (once each); cosmetic, so never fails. */
async function nameOrchestrators(projectIds: Array<string | undefined>): Promise<void> {
  const store = new ProjectStore();
  const ids = [...new Set(projectIds.filter((id): id is string => Boolean(id)))];
  await Promise.all(ids.map(async id => {
    const project = store.get(id);
    if (project) await nameOrchestrator(project, store).catch(() => undefined);
  }));
}

/** A launch_agents entry as the caller wrote it, before the team and the worktree are applied. */
type EntrySpec = Omit<FanoutEntry, 'worktree'> & { member?: string; worktree?: boolean };

/** entry → expandMember (the team's values) → prepareWorktree → a launch request. */
async function resolveEntries(args: { agents?: unknown }, store: ProjectStore): Promise<FanoutEntry[]> {
  const specs: EntrySpec[] = Array.isArray(args.agents)
    ? args.agents.map((entry: any, i: number) => ({
      ...toLaunchOptions(entry),
      sessionId: normalizeSessionId(entry?.sessionId),
      task: textOrFile(entry, 'task', { prefix: `agents[${i}].` }),
      member: optionalString(entry?.member),
      worktree: typeof entry?.worktree === 'boolean' ? entry.worktree : undefined,
    }))
    : [];
  const expanded = specs.map(spec => expandMember(spec, spec.projectId ? store.get(spec.projectId) : undefined));
  const prepared = await Promise.all(expanded.map(prepareWorktree));
  return prepared.map(({ member: _member, ...entry }) => entry);
}

export const launchAgents: Handler = async (args) => {
  const store = new ProjectStore();
  const entries = await resolveEntries(args, store);
  const launcher = newLauncher();
  const naming = nameOrchestrators(entries.map(entry => entry.projectId));
  const flow = await launchFanout(entries, {
    layout: parseLayout(args.layout),
    addTo: normalizeSessionId(args.addTo),
    orchestratorSessionId: normalizeSessionId(args.orchestratorSessionId),
  }, {
    openPanes: async (count, placement) => {
      const orchestrator = placement.addTo ? { pane: undefined, note: undefined } : await orchestratorPane(placement.orchestratorSessionId);
      const opened = await new SessionManager().createWorkerPanes({ workers: count, layout: placement.layout, sessionId: orchestrator.pane, addTo: placement.addTo, ...workerPaneSettings() });
      const where = opened.reason ? ` in a new window: ${opened.reason}` : opened.addedTo ? " in your tab, joining the existing group" : "";
      const planned = planningNote(opened.measured, orchestrator.note).trim();
      return { sessionIds: opened.workers.map(worker => worker.sessionId), description: `Opened ${opened.workers.length} worker pane(s)${where}${opened.readable ? "" : "; they are smaller than 80x12 and may be hard to read"}.${planned ? ` ${planned}` : ""}` };
    },
    launchMany: list => launcher.launchMany(list),
    closePanes: async ids => { await new SessionManager().closeSessions(ids); },
    briefDelivery: id => launcher.briefDelivery(id),
    agentsUp: panesWithAgentUp,
    wait: async ids => {
      const results = await new SessionIO().wait({
        sessionIds: ids, ...HEALTH_CHECK, returnOnApproval: true,
        waitThroughApprovals: false, returnWhen: "all", newOnly: true, agentPanes: sessionIdsOfAgents(),
      });
      await markOtherTabs(results);
      return results;
    },
    sendTasks: async (projectId, messages) => (await new TaskTools().call("task_send", { projectId, messages })) as TaskSendOutcome[],
  });
  await naming;
  flow.entries.forEach((e, i) => {
    const projectId = entries[i].projectId;
    if (!projectId) return;
    if (e.launch.ok) markCharterMember(projectId, e.launch.result.label, 'active', store, undefined, e.launch.result.member);
    else if (e.launch.launched && e.launch.label) markCharterMember(projectId, e.launch.label, 'active', store);
  });
  return text(fanoutReply(flow, entries.some(entry => entry.projectId)));
};

/** launch_agents' reply: what started, what each agent needs next, and per-agent results as JSON. */
function fanoutReply(flow: FanoutResult, registered: boolean): string {
  const results = flow.entries.map(e => e.launch);
  const ok = results.filter(r => r.ok).length;
  const perAgent = flow.entries.map(e => {
    const r = e.launch;
    const base = r.ok
      ? { ok: true, label: r.result.label, name: r.result.sessionName, sessionId: r.result.sessionId, ...(r.result.model ? { model: r.result.model } : {}), ...(r.result.warning ? { warning: r.result.warning } : {}) }
      : r;
    return { ...base, ...(e.paneClosed ? { paneClosed: true } : {}), ...(e.health ? { health: e.health } : {}), ...(e.task ? { task: e.task } : {}) };
  });
  const stuck = results.filter(r => !r.ok && r.launched).length;
  const stuckNote = stuck
    ? ` ${stuck} started but can't work (see state and error): their pane runs the agent and they are registered, so fix them in place with relaunch_agent (e.g. a model from the error) rather than launch_agents.`
    : "";
  const tasked = flow.entries.some(e => e.task);
  const waiting = flow.entries.filter(e => e.health?.needsApproval).length;
  const approvalNote = waiting
    ? ` ${waiting} wait(s) on a permission or trust prompt (health.approvalPrompt): tell the user which pane and what it asks, never answer it yourself; once they have, send those agents their task with task_send.`
    : "";
  const followUp = tasked ? "" : " wait_for_sessions to check they came up (they may stop at a trust or permission prompt).";
  const taskNote = tasked ? ` ${flow.entries.filter(e => e.task && "taskId" in e.task && e.task.taskId).length} task(s) sent.` : "";
  return `${flow.opened ? `${flow.opened.description} ` : ""}Started ${ok} of ${results.length} agent(s)${registered ? ", registered in the project" : ""}.${taskNote}${stuckNote}${approvalNote}${followUp}\n${JSON.stringify(perAgent)}`;
}

export const launchAgent: Handler = async (args) => {
  const sessionId = requireSessionId(args);
  const naming = nameOrchestrators([optionalString(args.projectId)]);
  const result = await newLauncher().launch(toLaunchOptions(args));
  await naming;
  if (result.problem) {
    return text(`Agent "${result.label}" started in session ${sessionId} but can't work (${result.problem.state}): ${result.problem.reason}${result.briefPath ? `\nBrief: ${result.briefPath}` : ""}${result.member ? `\nRegistered in project ${args.projectId}.` : ""}`);
  }
  return text(`Started agent "${result.label}" in session ${sessionId}.${result.model ? ` Model: ${result.model}.` : ""}${result.warning ? ` Warning: ${result.warning}` : ""}${result.briefPath ? ` Brief: ${result.briefPath}` : ""}${result.member ? ` Registered in project ${args.projectId}.` : ""} It may stop at a trust or permission prompt${result.briefDelivery ? "; its brief is typed in once the input box is ready" : ""}. Check with wait_for_sessions.`);
};

export const relaunchAgent: Handler = async (args) => {
  const sessionId = requireSessionId(args);
  const result = await newLauncher().relaunch({
    sessionId,
    projectId: optionalString(args.projectId),
    model: optionalString(args.model),
    extraArgs: optionalString(args.extraArgs),
    command: optionalString(args.command),
    workingDirectory: optionalString(args.workingDirectory),
    briefFile: optionalString(args.promptFile),
    label: optionalString(args.label),
    role: optionalString(args.role),
    skills: parseSkills(args.skills),
  });
  const head = `${result.quitPrevious ? "Quit the old agent and restarted" : "Started"} "${result.label}" in session ${sessionId}.${result.removedAgentSessionId ? ` Deleted its old opencode session ${result.removedAgentSessionId}, which never got a reply.` : ""}`;
  const details = `${result.model ? `\nModel: ${result.model}` : ""}${result.warning ? `\nWarning: ${result.warning}` : ""}${result.briefPath ? `\nBrief: ${result.briefPath}` : ""}`;
  if (result.problem) return text(`${head} But it can't work (${result.problem.state}): ${result.problem.reason}${details}`);
  return text(`${head}${details}${result.briefDelivery ? "\nThe brief is typed in once the agent's input box is ready." : ""} Watch it with wait_for_sessions or watch_project.`);
};

export const setAgentModel: Handler = async (args) => {
  const sessionId = requireSessionId(args);
  const when = optionalString(args.when);
  if (when !== undefined && when !== "now" && when !== "after-task" && when !== "cancel") throw new Error('when must be "now", "after-task" or "cancel"');
  if (when === "cancel") {
    const cancelled = cancelScheduledSwitch(sessionId);
    return text(cancelled
      ? `Cancelled the pending switch of ${cancelled.label ? `"${cancelled.label}" (${sessionId})` : sessionId} to ${cancelled.model}.`
      : `No switch is pending for ${sessionId}.`);
  }
  const store = new ProjectStore();
  const switcher = new ModelSwitcher(store, new SessionIO(), { tasks: self => new TaskTools({ projects: store, self: () => self }) });
  const r = await switcher.setModel({ sessionId, model: String(args.model ?? ""), when: when as "now" | "after-task" | undefined });
  const who = r.label ? `"${r.label}" (${sessionId})` : sessionId;
  return text(`${r.scheduled ? `Will switch ${who} to ${r.model} once its current task is finished.` : `Switched ${who} to ${r.model}${r.ui === "claude" ? " (typed /model; read the pane to confirm)" : ""}.`}${r.warning ? `\nWarning: ${r.warning}` : ""}`);
};

export const addRemoteAgentTool: Handler = async (args) => {
  const projectId = String(args.projectId ?? "");
  const caller = new TaskTools().caller(projectId);
  if (caller.label !== ORCHESTRATOR_LABEL) throw new Error(`Not allowed: only the orchestrator of project ${projectId} can add remote agents.`);
  const result = await addRemoteAgent({
    projectId,
    label: String(args.label ?? ""),
    cardUrl: String(args.cardUrl ?? ""),
    role: optionalString(args.role),
    credential: optionalString(args.credential)
  });
  return text(JSON.stringify(result));
};
