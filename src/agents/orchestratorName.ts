// Names an orchestrator's pane and agent session "Orchestrator: <project>".
import { orchestratorSessionName, type Project, type ProjectStore } from '../projects/index.js';
import { SessionManager } from '../terminal/index.js';
import { renameOpencodeSession } from './opencodeApi.js';

/** What naming needs from iTerm and opencode; replaceable in tests. */
export interface OrchestratorNaming {
  renamePane: (sessionId: string, title: string) => Promise<void>;
  renameSession: (agentSessionId: string, title: string) => Promise<void>;
}

const defaults: OrchestratorNaming = {
  renamePane: (sessionId, title) => new SessionManager().renamePane(sessionId, title),
  renameSession: renameOpencodeSession,
};

export interface OrchestratorNamed {
  name: string;
  pane: boolean;
  session: boolean;
}

/**
 * Renames the project's orchestrator once: its iTerm pane, and its opencode
 * session (the title opencode shows in the tab). Claude Code's own session
 * name can't be set from outside, so a Claude orchestrator gets the pane only.
 * Does nothing once it has fully worked, so a name the user chose later stays.
 * Never throws: naming is cosmetic. Returns what was renamed, or undefined if nothing was tried.
 */
export async function nameOrchestrator(project: Project, store: ProjectStore, naming: OrchestratorNaming = defaults): Promise<OrchestratorNamed | undefined> {
  if (project.orchestratorNamed) return undefined;
  const name = orchestratorSessionName(project.name);
  const [pane, session] = await Promise.all([
    project.orchestratorSessionId ? naming.renamePane(project.orchestratorSessionId, name).then(() => true, () => false) : false,
    project.orchestratorAgentSessionId ? naming.renameSession(project.orchestratorAgentSessionId, name).then(() => true, () => false) : false,
  ]);
  if (!pane && !session) return undefined;
  // Recorded only when everything that could be renamed was; otherwise it is tried again next time.
  const complete = (pane || !project.orchestratorSessionId) && (session || !project.orchestratorAgentSessionId);
  if (complete) {
    try {
      store.markOrchestratorNamed(project.id);
    } catch {
      // Cosmetic.
    }
  }
  return { name, pane, session };
}
