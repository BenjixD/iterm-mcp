import type { Project, ProjectSession } from './ProjectStore.js';

/**
 * get_project's view of a project: who is in it and whether their panes are
 * open. What the model can get elsewhere (the team context and each member's
 * skills are in the team file, window and tab in list_sessions) or never
 * needs (bookkeeping ids and timestamps) is left out, and `alive` appears
 * only when it is false.
 */
export function projectView(project: Project, sessions: Array<ProjectSession & { alive: boolean; recentOutput?: string; looksScrolled?: boolean }>) {
  const { context, orchestratorAgentSessionId, sessions: _all, ...head } = project;
  return {
    ...head,
    sessions: sessions.map(({ addedAt, agentSessionId, briefPath, skills, alive, ...s }) => ({
      ...s,
      ...(alive ? {} : { alive: false }),
    })),
  };
}

/** A list_sessions row: `isCurrent` only when true. */
export function paneRow<T extends { isCurrent?: boolean }>(pane: T): Omit<T, 'isCurrent'> & { isCurrent?: true } {
  const { isCurrent, ...rest } = pane;
  return isCurrent ? { ...rest, isCurrent: true } : rest;
}
