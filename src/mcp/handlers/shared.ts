import type { CallToolResult } from "@modelcontextprotocol/server";
import { normalizeSessionId } from "../../terminal/ItermScript.js";
import { checkOpencodeTab } from "../../agents/OpencodeCaller.js";
import ProjectStore from "../../projects/ProjectStore.js";
import SessionManager from "../../terminal/SessionManager.js";
import { parseSkills } from "../../projects/agentCard.js";
import { WaitResult } from "../../terminal/SessionIO.js";
import { dropMemberToken } from "../../auth/members.js";

/** The arguments of a tool call (`request.params.arguments`, or {}). */
export type Args = Record<string, any>;

/** One tool: its arguments in, its reply out. Errors are thrown; callTool wraps them. */
export type Handler = (args: Args) => Promise<CallToolResult>;

export const optionalString = (value: unknown): string | undefined =>
  value === undefined || value === null || String(value).trim() === "" ? undefined : String(value);

export const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });

/** The pane a tool names in `sessionId`; throws when it is missing. */
export function requireSessionId(args: Args): string {
  const sessionId = normalizeSessionId(args.sessionId);
  if (!sessionId) throw new Error("sessionId is required");
  return sessionId;
}

type PaneLayout = "auto" | "side" | "bottom" | "window";

export function parseLayout(value: unknown): PaneLayout | undefined {
  const layout = optionalString(value);
  if (layout && !["auto", "side", "bottom", "window"].includes(layout)) throw new Error('layout must be "auto", "side", "bottom" or "window"');
  return layout as PaneLayout | undefined;
}

export const clamp = (v: unknown, def: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Number(v) || def));

/** The panes registered as agents in any project: checked for an agent that has quit. */
export function agentPaneIds(store = new ProjectStore()): string[] {
  return store.list().flatMap(p => p.sessions.filter(s => s.kind === "agent").map(s => s.sessionId));
}

/**
 * Flags opencode panes that show another session (tab) than the one their
 * agent was launched on, e.g. a stale tab from a failed launch: their screen
 * state is of the wrong session. Uses opencode's own view of the launched
 * session where it can.
 */
export async function markOtherTabs(results: WaitResult[]): Promise<void> {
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

export const toCreateOptions = (a: any) => ({
  location: a?.location === undefined ? undefined : (String(a.location) as "current" | "window" | "tab"),
  rows: a?.rows === undefined ? undefined : Number(a.rows),
  columns: a?.columns === undefined ? undefined : Number(a.columns),
  profile: a?.profile === undefined ? undefined : String(a.profile),
  sessionId: normalizeSessionId(a?.sessionId),
});

export const toLaunchOptions = (a: any) => ({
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

/** Forgets the agent records and the A2A tokens of panes that were closed. */
export function forgetClosedPanes(paneIds: string[]): void {
  const store = new ProjectStore();
  store.forgetAgentPanes(paneIds);
  const gone = new Set(paneIds);
  for (const project of store.list()) {
    for (const s of project.sessions) if (s.kind === "agent" && gone.has(s.sessionId)) dropMemberToken(project.id, s.label, store.home);
  }
}
