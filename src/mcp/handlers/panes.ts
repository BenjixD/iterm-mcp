// Handler helpers that look at live panes and the project registry together: which panes hold agents, which show the wrong tab, which were closed.
import { checkOpencodeTab, type TabCheck } from "../../agents/opencodeCaller.js";
import { dropMemberToken } from "../../auth/memberTokens.js";
import ProjectStore from "../../projects/ProjectStore.js";
import SessionManager from "../../terminal/SessionManager.js";
import type { WaitResult } from "../../terminal/PaneWaiter.js";

/** The panes registered as agents in any project: checked for an agent that has quit. */
export function agentPaneIds(store = new ProjectStore()): string[] {
  return store.list().flatMap(project => project.sessions.filter(s => s.kind === "agent").map(s => s.sessionId));
}

/** Each pane to the opencode session its agent was launched on. */
function launchedSessionByPane(store: ProjectStore): Map<string, string> {
  const launchedOn = new Map<string, string>();
  for (const record of store.agents()) launchedOn.set(record.sessionId, record.agentSessionId);
  for (const project of store.list()) {
    for (const session of project.sessions) if (session.agentSessionId) launchedOn.set(session.sessionId, session.agentSessionId);
  }
  return launchedOn;
}

function wrongTabReason(tab: TabCheck): string {
  const stillWorking = tab.running ? ", which is still working" : "";
  return `This pane shows another opencode session ("${tab.showing}"), not the one its agent was launched on ("${tab.launched}")${stillWorking}, so the state and output here are of the wrong session. Ask the user to switch that pane back to the "${tab.launched}" tab.`;
}

/**
 * Flags opencode panes that show another session (tab) than the one their
 * agent was launched on, e.g. a stale tab from a failed launch: their screen
 * state is of the wrong session. Uses opencode's own view of the launched
 * session where it can.
 */
export async function markOtherTabs(results: WaitResult[]): Promise<void> {
  const launchedOn = launchedSessionByPane(new ProjectStore());
  const candidates = results.filter(r => r.ui === "opencode" && launchedOn.has(r.sessionId) && !r.error);
  if (candidates.length === 0) return;
  const paneNames = new Map((await new SessionManager().listSessions().catch(() => [])).map(s => [s.sessionId, s.name]));
  await Promise.all(candidates.map(async result => {
    const paneName = paneNames.get(result.sessionId);
    if (!paneName) return;
    const tab = await checkOpencodeTab(paneName, launchedOn.get(result.sessionId)!).catch(() => undefined);
    if (!tab) return;
    result.otherTab = tab;
    if (tab.running) result.state = "working";
    result.reason = wrongTabReason(tab);
  }));
}

/** Forgets the agent records and the A2A tokens of panes that were closed. */
export function forgetClosedPanes(paneIds: string[]): void {
  const store = new ProjectStore();
  store.forgetAgentPanes(paneIds);
  const closed = new Set(paneIds);
  for (const project of store.list()) {
    for (const session of project.sessions) {
      if (session.kind === "agent" && closed.has(session.sessionId)) dropMemberToken(project.id, session.label, store.home);
    }
  }
}
