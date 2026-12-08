// Shapes what tools return to the model: project views, pane rows and tidied pane text.
import type { Project, ProjectSession } from '../projects/types.js';
import TtyOutputReader from '../terminal/TtyOutputReader.js';
import { tidyOutput } from '../terminal/PaneState.js';
import { detectApprovalPrompt, looksScrolled } from '../terminal/SessionIO.js';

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

/**
 * A pane's last `lines` lines (one more, as TtyOutputReader.call gives) as
 * the model should read them: tidied first, so the count is of lines worth
 * reading, not of the agent UI's chrome. `scrolled` is judged on the raw screen.
 */
export function tidyPaneText(raw: string, lines: number): { text: string; scrolled: boolean } {
  const text = tidyOutput(raw, { keepChrome: detectApprovalPrompt(raw) !== null });
  return { text: text.split('\n').slice(-(lines + 1)).join('\n'), scrolled: looksScrolled(raw) };
}

export async function readPaneText(lines: number, sessionId?: string): Promise<{ text: string; scrolled: boolean }> {
  return tidyPaneText(await TtyOutputReader.call(undefined, sessionId), lines);
}
