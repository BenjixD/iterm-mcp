// Reads and checks the arguments of tool calls. Knows nothing about panes or projects beyond their ids.
import { normalizeSessionId } from "../../terminal/ItermScript.js";
import { parseSkills } from "../../projects/agentCard.js";
import type { Args } from "./shared.js";

type PaneLayout = "auto" | "side" | "bottom" | "window";

/** A non-blank string argument, or undefined. */
export const optionalString = (value: unknown): string | undefined =>
  value === undefined || value === null || String(value).trim() === "" ? undefined : String(value);

/** A number argument limited to [min, max]; `fallback` when it is missing or not a number. */
export const clamp = (value: unknown, fallback: number, min: number, max: number) =>
  Math.max(min, Math.min(max, Number(value) || fallback));

/** The pane a tool names in `sessionId`; throws when it is missing. */
export function requireSessionId(args: Args): string {
  const sessionId = normalizeSessionId(args.sessionId);
  if (!sessionId) throw new Error("sessionId is required");
  return sessionId;
}

export function parseLayout(value: unknown): PaneLayout | undefined {
  const layout = optionalString(value);
  if (layout && !["auto", "side", "bottom", "window"].includes(layout)) throw new Error('layout must be "auto", "side", "bottom" or "window"');
  return layout as PaneLayout | undefined;
}

/** The options of create_session, or of one entry of create_sessions. */
export const toCreateOptions = (args: any) => ({
  location: args?.location === undefined ? undefined : (String(args.location) as "current" | "window" | "tab"),
  rows: args?.rows === undefined ? undefined : Number(args.rows),
  columns: args?.columns === undefined ? undefined : Number(args.columns),
  profile: args?.profile === undefined ? undefined : String(args.profile),
  sessionId: normalizeSessionId(args?.sessionId),
});

/** The options of launch_agent, or of one entry of launch_agents. */
export const toLaunchOptions = (args: any) => ({
  sessionId: normalizeSessionId(args?.sessionId) ?? "",
  workingDirectory: String(args?.workingDirectory ?? ""),
  prompt: optionalString(args?.prompt),
  promptFile: optionalString(args?.promptFile),
  label: optionalString(args?.label),
  role: optionalString(args?.role),
  skills: parseSkills(args?.skills),
  projectId: optionalString(args?.projectId),
  extraArgs: optionalString(args?.extraArgs),
  model: optionalString(args?.model),
  command: optionalString(args?.command),
});
