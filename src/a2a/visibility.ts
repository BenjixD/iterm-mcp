import { Artifact, TEAM_EXTENSION_URI, Message, StreamResponse, Task, TaskStatus, itermMeta } from '../A2ATypes.js';

/**
 * What a remote A2A caller may see (docs/a2a-phase2.md, section 2): only the
 * tasks it sent or was assigned, and Tasks and Messages without local-only
 * data. Under metadata[TEAM_EXTENSION_URI] only `from` and `to` are kept: no
 * pane ids, stalled flags, project ids or remote-mirroring details.
 */

const KEPT = ['from', 'to'] as const;

/** True if `label` sent the task or is its assignee. */
export function remoteCanSee(label: string, task: Task): boolean {
  const meta = itermMeta(task);
  return Boolean(meta) && (meta.from === label || meta.to === label);
}

function stripMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  const { [TEAM_EXTENSION_URI]: own, ...rest } = metadata;
  const kept: Record<string, unknown> = {};
  if (own && typeof own === 'object') {
    for (const key of KEPT) {
      if ((own as Record<string, unknown>)[key] !== undefined) kept[key] = (own as Record<string, unknown>)[key];
    }
  }
  const out = { ...rest, ...(Object.keys(kept).length ? { [TEAM_EXTENSION_URI]: kept } : {}) };
  return Object.keys(out).length ? out : undefined;
}

export function stripMessage(message: Message): Message {
  const { metadata, ...rest } = message;
  const stripped = stripMetadata(metadata);
  return { ...rest, ...(stripped ? { metadata: stripped } : {}) };
}

function stripStatus(status: TaskStatus): TaskStatus {
  const { message, ...rest } = status;
  return { ...rest, ...(message ? { message: stripMessage(message) } : {}) };
}

function stripArtifact(artifact: Artifact): Artifact {
  const { metadata, ...rest } = artifact;
  const stripped = stripMetadata(metadata);
  return { ...rest, ...(stripped ? { metadata: stripped } : {}) };
}

/** A copy of the task with local data removed. `historyLength` keeps the last N history entries (0 for none). */
export function stripTask(task: Task, historyLength?: number): Task {
  const { metadata, history, artifacts, status, ...rest } = task;
  const stripped = stripMetadata(metadata);
  let messages = history;
  if (messages && historyLength !== undefined) messages = historyLength === 0 ? [] : messages.slice(-historyLength);
  return {
    ...rest,
    status: stripStatus(status),
    ...(artifacts ? { artifacts: artifacts.map(stripArtifact) } : {}),
    ...(messages ? { history: messages.map(stripMessage) } : {}),
    ...(stripped ? { metadata: stripped } : {}),
  };
}

/** A copy of a stream event with local data removed. */
export function stripStreamResponse(event: StreamResponse): StreamResponse {
  const out: StreamResponse = {};
  if (event.task) out.task = stripTask(event.task);
  if (event.message) out.message = stripMessage(event.message);
  if (event.statusUpdate) {
    const { status, metadata, ...rest } = event.statusUpdate;
    const m = stripMetadata(metadata);
    out.statusUpdate = { ...rest, status: stripStatus(status), ...(m ? { metadata: m } : {}) };
  }
  if (event.artifactUpdate) {
    const { artifact, metadata, ...rest } = event.artifactUpdate;
    const m = stripMetadata(metadata);
    out.artifactUpdate = { ...rest, artifact: stripArtifact(artifact), ...(m ? { metadata: m } : {}) };
  }
  return out;
}
