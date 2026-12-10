import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultHome, writeFileAtomic } from '../shared/index.js';

/**
 * Who has to look at which task. A task change that the other side must act on
 * is recorded here for that member, and stays "unread" until the member reads
 * the task (task_get, task_list, GetTask, ListTasks, task_wait). Mail is
 * delivered on read: a nudge only points at unread items, and reading, not
 * being nudged, clears them.
 *
 * Only the daemon writes it, from one process: TaskService records changes and
 * reads, WorkerMonitor and the stop hook record pushes. Per project, in
 * projects/<id>/mail.json.
 */

export interface MailItem {
  /** The pane the member worked in when the change was recorded. Items of another pane (the agent was relaunched elsewhere) are not pushed there. */
  sessionId?: string;
  /** Order of changes in the project: the item is unread while this is above `readSeq`. */
  changedSeq: number;
  changedAt: number;
  readSeq: number;
  /** Pointers sent about this change (typed, hidden or by the stop hook), since the change. */
  pushes: number;
  lastPushAt?: number;
  /** worker.attention kind "unread" was raised for this change. */
  raised?: boolean;
}

interface ProjectMail {
  seq: number;
  /** label -> taskId -> item */
  items: Record<string, Record<string, MailItem>>;
}

export interface UnreadItem extends MailItem {
  taskId: string;
}

const MAX_IDS_SHOWN = 5;

function idList(taskIds: string[]): string {
  const more = taskIds.length > MAX_IDS_SHOWN ? ` +${taskIds.length - MAX_IDS_SHOWN} more` : '';
  return `${taskIds.slice(0, MAX_IDS_SHOWN).join(', ')}${more}`;
}

/**
 * The one line that tells a member what needs it: unread tasks (ids only, task
 * text never rides it) and tasks it stopped on while they are still open.
 */
export function mailText(unreadIds: string[], stalledIds: string[] = []): string {
  const parts: string[] = [];
  if (unreadIds.length) parts.push(`${unreadIds.length} ${unreadIds.length === 1 ? 'task needs' : 'tasks need'} you (${idList(unreadIds)}): task_list`);
  if (stalledIds.length) parts.push(`${idList(stalledIds)} ${stalledIds.length === 1 ? 'is' : 'are'} open and you stopped: task_update ${stalledIds.length === 1 ? 'it' : 'each'}`);
  return `[iterm-mcp] ${parts.join('; ')}`;
}

/** The line that points a member at its unread tasks. */
export const pointerText = (taskIds: string[]) => mailText(taskIds);

/** The line for an agent that stopped with tasks still open. */
export const stallText = (taskIds: string[]) => mailText([], taskIds);

/** The short label opencode shows for a hidden pointer instead of its text. */
export function pointerLabel(unreadCount: number, stalledCount = 0): string {
  const parts: string[] = [];
  if (unreadCount) parts.push(`${unreadCount} ${unreadCount === 1 ? 'task needs' : 'tasks need'} you`);
  if (stalledCount) parts.push(`${stalledCount} open ${stalledCount === 1 ? 'task' : 'tasks'}`);
  return `iterm-mcp: ${parts.join(', ')}`;
}

export default class MailBox {
  private readonly home: string;
  private readonly now: () => number;
  private cache = new Map<string, ProjectMail>();

  constructor(home: string = defaultHome(), now: () => number = Date.now) {
    this.home = home;
    this.now = now;
  }

  private file(projectId: string): string {
    return join(this.home, 'projects', projectId, 'mail.json');
  }

  private load(projectId: string): ProjectMail {
    const cached = this.cache.get(projectId);
    if (cached) return cached;
    let mail: ProjectMail = { seq: 0, items: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.file(projectId), 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.seq === 'number' && parsed.items && typeof parsed.items === 'object') mail = parsed;
    } catch {
      // No file yet, or an unreadable one: start empty.
    }
    this.cache.set(projectId, mail);
    return mail;
  }

  private save(projectId: string, mail: ProjectMail): void {
    // A deleted project's folder is gone: don't bring it back for a late write.
    if (!existsSync(join(this.home, 'projects', projectId))) return;
    writeFileAtomic(this.file(projectId), JSON.stringify(mail, null, 2) + '\n');
  }

  /** A change `label` has to look at: starts a new episode (unread again, no pushes yet). */
  notify(projectId: string, label: string, taskId: string, sessionId?: string): void {
    const mail = this.load(projectId);
    const seq = ++mail.seq;
    const mine = (mail.items[label] ??= {});
    const readSeq = mine[taskId]?.readSeq ?? 0;
    mine[taskId] = { changedSeq: seq, changedAt: this.now(), readSeq, pushes: 0, ...(sessionId ? { sessionId } : {}) };
    this.save(projectId, mail);
  }

  /** `label` has read these tasks: whatever changed so far is no longer unread. */
  markRead(projectId: string, label: string, taskIds: string[]): void {
    const mail = this.load(projectId);
    const mine = mail.items[label];
    if (!mine) return;
    let changed = false;
    for (const taskId of taskIds) {
      const item = mine[taskId];
      if (item && item.readSeq < item.changedSeq) {
        item.readSeq = mail.seq;
        changed = true;
      }
    }
    if (changed) this.save(projectId, mail);
  }

  /** Unread items of one member, oldest change first. */
  unread(projectId: string, label: string): UnreadItem[] {
    const mine = this.load(projectId).items[label] ?? {};
    return Object.entries(mine)
      .filter(([, item]) => item.changedSeq > item.readSeq)
      .map(([taskId, item]) => ({ taskId, ...item }))
      .sort((a, b) => a.changedSeq - b.changedSeq);
  }

  /** Records that a pointer to these tasks was delivered (typed, sent hidden, or returned by the stop hook). */
  pushed(projectId: string, label: string, taskIds: string[]): void {
    const mail = this.load(projectId);
    const mine = mail.items[label];
    if (!mine) return;
    const at = this.now();
    for (const taskId of taskIds) {
      const item = mine[taskId];
      if (!item) continue;
      item.pushes += 1;
      item.lastPushAt = at;
    }
    this.save(projectId, mail);
  }

  /** worker.attention kind "unread" was raised for these tasks of the current episode. */
  raised(projectId: string, label: string, taskIds: string[]): void {
    const mail = this.load(projectId);
    const mine = mail.items[label];
    if (!mine) return;
    for (const taskId of taskIds) if (mine[taskId]) mine[taskId].raised = true;
    this.save(projectId, mail);
  }
}
