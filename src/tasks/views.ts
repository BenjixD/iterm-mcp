import type { Message, Part, Task } from '../protocol/types.js';
import { messageText, toTaskStateName } from '../protocol/types.js';
import { TEAM_EXTENSION_URI, ItermMessageMeta, itermMeta } from '../protocol/itermMeta.js';

/**
 * The shapes of a task that the task_* tools return: `compactTask` for
 * task_wait, `taskView` for task_get and task_list. `listView` and `updateView`
 * trim what the daemon answered, for the tool result.
 */

const LAST_MESSAGE_MAX = 400;
const ARTIFACT_VALUE_MAX = 200;

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function partValue(part: Part): string {
  if (typeof part.text === 'string') return part.text;
  if (typeof part.url === 'string') return part.url;
  if (part.data !== undefined) return JSON.stringify(part.data);
  return part.raw !== undefined ? '(binary)' : '';
}

function partView(part: Part): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (part.text !== undefined) out.text = part.text;
  if (part.url !== undefined) out.url = part.url;
  if (part.data !== undefined) out.data = part.data;
  if (part.raw !== undefined) out.raw = part.raw;
  if (part.filename) out.filename = part.filename;
  if (part.mediaType) out.mediaType = part.mediaType;
  return out;
}

function lastMessageText(task: Task): string {
  const last = task.history?.length ? task.history[task.history.length - 1] : task.status.message;
  return cut(messageText(last), LAST_MESSAGE_MAX);
}

function writer(task: Task, message: Message): string {
  const meta = message.metadata?.[TEAM_EXTENSION_URI] as Partial<ItermMessageMeta> | undefined;
  if (meta?.from) return meta.from;
  const t = itermMeta(task);
  return message.role === 'ROLE_AGENT' ? t.to : t.from;
}

/** The compact form task_wait returns per task: no history. */
export function compactTask(task: Task) {
  const meta = itermMeta(task);
  return {
    id: task.id,
    from: meta.from,
    to: meta.to,
    state: toTaskStateName(task.status.state),
    ...(meta.stalled ? { stalled: true } : {}),
    lastMessage: lastMessageText(task),
    artifacts: (task.artifacts ?? []).map(a => ({
      name: a.name ?? a.artifactId,
      ...(a.parts.length ? { value: cut(partValue(a.parts[0]), ARTIFACT_VALUE_MAX) } : {}),
    })),
  };
}

/** The whole task for task_get: state, history and artifacts, with short state names. */
export function taskView(task: Task, historyLength?: number) {
  const meta = itermMeta(task);
  let history = task.history ?? [];
  if (historyLength !== undefined) history = historyLength === 0 ? [] : history.slice(-historyLength);
  return {
    id: task.id,
    contextId: task.contextId,
    from: meta.from,
    to: meta.to,
    state: toTaskStateName(task.status.state),
    ...(meta.stalled ? { stalled: true } : {}),
    createdAt: meta.createdAt,
    updatedAt: task.status.timestamp,
    history: history.map(m => {
      const nonText = m.parts.filter(p => typeof p.text !== 'string');
      return {
        from: writer(task, m),
        text: messageText(m),
        ...(nonText.length ? { parts: nonText.map(partView) } : {}),
      };
    }),
    // The shape task_update takes: no id, and one text part is just `text`.
    artifacts: (task.artifacts ?? []).map(a => ({
      name: a.name,
      ...(a.description ? { description: a.description } : {}),
      ...(a.parts.length === 1 && typeof a.parts[0].text === 'string' && Object.keys(partView(a.parts[0])).length === 1
        ? { text: a.parts[0].text }
        : { parts: a.parts.map(partView) }),
    })),
  };
}

/**
 * task_list as the model sees it: each task with its last message unless
 * historyLength says otherwise (task_get has the whole conversation), no
 * createdAt, no pageSize, and nextPageToken only when there is another page.
 */
export function listView(page: Record<string, any>): Record<string, any> {
  const { pageSize, nextPageToken, tasks, ...rest } = page;
  return {
    ...(Array.isArray(tasks) ? { tasks: tasks.map(({ createdAt, ...task }: Record<string, any>) => task) } : {}),
    ...rest,
    ...(nextPageToken ? { nextPageToken } : {}),
  };
}

/** task_update: `nudged` only when the sender was told. */
export function updateView(result: Record<string, any>): Record<string, any> {
  const { nudged, ...rest } = result;
  return nudged === false ? rest : result;
}
