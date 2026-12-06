import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ProjectStore from '../../../src/ProjectStore.js';
import EventLog from '../../../src/EventLog.js';
import TaskStore from '../../../src/TaskStore.js';
import TaskService from '../../../src/a2a/TaskService.js';
import { TokenStore, issueRemoteToken } from '../../../src/a2a/tokens.js';
import { createA2AServer } from '../../../src/a2a/server.js';
import type { RemoteGateway } from '../../../src/a2a/contracts.js';
import type { Message } from '../../../src/A2ATypes.js';
import type { OutgoingMessage } from '../../../src/SessionIO.js';

export const ORCH = 'ORCH-PANE';
export const API = 'API-PANE';
export const WEB = 'WEB-PANE';

/** A temp ITERM_MCP_HOME with project "team": orchestrator, agents api and web (tokens in `local`), and remote members guest and other with tokens. */
export function makeWorld(options: { gateway?: Partial<RemoteGateway>; holdMs?: number; maxOpen?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'iterm-mcp-a2a-'));
  const projects = new ProjectStore(home);
  const events = new EventLog(home);
  const store = new TaskStore(home);
  projects.create({ name: 'Team', orchestratorSessionId: ORCH });
  projects.addSession('team', { sessionId: API, label: 'api', kind: 'agent' });
  projects.addSession('team', { sessionId: WEB, label: 'web', kind: 'agent' });
  const tokens = new TokenStore(home);
  const guest = issueRemoteToken(projects, tokens, 'team', 'guest', 'A remote reviewer').token;
  const other = issueRemoteToken(projects, tokens, 'team', 'other').token;
  const local = Object.fromEntries(['orchestrator', 'api', 'web'].map(label => [label, tokens.issue('team', label)]));
  const sent: OutgoingMessage[] = [];
  const gatewayCalls: Array<[string, unknown]> = [];
  const gateway: RemoteGateway = {
    send: async (input: unknown) => { gatewayCalls.push(['send', input]); throw new Error('UnsupportedOperationError: fake gateway'); },
    reply: async (input: unknown) => { gatewayCalls.push(['reply', input]); },
    cancel: async (input: unknown) => { gatewayCalls.push(['cancel', input]); },
    refreshCard: async (...a: unknown[]) => { gatewayCalls.push(['refresh', a]); },
    resume: async () => {},
    following: () => 0,
    stop: async () => {},
    ...(options.gateway ?? {}),
  };
  const service = new TaskService({
    store, projects, events, gateway,
    send: async (messages) => messages.map(m => { sent.push(m); return { sessionId: m.sessionId, ok: true }; }),
  });
  const server = createA2AServer({ home, service, gateway, adminToken: 'admin-secret', pollMs: 10, holdMs: options.holdMs ?? 400, keepAliveMs: 40, tokens, ...(options.maxOpen ? { maxOpen: options.maxOpen } : {}) });
  return { home, projects, events, store, tokens, service, sent, gateway, gatewayCalls, server, guest, other, local };
}

type World = ReturnType<typeof makeWorld>;

export function client(world: World, port: number) {
  const base = `http://127.0.0.1:${port}`;
  let n = 0;
  const call = async (method: string, params?: unknown, { token = world.guest as string | null, label = 'api', project = 'team', headers = {}, raw }: { token?: string | null; label?: string; project?: string; headers?: Record<string, string>; raw?: string } = {}) => {
    const res = await fetch(`${base}/p/${project}/agents/${label}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: ++n, method, ...(params ? { params } : {}) }),
    });
    const text = await res.text();
    let body: any;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, headers: res.headers, body };
  };
  const stream = async (method: string, params?: unknown, { token = world.guest, label = 'api' }: { token?: string; label?: string } = {}) => {
    const res = await fetch(`${base}/p/team/agents/${label}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }),
    });
    return { res, ...sseReader(res) };
  };
  return { base, call, stream };
}

/** next(): the next SSE data event, or undefined when the stream ended. Times out after 3 s. */
export function sseReader(res: Response) {
  if (!res.body) return { next: async () => undefined as any, all: async () => [] as any[], cancel: async () => undefined };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const next = async () => {
    for (;;) {
      const at = buffer.indexOf('\n\n');
      if (at >= 0) {
        const block = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        const data = block.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n');
        if (data) return JSON.parse(data);
        continue; // a comment
      }
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('SSE read timed out')), 3000); });
      const { value, done } = await Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer));
      if (done) return undefined;
      buffer += decoder.decode(value, { stream: true });
    }
  };
  const all = async () => {
    const out: any[] = [];
    for (let e = await next(); e; e = await next()) out.push(e);
    return out;
  };
  return { next, all, cancel: () => reader.cancel() };
}

export const userMessage = (text: string, extra: Partial<Message> = {}): Message => ({ messageId: `m-${Math.random()}`, role: 'ROLE_USER', parts: [{ text }], ...extra });
