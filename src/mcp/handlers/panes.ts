// Handler helpers that combine live panes with the project registry: agent panes, wrong opencode tabs, closed panes.
import { checkOpencodeTab, type TabCheck } from '../../agents/index.js';
import { dropMemberToken } from '../../auth/index.js';
import { type Member, ProjectStore, workersOf } from '../../projects/index.js';
import { cleanupWorktree, type WorktreeReport } from '../../worktrees/index.js';
import { DEFAULT_LAYOUT_LIMITS, type LayoutLimits, SessionManager, type WaitResult } from '../../terminal/index.js';

/** The panes of every project's workers, to check whether an agent has quit. */
export function sessionIdsOfAgents(store = new ProjectStore()): string[] {
  return store.list().flatMap(project => workersOf(project).map(worker => worker.sessionId));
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
  const paneTitles = new Map((await new SessionManager().listSessions().catch(() => [])).map(s => [s.sessionId, s.name]));
  await Promise.all(candidates.map(async result => {
    const paneTitle = paneTitles.get(result.sessionId);
    if (!paneTitle) return;
    const tab = await checkOpencodeTab(paneTitle, launchedOn.get(result.sessionId)!).catch(() => undefined);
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
    for (const worker of workersOf(project)) {
      if (closed.has(worker.sessionId)) dropMemberToken(project.id, worker.label, store.home);
    }
  }
}

/** Removes the worktrees of members whose agent is gone (kept, with the reason, unless clean and pushed); one report each. */
export async function cleanupWorktrees(members: Member[]): Promise<WorktreeReport[]> {
  const reports = await Promise.all(members.filter(member => member.worktree).map(member => cleanupWorktree(member)));
  return reports.filter((report): report is WorktreeReport => Boolean(report));
}

/** The project members in these panes. */
export function membersInPanes(paneIds: string[], store = new ProjectStore()): Member[] {
  const gone = new Set(paneIds);
  return store.list().flatMap(project => project.sessions.filter(member => gone.has(member.sessionId)));
}

/** A positive integer from an environment variable, else the default. */
function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && Number.isInteger(n) && n > 0 ? n : fallback;
}

/** When a tab is too cluttered to split further: ITERM_MCP_MAX_WORKERS_PER_TAB (6), ITERM_MCP_MIN_WORKER_COLUMNS (60) and _ROWS (10). */
export function layoutLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): LayoutLimits {
  return {
    maxWorkersPerTab: positiveInt(env.ITERM_MCP_MAX_WORKERS_PER_TAB, DEFAULT_LAYOUT_LIMITS.maxWorkersPerTab),
    minWorkerColumns: positiveInt(env.ITERM_MCP_MIN_WORKER_COLUMNS, DEFAULT_LAYOUT_LIMITS.minWorkerColumns),
    minWorkerRows: positiveInt(env.ITERM_MCP_MIN_WORKER_ROWS, DEFAULT_LAYOUT_LIMITS.minWorkerRows),
  };
}

/** What createWorkerPanes needs to keep workers in the orchestrator's tab: the clutter limits and which panes already hold workers. */
export function workerPaneSettings(store = new ProjectStore()): { limits: LayoutLimits; workerPanes: string[] } {
  const members = store.list().flatMap(project => project.sessions.filter(member => member.kind !== 'remote').map(member => member.sessionId));
  return { limits: layoutLimitsFromEnv(), workerPanes: [...members, ...store.agents().map(record => record.sessionId)] };
}

/** Which pane a layout was planned against and how big it was, so a wrong pane shows; empty if none was measured. */
export function planningNote(measured: { sessionId: string; columns: number; rows: number } | undefined, note?: string): string {
  if (!measured) return '';
  return `Planned against your pane ${measured.sessionId} (${measured.columns}x${measured.rows}).${note ? ` ${note}` : ''} `;
}
