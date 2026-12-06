#!/usr/bin/env node

import { Server, type CallToolRequest, type CallToolResult, type ListToolsResult } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { EventHub, registerEvents } from "./Events.js";
import CommandExecutor from "./CommandExecutor.js";
import TtyOutputReader from "./TtyOutputReader.js";
import { writeToTerminalReply } from "./WriteResult.js";
import SendControlCharacter from "./SendControlCharacter.js";
import SessionManager, { MAX_ROWS, MAX_COLUMNS } from "./SessionManager.js";
import { MAX_WORKERS_PER_WINDOW, WorkerLayout } from "./Layout.js";
import { callerAgentSessionId, callerSource, normalizeSessionId, ownSessionId, paneFromItermSessionId, withCaller } from "./ItermScript.js";
import { checkClaimedPane, checkOpencodeTab, opencodeSessionIdOf, resolveOpencodeCaller } from "./OpencodeCaller.js";
import ProjectStore, { Project } from "./ProjectStore.js";
import AgentLauncher from "./AgentLauncher.js";
import { packageVersion, parseSkills } from "./AgentCard.js";
import ModelSwitcher, { cancelScheduledSwitch, scheduledSwitches } from "./ModelSwitcher.js";
import { markMessage, senderMarkFor } from "./Sender.js";
import AgentPanes, { exitedError } from "./AgentPanes.js";
import SessionIO, { WaitResult, looksScrolled } from "./SessionIO.js";
import { compactOutput } from "./PaneState.js";
import { paneRow, projectView, readPaneText, tidyPaneText } from "./Replies.js";
import { traceToolCall } from "./Trace.js";
import { SpawnCounts, countSpawns } from "./Spawns.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import TaskTools, { MAX_WAIT_SECONDS, UPDATE_STATES, isTaskTool } from "./TaskTools.js";
import { dropMemberToken, ensureMemberToken } from "./a2a/members.js";
import { addRemoteAgent } from "./a2a/remote.js";
import { isTokenTool, runTokenTool } from "./a2a/tokens.js";
import { listTools } from "./toolSchemas.js";
import { launchFanout, type FanoutEntry, type FanoutOptions, type TaskSendOutcome } from "./Fanout.js";

const optionalString = (value: unknown): string | undefined =>
  value === undefined || value === null || String(value).trim() === "" ? undefined : String(value);

/** Adds live status (and optionally recent output) to each session in a project. */
async function describeProject(project: Project, outputLines = 0) {
  const live = await new SessionManager().listSessions();
  const byId = new Map(live.map(s => [s.sessionId, s]));
  const liveIds = project.sessions.map(s => s.sessionId).filter(id => byId.has(id));
  // One AppleScript for every pane, not one per pane.
  let outputs = new Map<string, { text: string } | { error: string }>();
  let outputError: string | undefined;
  if (outputLines > 0 && liveIds.length > 0) {
    try {
      outputs = await TtyOutputReader.callMany(liveIds);
    } catch (error) {
      outputError = (error as Error).message;
    }
  }
  const sessions = project.sessions.map(s => {
    const info = byId.get(s.sessionId);
    let recentOutput: string | undefined;
    let scrolled = false;
    if (info && outputLines > 0) {
      const read = outputs.get(s.sessionId);
      if (read && 'text' in read) ({ text: recentOutput, scrolled } = tidyPaneText(read.text, outputLines));
      else recentOutput = `(could not read output: ${read && 'error' in read ? read.error : outputError ?? 'unknown error'})`;
    }
    return {
      ...s,
      alive: Boolean(info),
      ...(recentOutput !== undefined ? { recentOutput } : {}),
      ...(scrolled ? { looksScrolled: true } : {}),
    };
  });
  return projectView(project, sessions);
}

/** The panes registered as agents in any project: checked for an agent that has quit. */
function agentPaneIds(store = new ProjectStore()): string[] {
  return store.list().flatMap(p => p.sessions.filter(s => s.kind === "agent").map(s => s.sessionId));
}

/**
 * Flags opencode panes that show another session (tab) than the one their
 * agent was launched on, e.g. a stale tab from a failed launch: their screen
 * state is of the wrong session. Uses opencode's own view of the launched
 * session where it can.
 */
async function markOtherTabs(results: WaitResult[]): Promise<void> {
  const store = new ProjectStore();
  const launchedOn = new Map<string, string>();
  for (const a of store.agents()) launchedOn.set(a.sessionId, a.agentSessionId);
  for (const p of store.list()) for (const s of p.sessions) if (s.agentSessionId) launchedOn.set(s.sessionId, s.agentSessionId);
  const candidates = results.filter(r => r.ui === "opencode" && launchedOn.has(r.sessionId) && !r.error);
  if (candidates.length === 0) return;
  const names = new Map((await new SessionManager().listSessions().catch(() => [])).map(s => [s.sessionId, s.name]));
  await Promise.all(candidates.map(async r => {
    const name = names.get(r.sessionId);
    if (!name) return;
    const tab = await checkOpencodeTab(name, launchedOn.get(r.sessionId)!).catch(() => undefined);
    if (!tab) return;
    r.otherTab = tab;
    if (tab.running) r.state = "working";
    r.reason = `This pane shows another opencode session ("${tab.showing}"), not the one its agent was launched on ("${tab.launched}")${tab.running ? ", which is still working" : ""}, so the state and output here are of the wrong session. Ask the user to switch that pane back to the "${tab.launched}" tab.`;
  }));
}

/**
 * A wait result as text: one summary line, then one compact JSON line per
 * pane (no indentation, empty output left out), panes with news first.
 */
function formatWaitResults(results: WaitResult[], tool: string, labels?: Map<string, string>): string {
  const news = (r: WaitResult) => Boolean(r.needsApproval || r.error || (r.settled && !r.unchanged));
  const ordered = [...results].sort((a, b) => Number(news(b)) - Number(news(a)));
  // Only what the next step needs: who, state, flags that aren't the
  // usual case, and the new output without the agent UI's chrome.
  const lines = ordered.map(r => {
    const label = labels?.get(r.sessionId);
    const output = r.output && !r.unchanged ? compactOutput(r.output) : "";
    return JSON.stringify({
      ...(label && label !== r.sessionId ? { label } : {}),
      sessionId: r.sessionId,
      ...(r.state ? { state: r.state } : {}),
      ...(r.reason && (!r.unchanged || r.otherTab) ? { reason: r.reason } : {}),
      ...(r.confidence ? { confidence: r.confidence } : {}),
      ...(r.settled ? {} : { settled: false }),
      ...(r.unchanged ? { unchanged: true } : {}),
      ...(r.interrupted ? { interrupted: true } : {}),
      ...(r.needsApproval ? { needsApproval: true, approvalPrompt: r.approvalPrompt } : {}),
      ...(r.approvalPendingMs ? { approvalPendingMinutes: Math.round(r.approvalPendingMs / 6_000) / 10 } : {}),
      ...(r.approvalAnswered ? { approvalAnswered: true } : {}),
      ...(r.looksScrolled ? { looksScrolled: true } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(output ? { output } : {}),
    });
  });

  const count = (f: (r: WaitResult) => unknown) => results.filter(f).length;
  const parts = [`${count(r => r.settled)} of ${results.length} settled`];
  const withNews = count(r => r.settled && !r.unchanged);
  if (withNews) parts.push(`${withNews} with news`);
  if (count(r => r.unchanged)) parts.push(`${count(r => r.unchanged)} unchanged since you last looked`);
  if (count(r => r.interrupted)) parts.push(`${count(r => r.interrupted)} still being watched when another had news`);
  let summary = `${parts.join(", ")}.`;

  const approvals = results.filter(r => r.needsApproval).map(r => labels?.get(r.sessionId) ?? r.sessionId);
  if (approvals.length) {
    const stale = results.filter(r => r.approvalPendingMs).map(r => labels?.get(r.sessionId) ?? r.sessionId);
    summary += stale.length
      ? ` Still waiting on a permission or trust prompt after ${Math.round(Math.max(...results.map(r => r.approvalPendingMs ?? 0)) / 60_000)} minutes: ${stale.join(", ")}. Remind the user which pane and what it asks; don't answer it yourself.`
      : ` Waiting on a permission or trust prompt: ${approvals.join(", ")}. Tell the user which pane and what it asks (don't answer it yourself), then call ${tool} again with waitThroughApprovals: true to keep watching while they answer.`;
  }
  const stuck = results.filter(r => r.state === "model-unavailable" || r.state === "unsent" || r.state === "exited").map(r => `${labels?.get(r.sessionId) ?? r.sessionId} (${r.state})`);
  if (stuck.length) {
    summary += ` Not able to work until you act: ${stuck.join(", ")}; see each one's reason.`;
  }
  const scrolled = results.filter(r => r.looksScrolled).map(r => r.sessionId);
  if (scrolled.length) {
    summary += ` ${scrolled.join(", ")} look scrolled up (a "Jump to bottom" hint is showing), so their output may be old: send_keys ["End"] and read again.`;
  }
  return `${summary}\n${lines.join("\n")}`;
}


const toCreateOptions = (a: any) => ({
  location: a?.location === undefined ? undefined : (String(a.location) as "current" | "window" | "tab"),
  rows: a?.rows === undefined ? undefined : Number(a.rows),
  columns: a?.columns === undefined ? undefined : Number(a.columns),
  profile: a?.profile === undefined ? undefined : String(a.profile),
  sessionId: normalizeSessionId(a?.sessionId),
});

const toLaunchOptions = (a: any) => ({
  sessionId: normalizeSessionId(a?.sessionId) ?? "",
  workingDirectory: String(a?.workingDirectory ?? ""),
  prompt: optionalString(a?.prompt),
  promptFile: optionalString(a?.promptFile),
  label: optionalString(a?.label),
  role: optionalString(a?.role),
  skills: parseSkills(a?.skills),
  projectId: optionalString(a?.projectId),
  extraArgs: optionalString(a?.extraArgs),
  model: optionalString(a?.model),
  command: optionalString(a?.command),
});

const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });

async function handleToolCall(request: CallToolRequest): Promise<CallToolResult> {
  if (isTaskTool(request.params.name)) {
    return text(JSON.stringify(await new TaskTools().call(request.params.name, request.params.arguments ?? {})));
  }
  if (request.params.name === "add_remote_agent") {
    const args = request.params.arguments ?? {};
    const projectId = String(args.projectId ?? "");
    const caller = new TaskTools().caller(projectId);
    if (caller.label !== "orchestrator") throw new Error(`Not allowed: only the orchestrator of project ${projectId} can add remote agents.`);
    const result = await addRemoteAgent({
      projectId,
      label: String(args.label ?? ""),
      cardUrl: String(args.cardUrl ?? ""),
      role: optionalString(args.role),
      credential: optionalString(args.credential)
    });
    return text(JSON.stringify(result));
  }
  if (isTokenTool(request.params.name)) {
    return text(JSON.stringify(await runTokenTool(request.params.name, request.params.arguments ?? {})));
  }
  switch (request.params.name) {
    case "write_to_terminal": {
      let executor = new CommandExecutor();
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      // Text for an agent in a project gets the same sender marker as send_to_sessions.
      const command = markMessage(
        String(request.params.arguments?.command),
        sessionId ? senderMarkFor(sessionId) : null
      );
      if (sessionId) {
        const agent = new ProjectStore().list().flatMap(p => p.sessions).find(s => s.sessionId === sessionId && s.kind === "agent");
        if (agent && await new AgentPanes().exited(sessionId)) throw new Error(exitedError(agent.label));
      }
      const beforeCommandBuffer = await TtyOutputReader.retrieveBuffer(sessionId);
      const afterCommandBuffer = await executor.executeCommand(command, sessionId);

      return {
        content: [{
          type: "text",
          text: writeToTerminalReply(beforeCommandBuffer, afterCommandBuffer)
        }]
      };
    }
    case "read_terminal_output": {
      const linesOfOutput = Number(request.params.arguments?.linesOfOutput) || 25
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      const { text: tidy, scrolled } = await readPaneText(linesOfOutput, sessionId)
      const output = scrolled
        ? `${tidy}\n[iterm-mcp: "Jump to bottom" is showing, so the pane is scrolled up and this may be old. send_keys ["End"] and read again.]`
        : tidy

      return {
        content: [{
          type: "text",
          text: output
        }]
      };
    }
    case "send_control_character": {
      const ttyControl = new SendControlCharacter();
      const letter = String(request.params.arguments?.letter);
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      await ttyControl.send(letter, sessionId);
      
      return {
        content: [{
          type: "text",
          text: `Sent Control-${letter.toUpperCase()}.`
        }]
      };
    }
    case "create_session": {
      const args = request.params.arguments ?? {};
      const manager = new SessionManager();
      if (args.workers !== undefined) {
        const layout = optionalString(args.layout) as WorkerLayout | "auto" | undefined;
        if (layout && !["auto", "side", "bottom", "window"].includes(layout)) throw new Error('layout must be "auto", "side", "bottom" or "window"');
        const r = await manager.createWorkerPanes({ workers: Number(args.workers), layout, sessionId: normalizeSessionId(args.sessionId), addTo: normalizeSessionId(args.addTo), profile: optionalString(args.profile) });
        const where = r.addedTo
          ? `next to worker pane ${r.addedTo}, in the same group`
          : r.layout === "window"
          ? "in a new window"
          : `${r.layout === "side" ? "to the right of" : "below"} your pane (${r.orchestratorSessionId}), which keeps the larger part; never launch an agent or type into it`;
        return text(`Opened ${r.workers.length} worker pane(s) ${where}. Workers in order (size is columns x rows):${r.readable ? "" : " Warning: the panes are smaller than 80x12 and may be hard to read; consider fewer workers."}\n${JSON.stringify(r.workers.map(w => ({ sessionId: w.sessionId, size: w.size })))}`);
      }
      const result = await manager.createSession(toCreateOptions(args));
      const fallback = result.splitTarget === "focused" ? ` Note: ${result.fallbackReason}` : "";
      const where = result.location === "current"
        ? `Split the original pane (session ${result.sessions[0].sessionId}, kept at row 0, column 0) into a ${result.rows}x${result.columns} grid in window ${result.windowId}. The original pane is still active; if it is your own pane, do not launch agents or type into it.${fallback}`
        : `Created a new ${result.location} (window id ${result.windowId}) with a ${result.rows}x${result.columns} grid. The top-left pane is now active.`;

      return {
        content: [{
          type: "text",
          text: `${where}\n${JSON.stringify(result.sessions)}`
        }]
      };
    }
    case "list_sessions": {
      const args = request.params.arguments ?? {};
      const filter = optionalString(args.projectId);
      const store = new ProjectStore();
      if (filter) store.requireProject(filter);
      const owner = new Map<string, { projectId: string; label: string }>();
      for (const p of store.list()) {
        for (const s of p.sessions) owner.set(s.sessionId, { projectId: p.id, label: s.label });
      }
      const self = ownSessionId();
      const manager = new SessionManager();
      const sessions = (await manager.listSessions())
        .map(s => ({ ...paneRow(s), ...(owner.get(s.sessionId) ?? {}), ...(s.sessionId === self ? { isSelf: true } : {}) }))
        .filter(s => !filter || (s as { projectId?: string }).projectId === filter);
      const warn = manager.lastListErrors.length
        ? `\nSome panes could not be read: ${manager.lastListErrors.join("; ")}`
        : "";
      return text(JSON.stringify(sessions) + warn);
    }
    case "close_session": {
      const sessionId = normalizeSessionId(request.params.arguments?.sessionId);
      if (!sessionId) {
        throw new Error("sessionId is required");
      }
      const manager = new SessionManager();
      await manager.closeSession(sessionId);
      new ProjectStore().forgetAgentPanes([sessionId]);
      dropTokensOfPanes(new ProjectStore(), [sessionId]);
      return {
        content: [{
          type: "text",
          text: "Closed."
        }]
      };
    }
    case "send_to_sessions": {
      const args = request.params.arguments ?? {};
      const messages = Array.isArray(args.messages) ? args.messages : [];
      const store = new ProjectStore();
      const marks = new Map<string, string>();
      const results = await new SessionIO().send(
        messages.map((m: any) => {
          const sessionId = String(m?.sessionId ?? "");
          const mark = senderMarkFor(sessionId, store);
          if (mark) marks.set(sessionId, mark.sender);
          return { sessionId, text: markMessage(String(m?.text ?? ""), mark) };
        }),
        { collapseNewlines: args.collapseNewlines !== false, agentPanes: agentPaneIds(store) }
      );
      const sent = results.filter(r => r.ok).length;
      const unsent = results.filter(r => r.possiblyUnsent).map(r => r.sessionId);
      const warning = unsent.length
        ? ` Warning: in ${unsent.join(", ")} the message still shows at the bottom of the pane, so it may be sitting unsent in the prompt. Read those panes; if the text is in the input box, send_keys ["Enter"] there.`
        : "";
      const markedAs = [...new Set(marks.values())];
      const markNote = markedAs.length ? ` Marked "[from ${markedAs.join(", ")}]" for agents.` : "";
      const notable = results.filter(r => !r.ok || r.collapsed || r.possiblyUnsent);
      return text(`Sent to ${sent} of ${results.length} session(s).${markNote} Use wait_for_sessions to collect replies.${warning}${notable.length ? `\n${JSON.stringify(notable)}` : ""}`);
    }
    case "send_keys": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const keys = Array.isArray(args.keys) ? args.keys.map(String) : [];
      await new SessionIO().sendKeys(sessionId, keys);
      return text(`Pressed ${keys.join(", ")}.`);
    }
    case "wait_for_sessions": {
      const args = request.params.arguments ?? {};
      const clamp = (v: unknown, def: number, min: number, max: number) =>
        Math.max(min, Math.min(max, Number(v) || def));
      const results = await new SessionIO().wait({
        sessionIds: Array.isArray(args.sessionIds) ? args.sessionIds.map(String) : [],
        timeoutMs: clamp(args.timeoutSeconds, 120, 1, 600) * 1000,
        settleMs: clamp(args.settleSeconds, 3, 1, 60) * 1000,
        outputLines: clamp(args.outputLines, 40, 1, 200),
        returnOnApproval: args.returnOnApproval !== false,
        waitThroughApprovals: args.waitThroughApprovals === true,
        maxApprovalWaitMs: clamp(args.maxApprovalWaitSeconds, 180, 10, 3600) * 1000,
        returnWhen: args.returnWhen === "any" ? "any" : "all",
        newOnly: args.newOnly !== false,
        agentPanes: agentPaneIds(),
      });
      await markOtherTabs(results);
      return text(formatWaitResults(results, "wait_for_sessions"));
    }
    case "watch_project": {
      const args = request.params.arguments ?? {};
      const clamp = (v: unknown, def: number, min: number, max: number) =>
        Math.max(min, Math.min(max, Number(v) || def));
      const store = new ProjectStore();
      const ids = [
        ...(optionalString(args.projectId) ? [String(args.projectId)] : []),
        ...(Array.isArray(args.projectIds) ? args.projectIds.map(String) : []),
      ];
      const extra = Array.isArray(args.sessionIds) ? args.sessionIds.map((v: unknown) => normalizeSessionId(v)).filter((v: string | undefined): v is string => Boolean(v)) : [];
      if (ids.length === 0 && extra.length === 0) throw new Error("Pass projectId, projectIds or sessionIds");
      const projects = [...new Set(ids)].map(id => store.requireProject(id));
      const live = new Set((await new SessionManager().listSessions()).map(s => s.sessionId));
      const self = ownSessionId();
      const labels = new Map<string, string>();
      for (const p of projects) {
        for (const s of p.sessions) {
          if (s.kind === "agent" && live.has(s.sessionId) && s.sessionId !== self) labels.set(s.sessionId, projects.length > 1 ? `${p.id}/${s.label}` : s.label);
        }
      }
      for (const id of extra) if (!labels.has(id) && id !== self) labels.set(id, id);
      if (labels.size === 0) return text(`No live agent panes to watch in ${projects.map(p => p.id).join(", ") || "the given sessions"}.`);
      const results = await new SessionIO().wait({
        sessionIds: [...labels.keys()],
        timeoutMs: clamp(args.timeoutSeconds, 60, 1, 600) * 1000,
        outputLines: clamp(args.outputLines, 30, 1, 200),
        waitThroughApprovals: args.waitThroughApprovals === true,
        maxApprovalWaitMs: clamp(args.maxApprovalWaitSeconds, 180, 10, 3600) * 1000,
        returnWhen: "any",
        agentPanes: agentPaneIds(store),
      });
      await markOtherTabs(results);
      return text(formatWaitResults(results, "watch_project", labels));
    }
    case "create_sessions": {
      const args = request.params.arguments ?? {};
      const layouts = Array.isArray(args.layouts) ? args.layouts.map(toCreateOptions) : [];
      const results = await new SessionManager().createSessions(layouts);
      const ok = results.filter(r => r.ok).length;
      return text(`Created ${ok} of ${results.length} layout(s). An isOriginal pane is pre-existing; if it is your own, don't launch agents or type into it.\n${JSON.stringify(results)}`);
    }
    case "launch_agents": {
      const args = request.params.arguments ?? {};
      const entries: FanoutEntry[] = Array.isArray(args.agents)
        ? args.agents.map((a: any) => ({ ...toLaunchOptions(a), sessionId: normalizeSessionId(a?.sessionId), task: optionalString(a?.task) }))
        : [];
      const launcher = new AgentLauncher();
      const layout = optionalString(args.layout) as FanoutOptions["layout"];
      if (layout && !["auto", "side", "bottom", "window"].includes(layout)) throw new Error('layout must be "auto", "side", "bottom" or "window"');
      const flow = await launchFanout(entries, {
        layout,
        addTo: normalizeSessionId(args.addTo),
        orchestratorSessionId: normalizeSessionId(args.orchestratorSessionId),
      }, {
        openPanes: async (count, o) => {
          const r = await new SessionManager().createWorkerPanes({ workers: count, layout: o.layout, sessionId: o.orchestratorSessionId, addTo: o.addTo });
          return { sessionIds: r.workers.map(w => w.sessionId), description: `Opened ${r.workers.length} worker pane(s)${r.readable ? "" : "; they are smaller than 80x12 and may be hard to read"}.` };
        },
        launchMany: list => launcher.launchMany(list),
        closePanes: async ids => { await new SessionManager().closeSessions(ids); },
        briefDelivery: id => launcher.briefDelivery(id),
        wait: async ids => {
          const results = await new SessionIO().wait({
            sessionIds: ids, timeoutMs: 60_000, settleMs: 3_000, outputLines: 15, returnOnApproval: true,
            waitThroughApprovals: false, maxApprovalWaitMs: 180_000, returnWhen: "all", newOnly: true, agentPanes: agentPaneIds(),
          });
          await markOtherTabs(results);
          return results;
        },
        sendTasks: async (projectId, messages) => (await new TaskTools().call("task_send", { projectId, messages })) as TaskSendOutcome[],
      });
      const results = flow.entries.map(e => e.launch);
      const ok = results.filter(r => r.ok).length;
      const brief = flow.entries.map(e => {
        const r = e.launch;
        const base = r.ok
          ? { ok: true, label: r.result.label, sessionId: r.result.sessionId, ...(r.result.model ? { model: r.result.model } : {}), ...(r.result.warning ? { warning: r.result.warning } : {}) }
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
      return text(`${flow.opened ? `${flow.opened.description} ` : ""}Started ${ok} of ${results.length} agent(s)${entries.some(a => a.projectId) ? ", registered in the project" : ""}.${taskNote}${stuckNote}${approvalNote}${followUp}\n${JSON.stringify(brief)}`);
    }
    case "close_sessions": {
      const args = request.params.arguments ?? {};
      const ids = Array.isArray(args.sessionIds) ? args.sessionIds.map((v: unknown) => normalizeSessionId(v) ?? "") : [];
      const results = await new SessionManager().closeSessions(ids);
      new ProjectStore().forgetAgentPanes(results.filter(r => r.ok).map(r => r.sessionId));
      dropTokensOfPanes(new ProjectStore(), results.filter(r => r.ok).map(r => r.sessionId));
      const ok = results.filter(r => r.ok).length;
      const notable = results.filter(r => !r.ok || r.alreadyClosed);
      return text(`Closed ${ok} of ${results.length} session(s).${notable.length ? `\n${JSON.stringify(notable)}` : ""}`);
    }
    case "create_project": {
      const args = request.params.arguments ?? {};
      const orchestrator = await orchestratorFor(optionalString(args.orchestratorSessionId));
      const projects = new ProjectStore();
      const project = projects.create({
        name: String(args.name ?? ""),
        description: optionalString(args.description),
        designDoc: optionalString(args.designDoc),
        context: optionalString(args.context),
        orchestratorSessionId: orchestrator.pane,
        orchestratorAgentSessionId: orchestrator.agentSessionId,
      });
      ensureMemberToken(project.id, "orchestrator", projects.home);
      return text(`Created project "${project.name}" with id ${project.id}. Team file: ${new ProjectStore().teamFilePath(project.id)}.${orchestrator.note ? `\n${orchestrator.note}` : ""}`);
    }
    case "set_project_context": {
      const args = request.params.arguments ?? {};
      const store = new ProjectStore();
      const project = store.setContext(String(args.projectId ?? ""), String(args.context ?? ""));
      return text(`Updated the context for project ${project.id}. Team file: ${store.teamFilePath(project.id)}.`);
    }
    case "list_projects": {
      const projects = new ProjectStore().list().map(p => ({
        id: p.id,
        name: p.name,
        description: p.description,
        designDoc: p.designDoc,
        sessionCount: p.sessions.length,
      }));
      return text(projects.length ? JSON.stringify(projects) : "No projects yet. Use create_project to make one.");
    }
    case "get_project": {
      const args = request.params.arguments ?? {};
      const project = new ProjectStore().requireProject(String(args.projectId ?? ""));
      const outputLines = Math.max(0, Math.min(200, Number(args.outputLines) || 0));
      const described = await describeProject(project, outputLines);
      const ids = new Set(project.sessions.map(s => s.sessionId));
      const pending = scheduledSwitches().filter(s => ids.has(s.sessionId));
      return text(JSON.stringify({ ...described, ...(pending.length ? { scheduledModelSwitches: pending } : {}), teamFile: new ProjectStore().teamFilePath(project.id) }));
    }
    case "add_session_to_project": {
      const args = request.params.arguments ?? {};
      const store = new ProjectStore();
      const project = store.requireProject(String(args.projectId ?? ""));
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const kind = optionalString(args.kind);
      if (kind !== undefined && kind !== "agent" && kind !== "shell") {
        throw new Error('kind must be "agent" or "shell"');
      }
      const before = project.sessions.find(s => s.sessionId === sessionId);
      const entry = store.addSession(project.id, {
        sessionId,
        label: String(args.label ?? ""),
        kind: kind as "agent" | "shell" | undefined,
        workingDirectory: optionalString(args.workingDirectory),
        role: optionalString(args.role),
        notes: optionalString(args.notes),
      });
      if (before?.kind === "agent" && (before.label !== entry.label || entry.kind !== "agent")) dropMemberToken(project.id, before.label, store.home);
      if (entry.kind === "agent") ensureMemberToken(project.id, entry.label, store.home);
      try {
        await new SessionManager().setSessionName(sessionId, `${project.name} · ${entry.label}`);
      } catch {
        // Naming the pane is cosmetic; keep the registration even if it fails.
      }
      return text(`Added session ${sessionId} to project ${project.id} as "${entry.label}".`);
    }
    case "remove_session_from_project": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const store = new ProjectStore();
      const projectId = String(args.projectId ?? "");
      const leaving = store.get(projectId)?.sessions.find(s => s.sessionId === sessionId);
      const removed = store.removeSession(projectId, sessionId);
      if (removed && leaving?.kind === "agent") dropMemberToken(projectId, leaving.label, store.home);
      return text(removed ? `Removed session ${sessionId} from project ${args.projectId}.` : `Session ${sessionId} was not in project ${args.projectId}.`);
    }
    case "delete_project": {
      const args = request.params.arguments ?? {};
      const store = new ProjectStore();
      const project = store.requireProject(String(args.projectId ?? ""));
      let closed = 0;
      if (args.closeSessions === true) {
        const manager = new SessionManager();
        const live = new Set((await manager.listSessions()).map(s => s.sessionId));
        const open = project.sessions.map(s => s.sessionId).filter(id => live.has(id));
        if (open.length) {
          const results = await manager.closeSessions(open);
          store.forgetAgentPanes(results.filter(r => r.ok).map(r => r.sessionId));
          const failed = results.filter(r => !r.ok);
          closed = results.length - failed.length;
          if (failed.length) {
            return text(`Closed ${closed} pane(s), but ${failed.length} could not be closed, so project ${project.id} was kept.\n${JSON.stringify(failed)}`);
          }
        }
      }
      const { archivedTo } = store.delete(project.id);
      return text(`Deleted project ${project.id}.${closed ? ` Closed ${closed} pane(s).` : ""}${archivedTo ? ` Its files, tokens included, were moved to ${archivedTo}.` : ""}`);
    }
    case "relaunch_agent": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const result = await new AgentLauncher().relaunch({
        sessionId,
        projectId: optionalString(args.projectId),
        model: optionalString(args.model),
        extraArgs: optionalString(args.extraArgs),
        command: optionalString(args.command),
        workingDirectory: optionalString(args.workingDirectory),
        promptFile: optionalString(args.promptFile),
        label: optionalString(args.label),
        role: optionalString(args.role),
        skills: parseSkills(args.skills),
      });
      const head = `${result.quitPrevious ? "Quit the old agent and restarted" : "Started"} "${result.label}" in session ${sessionId}.${result.removedAgentSessionId ? ` Deleted its old opencode session ${result.removedAgentSessionId}, which never got a reply.` : ""}`;
      const details = `${result.model ? `\nModel: ${result.model}` : ""}${result.warning ? `\nWarning: ${result.warning}` : ""}${result.briefPath ? `\nBrief: ${result.briefPath}` : ""}`;
      if (result.problem) return text(`${head} But it can't work (${result.problem.state}): ${result.problem.reason}${details}`);
      return text(`${head}${details}${result.briefDelivery ? "\nThe brief is typed in once the agent's input box is ready." : ""} Watch it with wait_for_sessions or watch_project.`);
    }
    case "set_agent_model": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const when = optionalString(args.when);
      if (when !== undefined && when !== "now" && when !== "after-task" && when !== "cancel") throw new Error('when must be "now", "after-task" or "cancel"');
      if (when === "cancel") {
        const cancelled = cancelScheduledSwitch(sessionId);
        return text(cancelled
          ? `Cancelled the pending switch of ${cancelled.label ? `"${cancelled.label}" (${sessionId})` : sessionId} to ${cancelled.model}.`
          : `No switch is pending for ${sessionId}.`);
      }
      const r = await new ModelSwitcher().setModel({ sessionId, model: String(args.model ?? ""), when: when as "now" | "after-task" | undefined });
      const who = r.label ? `"${r.label}" (${sessionId})` : sessionId;
      return text(`${r.scheduled ? `Will switch ${who} to ${r.model} once its current task is finished.` : `Switched ${who} to ${r.model}${r.ui === "claude" ? " (typed /model; read the pane to confirm)" : ""}.`}${r.warning ? `\nWarning: ${r.warning}` : ""}`);
    }
    case "launch_agent": {
      const args = request.params.arguments ?? {};
      const sessionId = normalizeSessionId(args.sessionId);
      if (!sessionId) throw new Error("sessionId is required");
      const result = await new AgentLauncher().launch(toLaunchOptions(args));
      if (result.problem) {
        return text(`Agent "${result.label}" started in session ${sessionId} but can't work (${result.problem.state}): ${result.problem.reason}${result.briefPath ? `\nBrief: ${result.briefPath}` : ""}${result.projectSession ? `\nRegistered in project ${args.projectId}.` : ""}`);
      }
      return text(`Started agent "${result.label}" in session ${sessionId}.${result.model ? `\nModel: ${result.model}` : ""}${result.warning ? `\nWarning: ${result.warning}` : ""}${result.briefPath ? `\nBrief: ${result.briefPath}` : ""}${result.projectSession ? `\nRegistered in project ${args.projectId}.` : ""}\nIt may take a few seconds to start (and may stop at a trust or permission prompt).${result.briefDelivery ? " The brief is typed in automatically once the agent's input box is ready, i.e. after any trust or permission prompt is answered." : ""} Check it with read_terminal_output.`);
    }
    default:
      throw new Error("Unknown tool");
  }
}

/** Drops the tokens of the agent members whose panes were closed. */
function dropTokensOfPanes(store: ProjectStore, paneIds: string[]): void {
  const gone = new Set(paneIds);
  for (const project of store.list()) {
    for (const s of project.sessions) if (s.kind === "agent" && gone.has(s.sessionId)) dropMemberToken(project.id, s.label, store.home);
  }
}

/**
 * The orchestrator's pane for a new project. A server that runs inside the
 * caller's pane (Claude Code) knows it from its environment, and a claim
 * can't override that. A shared server (opencode) uses the pane the caller
 * passes, once checked, or its own lookup; only a certain answer is saved as
 * the caller's, so a wrong guess isn't kept.
 */
async function orchestratorFor(claimedRaw?: string): Promise<{ pane?: string; agentSessionId?: string; note?: string }> {
  const claimed = paneFromItermSessionId(claimedRaw);
  if (claimedRaw !== undefined && !claimed) throw new Error(`orchestratorSessionId is not a pane id: ${claimedRaw}`);
  const agentSessionId = callerAgentSessionId();
  const resolved = ownSessionId();

  if (!agentSessionId) {
    const ignored = claimed && resolved && claimed !== resolved
      ? `orchestratorSessionId ${claimed} was ignored: this server runs in pane ${resolved}, which is yours.`
      : undefined;
    return { pane: resolved, note: ignored };
  }

  if (claimed) {
    const problem = await checkClaimedPane(agentSessionId, claimed);
    if (problem) throw new Error(`Can't record ${claimed} as your pane: ${problem}. Check it with \`echo $ITERM_SESSION_ID\`.`);
    return { pane: claimed, agentSessionId };
  }
  const source = callerSource();
  if (resolved && (source === 'registry' || source === 'title')) return { pane: resolved, agentSessionId };
  return {
    pane: resolved,
    note: resolved
      ? `Your pane (${resolved}) was guessed from the focused pane and may be wrong. Pass orchestratorSessionId (run \`echo $ITERM_SESSION_ID\`) to be sure.`
      : `The server could not tell which pane is yours, so the project has no orchestrator pane. Pass orchestratorSessionId (run \`echo $ITERM_SESSION_ID\`).`,
  };
}

/** Runs the call as its caller: under opencode, each call can come from a different session and pane. */
async function asCaller<T>(request: { params: { _meta?: unknown } }, fn: () => Promise<T>): Promise<T> {
  const agentSessionId = opencodeSessionIdOf(request.params._meta);
  if (!agentSessionId) return fn();
  const { pane, source } = await resolveOpencodeCaller(agentSessionId);
  return withCaller({ pane, agentSessionId, source }, fn);
}

const callTool = async (request: CallToolRequest): Promise<CallToolResult> => {
  const started = Date.now();
  if (process.env.ITERM_MCP_DRY_RUN) {
    const result = text(`Dry run: ${request.params.name} was not executed. Stop here and say which tool you would have used and why.`);
    traceToolCall(request.params.name, request.params.arguments, started, result);
    return result;
  }
  const spawns: SpawnCounts = {};
  try {
    const result = await countSpawns(() => asCaller(request, () => handleToolCall(request)), spawns);
    traceToolCall(request.params.name, request.params.arguments, started, result, undefined, spawns);
    return result;
  } catch (error) {
    traceToolCall(request.params.name, request.params.arguments, started, undefined, error, spawns);
    throw error;
  }
};

/** Shared by every connection of this process: one monitor and one set of open streams. */
const eventHub = new EventHub();

/**
 * One server per connection. serveStdio picks the protocol era from the
 * client's opening: Claude Code opens with initialize (2025 era), opencode
 * with server/discover (2026-07-28), which it needs for MCP events. All
 * connections share the one eventHub.
 */
function createServer(): Server {
  const server = new Server(
    { name: "iterm-mcp", version: packageVersion() },
    {
      capabilities: { tools: {} },
      ...(process.env.ITERM_MCP_NO_INSTRUCTIONS ? {} : { instructions: SERVER_INSTRUCTIONS }),
    }
  );
  server.setRequestHandler("tools/list", listTools);
  server.setRequestHandler("tools/call", callTool);
  registerEvents(server, eventHub);
  return server;
}

serveStdio(createServer, { onerror: (error) => console.error("iterm-mcp:", error.message) });
