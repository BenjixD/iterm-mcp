// Reads what the orchestrator did from the tool-call trace and the transcript.
import type { TraceEntry } from '../mcp/index.js';
import { handoffOf, isWork } from './work.js';

export function assistantTexts(transcript: any[]): string[] {
  return transcript
    .filter(e => e?.type === 'assistant')
    .flatMap(e => (e.message?.content ?? []).filter((c: any) => c?.type === 'text').map((c: any) => String(c.text)));
}

export function assistantToolUses(transcript: any[]): Array<{ name: string; input: any }> {
  return transcript
    .filter(e => e?.type === 'assistant')
    .flatMap(e => (e.message?.content ?? []).filter((c: any) => c?.type === 'tool_use'));
}

/** The orchestrator's own calls that read, search or run commands after its first launch_agents call (a command that only writes a brief file doesn't count). Subagent calls are left out. */
export function workAfterLaunch(transcript: any[]): Array<{ name: string; input: any }> {
  const own = transcript.filter(e => !e?.parent_tool_use_id);
  const uses = assistantToolUses(own);
  const launched = uses.findIndex(u => handoffOf(u.name, u.input) === 'launch');
  return launched < 0 ? [] : uses.slice(launched + 1).filter(u => isWork(u.name, u.input));
}

/** A message from the orchestrator to a player, sent as a task. `to` is the player's label. */
export interface SentMessage { to: string; text: string; entry: TraceEntry }

/** A list of labels, given as an array, a single label, or a JSON-encoded array. */
function asList(value: unknown): string[] {
  if (typeof value === 'string' && value.trim().startsWith('[')) {
    try { return asList(JSON.parse(value)); } catch { /* a plain string */ }
  }
  return (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]).map(String);
}

/** The (recipient, message) pairs of a task_send call: the batch form (`messages`), the plain form (`to` and `message`), or both. */
export function taskSendEntries(args: any): Array<{ to: string; text: string }> {
  const out: Array<{ to: string; text: string }> = [];
  for (const m of Array.isArray(args?.messages) ? args.messages : []) {
    for (const to of asList(m?.to)) out.push({ to, text: String(m?.message ?? '') });
  }
  for (const to of asList(args?.to)) out.push({ to, text: String(args?.message ?? '') });
  return out;
}

/** Which player each task went to, from the results of task_send calls. */
export function taskRecipients(trace: TraceEntry[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of trace) {
    if (entry.tool !== 'task_send') continue;
    const labels = taskSendEntries(entry.args).map(e => e.to);
    const ids = [...(entry.result ?? '').matchAll(/"taskId":\s*"([^"]+)"/g)].map(m => m[1]);
    ids.forEach((id, i) => {
      const to = labels.length === ids.length ? labels[i] : undefined;
      if (to) out.set(id, to);
    });
    try {
      for (const r of JSON.parse(entry.result ?? '[]')) if (r?.taskId && r?.to) out.set(String(r.taskId), String(r.to));
    } catch {
      // A truncated result: the pairing above is what we have.
    }
  }
  return out;
}

/** What was sent to other members in these calls: task_send and task_reply (a reply goes to the task's assignee). */
export function messagesSent(trace: TraceEntry[], recipients: Map<string, string>): SentMessage[] {
  const out: SentMessage[] = [];
  for (const entry of trace) {
    const args = (entry.args ?? {}) as any;
    if (entry.tool === 'task_send') {
      for (const { to, text } of taskSendEntries(args)) out.push({ to, text, entry });
    } else if (entry.tool === 'task_reply') {
      out.push({ to: recipients.get(String(args.taskId ?? '')) ?? String(args.taskId ?? ''), text: String(args.message ?? ''), entry });
    }
  }
  return out;
}

export const tagOf = (text: string) => text.match(/\[(q\d+)\]/i)?.[1].toLowerCase();

export const count = (pattern: RegExp, entries: TraceEntry[]) =>
  entries.reduce((sum, e) => sum + (e.result?.match(pattern)?.length ?? 0), 0);

export const round1 = (n: number) => Math.round(n * 10) / 10;
