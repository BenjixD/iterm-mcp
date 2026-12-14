// Handlers that create, list and close iTerm panes.
import { normalizeSessionId, PaneGroups, SessionManager, validateGroup } from '../../terminal/index.js';
import { ProjectStore } from '../../projects/index.js';
import { paneRow } from "../replies.js";
import { parseLayout, requireSessionId, toCreateOptions } from "./args.js";
import { optionalString } from '../../shared/index.js';
import { orchestratorPane, ownPane } from "./orchestratorPane.js";
import { cleanupWorktrees, forgetClosedPanes, membersInPanes, planningNote, workerPaneSettings } from "./panes.js";
import { Args, Handler, text } from "./shared.js";

/** The `group` of a call, checked before anything is opened. */
const groupOf = (args: Args) => {
  const group = optionalString(args.group);
  return group === undefined ? undefined : validateGroup(group);
};

/** Puts the new panes in the group the call named, if any. */
async function joinGroup(group: string | undefined, sessionIds: string[]): Promise<void> {
  if (!group) return;
  await new PaneGroups().tag(sessionIds, group).catch(error => {
    throw new Error(`Opened ${sessionIds.join(", ")} but could not put them in group "${group}": ${(error as Error).message}`);
  });
}

export const createSession: Handler = async (args) => {
  const manager = new SessionManager();
  const group = groupOf(args);
  if (args.workers !== undefined) {
    const addTo = normalizeSessionId(args.addTo);
    const orchestrator = addTo ? { pane: undefined, note: undefined } : await orchestratorPane(normalizeSessionId(args.sessionId));
    const r = await manager.createWorkerPanes({ workers: Number(args.workers), layout: parseLayout(args.layout), sessionId: orchestrator.pane, addTo, profile: optionalString(args.profile), ...workerPaneSettings() });
    await joinGroup(group, r.workers.map(w => w.sessionId));
    const where = r.addedTo
      ? `next to worker pane ${r.addedTo}, in the same group, in the same tab`
      : r.layout === "window"
      ? `in a new window${r.reason ? `: ${r.reason}` : ""}`
      : `${r.layout === "side" ? "to the right of" : "below"} your pane (${r.orchestratorSessionId}), which keeps the larger part; never launch an agent or type into it`;
    return text(`Opened ${r.workers.length} worker pane(s) ${where}. ${planningNote(r.measured, orchestrator.note)}Workers in order (size is columns x rows):${r.readable ? "" : " Warning: the panes are smaller than 80x12 and may be hard to read; consider fewer workers."}\n${JSON.stringify(r.workers.map(w => ({ sessionId: w.sessionId, size: w.size })))}`);
  }
  const result = await manager.createSession(toCreateOptions(args));
  await joinGroup(group, result.sessions.filter(s => !s.isOriginal).map(s => s.sessionId));
  const fallback = result.splitTarget === "focused" ? ` Note: ${result.fallbackReason}` : "";
  const where = result.location === "current"
    ? `Split the original pane (session ${result.sessions[0].sessionId}, kept at row 0, column 0) into a ${result.rows}x${result.columns} grid in window ${result.windowId}. The original pane is still active; if it is your own pane, do not launch agents or type into it.${fallback}`
    : `Created a new ${result.location} (window id ${result.windowId}) with a ${result.rows}x${result.columns} grid. The top-left pane is now active.`;
  return text(`${where}\n${JSON.stringify(result.sessions)}`);
};

export const listSessions: Handler = async (args) => {
  const filter = optionalString(args.projectId);
  const group = groupOf(args);
  const store = new ProjectStore();
  if (filter) store.requireProject(filter);
  const owner = new Map<string, { projectId: string; label: string }>();
  for (const p of store.list()) {
    for (const s of p.sessions) owner.set(s.sessionId, { projectId: p.id, label: s.label });
  }
  const self = ownPane();
  const manager = new SessionManager();
  const sessions = (await manager.listSessions({ groups: group !== undefined }))
    .filter(s => group === undefined || s.group === group)
    .map(s => ({ ...paneRow(s), ...(owner.get(s.sessionId) ?? {}), ...(s.sessionId === self.pane ? { isSelf: true, ...(self.guessed ? { selfGuessed: true } : {}) } : {}) }))
    .filter(s => !filter || (s as { projectId?: string }).projectId === filter);
  const warn = manager.lastListErrors.length
    ? `\nSome panes could not be read: ${manager.lastListErrors.join("; ")}`
    : "";
  return text(JSON.stringify(sessions) + warn);
};

export const closeSession: Handler = async (args) => {
  const sessionId = requireSessionId(args);
  await new SessionManager().closeSession(sessionId);
  forgetClosedPanes([sessionId]);
  const worktrees = await cleanupWorktrees(membersInPanes([sessionId]));
  return text(`Closed.${worktrees.length ? `\nworktrees: ${JSON.stringify(worktrees)}` : ""}`);
};

export const createSessions: Handler = async (args) => {
  const layouts = Array.isArray(args.layouts) ? args.layouts.map(toCreateOptions) : [];
  const results = await new SessionManager().createSessions(layouts);
  const ok = results.filter(r => r.ok).length;
  return text(`Created ${ok} of ${results.length} layout(s). An isOriginal pane is pre-existing; if it is your own, don't launch agents or type into it.\n${JSON.stringify(results)}`);
};

export const closeSessions: Handler = async (args) => {
  const ids = Array.isArray(args.sessionIds) ? args.sessionIds.map((v: unknown) => normalizeSessionId(v) ?? "") : [];
  const results = await new SessionManager().closeSessions(ids);
  const closed = results.filter(r => r.ok);
  forgetClosedPanes(closed.map(r => r.sessionId));
  const notable = results.filter(r => !r.ok || r.alreadyClosed);
  const worktrees = await cleanupWorktrees(membersInPanes(closed.map(r => r.sessionId)));
  return text(`Closed ${closed.length} of ${results.length} session(s).${notable.length ? `\n${JSON.stringify(notable)}` : ""}${worktrees.length ? `\nworktrees: ${JSON.stringify(worktrees)}` : ""}`);
};

export const createWindow: Handler = async (args) => {
  const group = groupOf(args);
  const { windowId, sessionId } = await new SessionManager().createWindow(optionalString(args.profile));
  await joinGroup(group, group ? [sessionId] : []);
  return text(JSON.stringify({ windowId, sessionId, ...(group ? { group } : {}) }));
};

export const closeWindow: Handler = async (args) => {
  const windowId = optionalString(args.windowId);
  const group = groupOf(args);
  if ((windowId === undefined) === (group === undefined)) throw new Error("Pass windowId or group, not both");
  const result = windowId !== undefined
    ? await new PaneGroups().closeWindow(windowId)
    : await new PaneGroups().closeGroup(group!);
  forgetClosedPanes(result.sessions);
  const worktrees = await cleanupWorktrees(membersInPanes(result.sessions));
  return text(`${JSON.stringify(result)}${worktrees.length ? `\nworktrees: ${JSON.stringify(worktrees)}` : ""}`);
};
