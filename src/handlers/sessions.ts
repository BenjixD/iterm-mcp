import SessionManager from "../SessionManager.js";
import { WorkerLayout } from "../Layout.js";
import { normalizeSessionId, ownSessionId } from "../ItermScript.js";
import ProjectStore from "../ProjectStore.js";
import { paneRow } from "../Replies.js";
import { Handler, dropTokensOfPanes, optionalString, text, toCreateOptions } from "./shared.js";

export const createSession: Handler = async (args) => {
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
};

export const listSessions: Handler = async (args) => {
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
};

export const closeSession: Handler = async (args) => {
  const sessionId = normalizeSessionId(args.sessionId);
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
  new ProjectStore().forgetAgentPanes(results.filter(r => r.ok).map(r => r.sessionId));
  dropTokensOfPanes(new ProjectStore(), results.filter(r => r.ok).map(r => r.sessionId));
  const ok = results.filter(r => r.ok).length;
  const notable = results.filter(r => !r.ok || r.alreadyClosed);
  return text(`Closed ${ok} of ${results.length} session(s).${notable.length ? `\n${JSON.stringify(notable)}` : ""}`);
};
