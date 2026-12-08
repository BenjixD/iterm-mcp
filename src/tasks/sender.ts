import { findMemberBySessionId, workersOf } from '../projects/members.js';
import ProjectStore from '../projects/ProjectStore.js';
import { ownSessionId } from '../terminal/caller.js';

/**
 * Works out who is sending a message, so the receiving agent can tell the
 * orchestrator, another team member, and the user apart.
 *
 * The server works out the caller's pane for each call: from ITERM_SESSION_ID
 * when the session runs its own copy of the server (Claude Code), or from the
 * session id opencode sends when one copy serves several sessions (see
 * ownSessionId and opencodeCaller). The sender is looked up from the
 * project registry rather than taken from the caller, so a model can't
 * label its message as coming from someone else. The user types into panes
 * directly, so their messages carry no marker.
 */

export interface SenderMark {
  /** Text put in front of the message, e.g. "[from orchestrator] ". */
  prefix: string;
  /** The sender's name, e.g. "orchestrator" or "p2". */
  sender: string;
}

/**
 * The marker to put in front of a message to `targetSessionId`, or null if
 * the target isn't an agent in a project (a shell pane must get its text
 * unchanged, or commands would break).
 */
export function senderMarkFor(
  targetSessionId: string,
  store: ProjectStore = new ProjectStore(),
  self: string | undefined = ownSessionId()
): SenderMark | null {
  const projects = store.list();
  const targetProject = projects.find(p => workersOf(p).some(worker => worker.sessionId === targetSessionId));
  if (!targetProject) return null;

  // Prefer the sender's role in the target's own project.
  let sender = 'unregistered session';
  if (self) {
    const here = findMemberBySessionId(targetProject, self);
    const elsewhere = here ? undefined : store.findMembership(self);
    if (here) sender = here.label;
    else if (elsewhere) sender = `${elsewhere.member.label} of project ${elsewhere.project.id}`;
  }
  return { sender, prefix: `[from ${sender}] ` };
}

/** Puts the sender marker in front of `text`, unless it is already there. */
export function markMessage(text: string, mark: SenderMark | null): string {
  if (!mark || text === '') return text;
  if (text.startsWith(mark.prefix.trim())) return text;
  return mark.prefix + text;
}
