// Shapes what tools return to the model: project views, pane rows and tidied pane text.
import type { FanoutResult } from '../agents/index.js';
import type { Member, Project } from '../projects/index.js';
import { detectApprovalPrompt, looksScrolled, TerminalReader, tidyOutput } from '../terminal/index.js';

/**
 * get_project's view of a project: who is in it and whether their panes are
 * open. What the model can get elsewhere (the team context and each member's
 * skills are in the team file, window and tab in list_sessions) or never
 * needs (bookkeeping ids and timestamps) is left out, and `alive` appears
 * only when it is false.
 */
export function projectView(project: Project, sessions: Array<Member & { alive: boolean; recentOutput?: string; looksScrolled?: boolean }>) {
  const { context, orchestratorAgentSessionId, sessions: _all, ...head } = project;
  return {
    ...head,
    sessions: sessions.map(({ addedAt, agentSessionId, claudeSessionId, briefPath, skills, alive, ...s }) => ({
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
 * A pane's last `lines` lines (one more, as TerminalReader.call gives) as
 * the model should read them: tidied first, so the count is of lines worth
 * reading, not of the agent UI's chrome. `scrolled` is judged on the raw screen.
 */
export function tidyPaneText(raw: string, lines: number): { text: string; scrolled: boolean } {
  const text = tidyOutput(raw, { keepChrome: detectApprovalPrompt(raw) !== null });
  return { text: text.split('\n').slice(-(lines + 1)).join('\n'), scrolled: looksScrolled(raw) };
}

export async function readPaneText(lines: number, sessionId?: string): Promise<{ text: string; scrolled: boolean }> {
  return tidyPaneText(await TerminalReader.call(undefined, sessionId), lines);
}

/**
 * What read_terminal_output returns for a pane's tidied text. A pane with
 * nothing left after tidying (blank, or an agent at an empty input box) would
 * be empty text, which some clients (Code Mode) hand to the model as null.
 */
export function paneTextReply(tidy: string, scrolled: boolean): string {
  if (!tidy.trim()) return '[iterm-mcp: the pane has no text to show: it is blank, or an agent at an empty input box with nothing yet in its conversation.]';
  return scrolled
    ? `${tidy}\n[iterm-mcp: "Jump to bottom" is showing, so the pane is scrolled up and this may be old. send_keys ["End"] and read again.]`
    : tidy;
}

/** launch_agents' reply: what started, what each agent needs next, and per-agent results as JSON. */
export function fanoutReply(flow: FanoutResult, registered: boolean): string {
  const results = flow.entries.map(e => e.launch);
  const ok = results.filter(r => r.ok).length;
  const unsent = results.filter(r => r.ok && r.result.briefSubmitted === false).length;
  const unsentNote = unsent ? ` ${unsent} not seen taking the brief (briefSent: false): read the pane before relying on them; relaunch_agent if the input box is empty.` : "";
  const perAgent = flow.entries.map(e => {
    const r = e.launch;
    const base = r.ok
      ? { ok: true, label: r.result.label, name: r.result.sessionName, sessionId: r.result.sessionId, ...(r.result.model ? { model: r.result.model } : {}), ...(r.result.briefSubmitted === false ? { briefSent: false } : {}), ...(r.result.warning ? { warning: r.result.warning } : {}) }
      : r;
    return { ...base, ...(e.paneClosed ? { paneClosed: true } : {}), ...(e.health ? { health: e.health } : {}), ...(e.task ? { task: e.task } : {}) };
  });
  const stuck = results.filter(r => !r.ok && r.launched).length;
  const stuckNote = stuck
    ? ` ${stuck} started but can't work (see state and error): their pane runs the agent and they are registered, so fix them in place with relaunch_agent (e.g. a model from the error) rather than launch_agents.`
    : "";
  const tasked = flow.entries.some(e => e.task);
  const waiting = flow.entries.filter(e => e.health?.needsApproval).length;
  const approvalNote = waiting
    ? ` ${waiting} wait(s) on a permission or trust prompt (health.approvalPrompt): tell the user which pane and what it asks, never answer it yourself; once they have, send those agents their task with task_send.`
    : "";
  const followUp = tasked ? "" : " wait_for_sessions to check they came up (they may stop at a trust or permission prompt).";
  const taskNote = tasked ? ` ${flow.entries.filter(e => e.task && "taskId" in e.task && e.task.taskId).length} task(s) sent.` : "";
  return `${flow.opened ? `${flow.opened.description} ` : ""}Started ${ok} of ${results.length} agent(s)${registered ? ", registered in the project" : ""}.${taskNote}${stuckNote}${unsentNote}${approvalNote}${followUp}\n${JSON.stringify(perAgent)}`;
}
