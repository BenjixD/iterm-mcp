// Handlers for creating, describing and deleting projects and for their members.
import { join } from 'node:path';
import { callerAgentSessionId, callerSessionId, callerSource, paneFromItermSessionId, SessionManager, TerminalReader } from '../../terminal/index.js';
import { checkClaimedPane, nameOrchestrator, scheduledSwitches } from '../../agents/index.js';
import { grantedServices, parseRoleKind, type Project, ProjectStore, resolveRoleKind, workerSessionName } from '../../projects/index.js';
import { projectView, tidyPaneText } from "../replies.js";
import { dropMemberToken, ensureMemberToken } from '../../auth/index.js';
import { buildCharter, loadTemplate, markCharterMember } from '../../teams/index.js';
import { requireSessionId } from "./args.js";
import { cleanupWorktrees } from "./panes.js";
import { optionalString, ORCHESTRATOR_LABEL, writeFileAtomic } from '../../shared/index.js';
import { Handler, text, toolError } from "./shared.js";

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
      outputs = await TerminalReader.callMany(liveIds);
    } catch (error) {
      outputError = (toolError(error) as Error).message;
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
  const resolved = callerSessionId();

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

/** Which team members `launch_agents` starts now and which wait. */
function teamNote(project: Project): string {
  const charter = project.charter!;
  const ids = (start: "now" | "on-demand") => charter.members.filter(m => m.start === start).map(m => m.id).join(", ");
  const drafts = charter.members.some(m => m.kind === "communicator") && grantedServices(charter.destinations).length === 0
    ? " The communicator has no approved destinations, so it only drafts and posts nothing."
    : "";
  return ` Team ${charter.template}: launch_agents member: ${ids("now")}${ids("on-demand") ? `; on demand: ${ids("on-demand")}` : ""}.${drafts}`;
}

export const createProject: Handler = async (args) => {
  const teamName = optionalString(args.team);
  const team = teamName ? loadTemplate(teamName) : undefined;
  const orchestrator = await orchestratorFor(optionalString(args.orchestratorSessionId));
  const projects = new ProjectStore();
  const project = projects.create({
    name: String(args.name ?? ""),
    description: optionalString(args.description),
    designDoc: optionalString(args.designDoc),
    context: optionalString(args.context),
    orchestratorSessionId: orchestrator.pane,
    orchestratorAgentSessionId: orchestrator.agentSessionId,
    ...(team ? { charter: buildCharter(team.template, team.base) } : {}),
  });
  if (team) writeFileAtomic(join(projects.projectDir(project.id), 'template.md'), team.text);
  ensureMemberToken(project.id, ORCHESTRATOR_LABEL, projects.home);
  const named = await nameOrchestrator(project, projects);
  const claudeNote = named?.pane && !named.session && !orchestrator.agentSessionId ? `\nYour pane is named "${named.name}". Claude Code's session name can't be set from outside: the user can /rename it to match.` : "";
  return text(`Created project "${project.name}" with id ${project.id}. Team file: ${projects.teamFilePath(project.id)}.${team ? teamNote(project) : ""}${orchestrator.note ? `\n${orchestrator.note}` : ""}${claudeNote}`);
};

export const setProjectContext: Handler = async (args) => {
  const store = new ProjectStore();
  const project = store.setContext(String(args.projectId ?? ""), String(args.context ?? ""));
  return text(`Updated the context for project ${project.id}. Team file: ${store.teamFilePath(project.id)}.`);
};

export const listProjects: Handler = async () => {
  const projects = new ProjectStore().list().map(p => ({
    id: p.id,
    name: p.name,
    description: p.description,
    designDoc: p.designDoc,
    sessionCount: p.sessions.length,
  }));
  return text(projects.length ? JSON.stringify(projects) : "No projects yet. Use create_project to make one.");
};

export const getProject: Handler = async (args) => {
  const store = new ProjectStore();
  const project = store.requireProject(String(args.projectId ?? ""));
  const outputLines = Math.max(0, Math.min(200, Number(args.outputLines) || 0));
  const described = await describeProject(project, outputLines);
  const ids = new Set(project.sessions.map(s => s.sessionId));
  const pending = scheduledSwitches().filter(s => ids.has(s.sessionId));
  return text(JSON.stringify({ ...described, ...(pending.length ? { scheduledModelSwitches: pending } : {}), teamFile: store.teamFilePath(project.id) }));
};

export const addMemberToProject: Handler = async (args) => {
  const store = new ProjectStore();
  const project = store.requireProject(String(args.projectId ?? ""));
  const sessionId = requireSessionId(args);
  const kind = optionalString(args.kind);
  if (kind !== undefined && kind !== "agent" && kind !== "shell") {
    throw new Error('kind must be "agent" or "shell"');
  }
  const before = project.sessions.find(s => s.sessionId === sessionId);
  const label = String(args.label ?? "");
  const role = optionalString(args.role);
  const explicitKind = parseRoleKind(optionalString(args.roleKind));
  const becomesAgent = (kind ?? before?.kind) === "agent";
  const entry = store.addMember(project.id, {
    sessionId,
    label,
    kind: kind as "agent" | "shell" | undefined,
    workingDirectory: optionalString(args.workingDirectory),
    role,
    ...(becomesAgent ? { roleKind: resolveRoleKind(explicitKind ?? before?.roleKind, label, role ?? before?.role) } : {}),
    notes: optionalString(args.notes),
  });
  if (before?.kind === "agent" && (before.label !== entry.label || entry.kind !== "agent")) dropMemberToken(project.id, before.label, store.home);
  if (entry.kind === "agent") {
    ensureMemberToken(project.id, entry.label, store.home);
    markCharterMember(project.id, entry.label, "active", store, undefined, entry);
  }
  try {
    const name = entry.kind === "agent" ? workerSessionName({ kind: entry.roleKind, label: entry.label, projectName: project.name }) : `${project.name} · ${entry.label}`;
    await new SessionManager().renamePane(sessionId, name);
  } catch {
    // Naming the pane is cosmetic; keep the registration even if it fails.
  }
  return text(`Added session ${sessionId} to project ${project.id} as "${entry.label}".`);
};

export const removeMemberFromProject: Handler = async (args) => {
  const sessionId = requireSessionId(args);
  const store = new ProjectStore();
  const projectId = String(args.projectId ?? "");
  const leaving = store.get(projectId)?.sessions.find(s => s.sessionId === sessionId);
  const removed = store.removeMember(projectId, sessionId);
  if (removed && leaving?.kind === "agent") {
    dropMemberToken(projectId, leaving.label, store.home);
    markCharterMember(projectId, leaving.label, "retired", store);
  }
  return text(removed ? `Removed session ${sessionId} from project ${args.projectId}.` : `Session ${sessionId} was not in project ${args.projectId}.`);
};

export const deleteProject: Handler = async (args) => {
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
  const worktrees = args.closeSessions === true ? await cleanupWorktrees(project.sessions) : [];
  const { archivedTo } = store.delete(project.id);
  return text(`Deleted project ${project.id}.${closed ? ` Closed ${closed} pane(s).` : ""}${archivedTo ? ` Its files, tokens included, were moved to ${archivedTo}.` : ""}${worktrees.length ? `\nworktrees: ${JSON.stringify(worktrees)}` : ""}`);
};
