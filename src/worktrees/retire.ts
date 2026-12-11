// Retires a finished worker: records how to resume it, closes its pane, removes its worktree, notes it in HISTORY.md, tells the orchestrator.
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { dropMemberToken } from '../auth/index.js';
import { EventLog, type WorkerEventData } from '../events/index.js';
import { isOnCallKind, type Member, type Project, ProjectStore, type ResumeInfo } from '../projects/index.js';
import { withProjectLock, writeFileAtomic } from '../shared/index.js';
import { SessionManager } from '../terminal/index.js';
import { type CleanupOptions, removeWorktree, worktreeBlocker } from './cleanup.js';
import { appendHistory } from './history.js';

/** A finished worker closes after its pane has been idle this long, so a sender may still reply to it. */
export const RETIRE_IDLE_MS = 60_000;

/** A blocked retire (unpushed work) is looked at again after this long. */
const RECHECK_MS = 60_000;

interface Pending {
  /** When its last task became completed (ms). */
  completedAt: number;
  /** The reason the last check failed, so it is reported once. */
  blocked?: string;
  /** Not looked at again before this time (ms). */
  recheckAt?: number;
}

type PendingFile = Record<string, Pending>;

/** What the caller (the monitor) knows about the member's pane and tasks right now; asked for only when a retire is pending. */
export interface RetireContext {
  /** The pane is confirmed idle (not working, not at a prompt). */
  idle: boolean;
  /** When the pane was last seen working (ms). */
  lastWorkAt?: number;
  /** Open tasks assigned to the member. */
  openTasks: number;
  /** The message of its last completed task. */
  summary?: string;
  /** The pull request it named in its result, if any. */
  pr?: string;
}

export interface RetireDeps {
  store: ProjectStore;
  log: EventLog;
  now?: () => number;
  /** Closes panes; true when the pane is gone. Default: iTerm. */
  closePane?: (sessionId: string) => Promise<string | undefined>;
  cleanup?: CleanupOptions;
  idleMs?: number;
}

export type RetireResult = 'none' | 'waiting' | 'blocked' | 'retired';

const pendingFile = (store: ProjectStore, projectId: string) => join(store.projectDir(projectId), 'retire.json');

function readPending(store: ProjectStore, projectId: string): PendingFile {
  const file = pendingFile(store, projectId);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Reads, changes and writes the pending file under the project lock. */
function updatePending(store: ProjectStore, projectId: string, change: (pending: PendingFile) => void): void {
  withProjectLock(store.projectDir(projectId), () => {
    const pending = readPending(store, projectId);
    change(pending);
    writeFileAtomic(pendingFile(store, projectId), JSON.stringify(pending, null, 2) + '\n');
  });
}

/** The charter member of `label`, if its team retires finished workers: not an on-call kind (reviewer, watcher), whose job goes on after a task. */
function retiring(project: Project, label: string) {
  if (project.charter?.retire !== 'close') return undefined;
  const member = project.charter.members.find(m => m.id === label);
  if (!member || isOnCallKind(member.kind)) return undefined;
  const registered = project.sessions.find(m => m.label === label);
  return isOnCallKind(registered?.roleKind) ? undefined : member;
}

/**
 * A worker's task became completed (TaskService): if its team retires
 * finished workers, note it. The monitor retires it once its pane has been
 * idle long enough and it holds no other open task (`retireIfDue`).
 */
export function noteCompleted(project: Project, label: string, store: ProjectStore = new ProjectStore(), now: () => number = Date.now): void {
  if (!retiring(project, label)) return;
  if (!project.sessions.some(m => m.label === label && m.kind === 'agent')) return;
  try {
    updatePending(store, project.id, pending => { pending[label] = { completedAt: now() }; });
  } catch {
    // Not noted: the worker just stays open, as without a charter.
  }
}

/** What the monitor knows of a member's tasks when it looks for finished work that was never noted. */
export interface FinishedWork {
  /** Tasks of the member in a non-final state. */
  openTasks: number;
  /** When its most recently changed task became completed (ms); undefined when that task is not completed, or it has none. */
  completedAt?: number;
}

/**
 * Notes the workers that finished while nobody was noting it (a completion handled by
 * an older daemon, or one that failed to be written): no open task, newest task
 * completed, and completed after the member was registered, so a worker resumed
 * from an old completion is not retired again before it gets new work.
 * Returns the labels noted.
 */
export function rearmRetires(project: Project, workers: Member[], finished: (member: Member) => FinishedWork, store: ProjectStore = new ProjectStore()): string[] {
  if (project.charter?.retire !== 'close') return [];
  const have = readPending(store, project.id);
  const since = (member: Member) => Date.parse(member.addedAt);
  const found: Record<string, number> = {};
  for (const member of workers) {
    if (have[member.label] || !retiring(project, member.label)) continue;
    const { openTasks, completedAt } = finished(member);
    if (openTasks > 0 || completedAt === undefined || !(completedAt >= since(member))) continue;
    found[member.label] = completedAt;
  }
  const labels = Object.keys(found);
  if (labels.length === 0) return [];
  updatePending(store, project.id, pending => {
    for (const label of labels) pending[label] ??= { completedAt: found[label] };
  });
  return labels;
}

/** The CLI that was actually launched: its recorded command, else the kind of session id recorded, else what the charter says (it may leave it to the default). */
function launchedAgent(member: Member, chartered: ResumeInfo['agent'] | undefined): ResumeInfo['agent'] {
  const program = basename(member.command?.trim().split(/\s+/)[0] ?? '');
  if (/opencode/i.test(program)) return 'opencode';
  if (/claude/i.test(program)) return 'claude';
  if (member.agentSessionId) return 'opencode';
  return chartered ?? 'claude';
}

const quoted = (text: string): string => /^[\w.:-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
const command = (resume: ResumeInfo): string => resume.agent === 'opencode' ? `opencode --session ${quoted(resume.sessionId)}` : `claude --resume ${quoted(resume.sessionId)}`;

/** One sentence: the first line of the result, cut. */
const oneSentence = (text: string | undefined): string | undefined => {
  const line = text?.split('\n')[0].trim();
  return line ? (line.length > 200 ? `${line.slice(0, 199)}…` : line) : undefined;
};

function raise(deps: RetireDeps, project: Project, member: Member, kind: 'retired' | 'retire-blocked', reason: string, extra: Partial<WorkerEventData> = {}): void {
  const data: WorkerEventData = { projectId: project.id, label: member.label, sessionId: member.sessionId, kind, state: 'idle', reason, confidence: 'confirmed', ...extra };
  deps.log.append(project.id, 'worker.attention', { ...data });
}

/**
 * Retires `member` if it finished (see `noteCompleted`), its pane has been
 * idle for 60 s since its last work, and it holds no other open task:
 * 1. check its worktree is clean and pushed, else nothing closes and the
 *    orchestrator gets `retire-blocked` with the reason (once per reason);
 * 2. record how to resume it on the charter member;
 * 3. close the pane and remove the worktree, note it in HISTORY.md;
 * 4. tell the orchestrator (`retired`: branch, PR, how to resume).
 */
export async function retireIfDue(project: Project, member: Member, getContext: () => RetireContext, deps: RetireDeps): Promise<RetireResult> {
  const now = (deps.now ?? Date.now)();
  const pending = readPending(deps.store, project.id)[member.label];
  if (!pending) return 'none';
  const charterMember = retiring(project, member.label);
  if (!charterMember) {
    updatePending(deps.store, project.id, all => { delete all[member.label]; });
    return 'none';
  }
  const context = getContext();
  if (!context.idle || context.openTasks > 0) return 'waiting';
  if (now - Math.max(pending.completedAt, context.lastWorkAt ?? 0) < (deps.idleMs ?? RETIRE_IDLE_MS)) return 'waiting';
  if (pending.recheckAt !== undefined && now < pending.recheckAt) return 'waiting';

  const block = (reason: string): RetireResult => {
    updatePending(deps.store, project.id, all => {
      if (all[member.label]) all[member.label] = { ...all[member.label], blocked: reason, recheckAt: now + RECHECK_MS };
    });
    if (pending.blocked !== reason) raise(deps, project, member, 'retire-blocked', `${member.label} finished but stays open: ${reason}. It retires once that is fixed.`);
    return 'blocked';
  };

  const worktree = member.worktree;
  const cleanup: CleanupOptions = { ...deps.cleanup, otherDirectories: project.sessions.filter(m => m.sessionId !== member.sessionId).flatMap(m => m.workingDirectory ? [m.workingDirectory] : []) };
  if (worktree) {
    const blocker = await worktreeBlocker(worktree, cleanup);
    if (blocker) return block(blocker);
  }

  const agent = launchedAgent(member, charterMember.agent);
  const agentSessionId = agent === 'opencode' ? member.agentSessionId : member.claudeSessionId;
  if (!agentSessionId) return block(`its ${agent} session id was not recorded, so it could not be resumed`);
  const summary = oneSentence(context.summary);
  const resume: ResumeInfo = {
    agent,
    sessionId: agentSessionId,
    ...(worktree ? { branch: worktree.branch } : {}),
    retiredAt: new Date(now).toISOString(),
    ...(summary ? { summary } : {}),
  };

  // The git checks took seconds: look again before anything is closed.
  const again = getContext();
  if (!again.idle || again.openTasks > 0) return 'waiting';

  const record = (state: 'retired' | 'active', info?: ResumeInfo): void => deps.store.updateCharter(project.id, charter => {
    const entry = charter.members.find(m => m.id === member.label);
    if (!entry) return;
    entry.state = state;
    if (info) entry.resume = info;
    else delete entry.resume;
  });
  // Recorded first: if the server dies after the pane is gone, the way back is on disk.
  record('retired', resume);
  const closeProblem = await (deps.closePane ?? closePane)(member.sessionId).catch((error: unknown) => String(error));
  if (closeProblem) {
    record('active');
    return block(`its pane could not be closed (${closeProblem})`);
  }

  const kept = worktree ? await removeWorktree(member.label, worktree, cleanup) : undefined;
  deps.store.forgetAgentPanes([member.sessionId]);
  deps.store.removeMember(project.id, member.sessionId);
  dropMemberToken(project.id, member.label, deps.store.home);
  updatePending(deps.store, project.id, all => { delete all[member.label]; });

  const where = [worktree ? `branch ${worktree.branch}` : undefined, context.pr ? `PR ${context.pr}` : undefined].filter(Boolean).join(', ');
  const worktreeNote = kept && !kept.removed ? ` Its worktree ${worktree!.path} was kept: ${kept.reason}.` : '';
  appendHistory(deps.store.projectDir(project.id), project.name, `${member.label} retired${summary ? `: ${summary}` : ''}${where ? ` (${where})` : ''}. Resume: ${command(resume)}.${worktreeNote}`, new Date(now));
  raise(deps, project, member, 'retired',
    `${member.label} finished${summary ? `: ${summary}` : ''}. Its pane is closed${worktree ? kept?.removed ? ' and its worktree removed' : ' (worktree kept)' : ''}${where ? `; ${where}` : ''}.${worktreeNote} Resume it with launch_agents member "${member.label}" (${command(resume)}).`,
    { ...(worktree ? { branch: worktree.branch } : {}), ...(context.pr ? { pr: context.pr } : {}) });
  return 'retired';
}

async function closePane(sessionId: string): Promise<string | undefined> {
  const [result] = await new SessionManager().closeSessions([sessionId]);
  return result?.ok ? undefined : result?.error ?? 'unknown error';
}
