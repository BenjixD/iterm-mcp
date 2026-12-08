import { describe, expect, test, afterEach } from '@jest/globals';
import { A2AClient, A2AClientError, MAX_RESPONSE_BYTES, authFor, errorNameFor, fetchAgentCard, jsonRpcInterface, readJson, sseData, validateCard } from '../../../src/a2a/A2AClient.js';
import { startFakeRemote } from '../../helpers/fakeRemoteAgent.js';
import type { AgentCard, Message, StreamResponse } from '../../../src/protocol/types.js';

let agent: Awaited<ReturnType<typeof startFakeRemote>> | undefined;
afterEach(async () => { await agent?.close(); agent = undefined; });

const stream = (...chunks: string[]) => new ReadableStream({
  start(c) { for (const chunk of chunks) c.enqueue(new TextEncoder().encode(chunk)); c.close(); },
});
const collect = async <T>(it: AsyncIterable<T>) => { const out: T[] = []; for await (const x of it) out.push(x); return out; };
const errorOf = async (promise: Promise<unknown>) => { try { await promise; } catch (e) { return e as A2AClientError; } throw new Error('expected an error'); };
const message: Message = { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] };
/** Cards the tests build are partial, on purpose. */
const asCard = (card: unknown) => card as AgentCard;

describe('Agent Card', () => {
  test('fetches and validates a card', async () => {
    agent = await startFakeRemote();
    const card = await fetchAgentCard(agent.cardUrl);
    expect(card.name).toBe('Remote Researcher');
    expect(jsonRpcInterface(card).url).toBe(`${agent.url}/rpc`);
    expect(agent.requests[0].kind).toBe('card');
  });

  test('says what is wrong with a card that has no usable interface', () => {
    const base = { name: 'x', capabilities: {} };
    expect(() => validateCard({ ...base })).toThrow(/no supportedInterfaces/);
    expect(() => validateCard({ ...base, supportedInterfaces: [{ url: 'u', protocolBinding: 'GRPC', protocolVersion: '1.0' }] })).toThrow(/no JSONRPC interface \(it offers: GRPC 1.0\)/);
    expect(() => validateCard({ ...base, supportedInterfaces: [{ url: 'u', protocolBinding: 'JSONRPC', protocolVersion: '0.3' }] })).toThrow(/needs 1\.x/);
    expect(() => validateCard('nope')).toThrow(/not a JSON object/);
    expect(() => validateCard({ supportedInterfaces: [] })).toThrow(/no name/);
  });

  test('picks the JSONRPC 1.x interface among several', () => {
    const card = validateCard({
      name: 'x',
      supportedInterfaces: [
        { url: 'grpc://x', protocolBinding: 'GRPC', protocolVersion: '1.0' },
        { url: 'http://old', protocolBinding: 'JSONRPC', protocolVersion: '0.3' },
        { url: 'http://new', protocolBinding: 'JSONRPC', protocolVersion: '1.1' },
      ],
    });
    expect(jsonRpcInterface(card).url).toBe('http://new');
  });

  test('errors on HTTP failures, bad JSON and bad URLs', async () => {
    agent = await startFakeRemote();
    const e = await errorOf(fetchAgentCard(`${agent.url}/missing`));
    expect(e).toBeInstanceOf(A2AClientError);
    expect(e.message).toMatch(/AgentCardError: .*HTTP 404/);
    await expect(fetchAgentCard('not a url')).rejects.toThrow(/not a URL/);
    await expect(fetchAgentCard('ftp://host/card')).rejects.toThrow(/http or https/);
    const closed = agent.url;
    await agent.close(); agent = undefined;
    expect((await errorOf(fetchAgentCard(`${closed}/.well-known/agent-card.json`, { timeoutMs: 500 }))).name).toBe('NetworkError');
  });
});

describe('auth', () => {
  const card = (schemes: unknown, requirements?: unknown) => asCard({ name: 'x', supportedInterfaces: [], capabilities: {}, securitySchemes: schemes, securityRequirements: requirements });

  test('bearer, API key in a header, in the query, and nothing without a credential', () => {
    const bearer = { b: { httpAuthSecurityScheme: { scheme: 'Bearer' } } };
    expect(authFor(card(bearer, [{ schemes: { b: { list: [] } } }]), 's3').headers).toEqual({ Authorization: 'Bearer s3' });
    expect(authFor(card({ k: { apiKeySecurityScheme: { location: 'header', name: 'X-Key' } } }), 's3').headers).toEqual({ 'X-Key': 's3' });
    expect(authFor(card({ k: { apiKeySecurityScheme: { location: 'query', name: 'key' } } }), 's3').query).toEqual({ key: 's3' });
    expect(authFor(card(bearer), undefined)).toEqual({ headers: {}, query: {} });
    expect(authFor(asCard({ name: 'x' }), 's3')).toEqual({ headers: {}, query: {} });
  });

  test('the first requirement we can satisfy wins; a Basic scheme is skipped', () => {
    const schemes = { basic: { httpAuthSecurityScheme: { scheme: 'Basic' } }, k: { apiKeySecurityScheme: { location: 'header', name: 'X-Key' } } };
    const out = authFor(card(schemes, [{ schemes: { basic: { list: [] } } }, { schemes: { k: { list: [] } } }]), 's3');
    expect(out.headers).toEqual({ 'X-Key': 's3' });
  });

  test('the client sends the A2A-Version header and the bearer token; a bad token is an AuthenticationError', async () => {
    agent = await startFakeRemote({ token: 'good' });
    const card = await fetchAgentCard(agent.cardUrl);
    const client = new A2AClient({ card, credential: 'good' });
    await client.sendMessage({ message });
    const call = agent.rpc('SendMessage')[0];
    expect(call.headers['a2a-version']).toBe('1.0');
    expect(call.headers.authorization).toBe('Bearer good');

    const bad = new A2AClient({ card, credential: 'bad' });
    const e = await errorOf(bad.sendMessage({ message }));
    expect(e.name).toBe('AuthenticationError');
    expect(e.status).toBe(401);
    expect(e.message).not.toContain('bad');
  });
});

describe('JSON-RPC calls', () => {
  test('SendMessage returns the task, wrapped or bare; GetTask and CancelTask work', async () => {
    for (const wrap of [true, false]) {
      agent = await startFakeRemote({ wrapSendResult: wrap });
      const client = new A2AClient({ card: await fetchAgentCard(agent.cardUrl) });
      const sent = await client.sendMessage({ message, configuration: { returnImmediately: true } });
      expect('task' in sent && sent.task.id).toBe('rt-1');
      expect(agent.rpc('SendMessage')[0].body.params.configuration.returnImmediately).toBe(true);
      expect((await client.getTask('rt-1')).status.state).toBe('TASK_STATE_WORKING');
      expect((await client.cancelTask('rt-1')).status.state).toBe('TASK_STATE_CANCELED');
      await agent.close(); agent = undefined;
    }
  });

  test('a message result comes back as a message', async () => {
    agent = await startFakeRemote();
    agent.messageOnly = true;
    const client = new A2AClient({ card: await fetchAgentCard(agent.cardUrl) });
    const sent = await client.sendMessage({ message });
    expect('message' in sent && sent.message.parts[0]).toEqual({ text: 'Paris.' });
  });

  test('A2A error codes are mapped back to their names', async () => {
    agent = await startFakeRemote();
    const client = new A2AClient({ card: await fetchAgentCard(agent.cardUrl) });
    const missing = await errorOf(client.getTask('nope'));
    expect(missing.name).toBe('TaskNotFoundError');
    expect(missing.code).toBe(-32001);
    expect(missing.message).toBe('TaskNotFoundError: Task not found');
    await client.sendMessage({ message });
    await client.cancelTask('rt-1');
    expect((await errorOf(client.cancelTask('rt-1'))).name).toBe('TaskNotCancelableError');
    expect(errorNameFor(-32009)).toBe('VersionNotSupportedError');
    expect(errorNameFor(-32601)).toBe('MethodNotFoundError');
    expect(errorNameFor(5)).toBeUndefined();
  });

  test('an HTTP error without a JSON-RPC body is an HttpError', async () => {
    agent = await startFakeRemote();
    const client = new A2AClient({ card: await fetchAgentCard(agent.cardUrl) });
    agent.failing = true;
    const e = await errorOf(client.getTask('rt-1'));
    expect(e.name).toBe('HttpError');
    expect(e.status).toBe(500);
  });
});

describe('SubscribeToTask', () => {
  test('yields the task, then the updates, and ends when the agent closes the stream', async () => {
    agent = await startFakeRemote({ streaming: true });
    const client = new A2AClient({ card: await fetchAgentCard(agent.cardUrl) });
    expect(client.streaming).toBe(true);
    await client.sendMessage({ message });
    const events: StreamResponse[] = [];
    const reading = (async () => { for await (const e of client.subscribeToTask('rt-1')) events.push(e); })();
    while (events.length < 1) await new Promise(r => setTimeout(r, 5));
    agent.update('rt-1', { artifacts: [{ artifactId: 'a1', name: 'out', parts: [{ text: 'x' }] }] });
    agent.update('rt-1', { state: 'TASK_STATE_COMPLETED', message: 'done' });
    await reading;
    expect(events.map(e => Object.keys(e)[0])).toEqual(['task', 'artifactUpdate', 'statusUpdate']);
    expect(events[2].statusUpdate!.status.state).toBe('TASK_STATE_COMPLETED');
    expect(agent.rpc('SubscribeToTask')[0].headers.accept).toBe('text/event-stream');
  });

  test('an unknown task is an error, not a stream', async () => {
    agent = await startFakeRemote({ streaming: true });
    const client = new A2AClient({ card: await fetchAgentCard(agent.cardUrl) });
    const e = await errorOf(collect(client.subscribeToTask('nope')));
    expect(e.name).toBe('TaskNotFoundError');
  });

  test('aborting stops the stream', async () => {
    agent = await startFakeRemote({ streaming: true });
    const client = new A2AClient({ card: await fetchAgentCard(agent.cardUrl) });
    await client.sendMessage({ message });
    const abort = new AbortController();
    const reading = collect(client.subscribeToTask('rt-1', abort.signal));
    await new Promise(r => setTimeout(r, 50));
    abort.abort();
    await expect(reading).rejects.toBeDefined();
  });
});

describe('sseData', () => {
  test('parses events split across chunks, CRLF, comments, multi-line data and a missing final blank line', async () => {
    const out = await collect(sseData(stream(
      ': keep-alive\n\ndata: {"a":1}\n\nda', 'ta: one\r\ndata: two\r\n\r\nevent: x\ndata:no-space\n\n', 'data: tail',
    )));
    expect(out).toEqual(['{"a":1}', 'one\ntwo', 'no-space', 'tail']);
  });

  test('a lone CR at the end of a chunk is not an extra blank line', async () => {
    const out = await collect(sseData(stream('data: a\r', '\n\r\ndata: b\r\n\r\n')));
    expect(out).toEqual(['a', 'b']);
  });
});

describe('safety against the remote agent', () => {
  const card = (url: string): any => ({
    name: 'x',
    capabilities: {},
    supportedInterfaces: [{ url, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  });

  test('a credential is not sent over plain http to another machine', () => {
    const e: any = (() => { try { new A2AClient({ card: card('http://agent.example.com/rpc'), credential: 'secret' }); } catch (err) { return err; } })();
    expect(e).toBeInstanceOf(A2AClientError);
    expect(e.name).toBe('AuthenticationError');
    expect(e.message).toContain('agent.example.com');
    expect(e.message).not.toContain('secret');
    expect(() => new A2AClient({ card: card('https://agent.example.com/rpc'), credential: 'secret' })).not.toThrow();
    expect(() => new A2AClient({ card: card('http://127.0.0.1:9/rpc'), credential: 'secret' })).not.toThrow();
    expect(() => new A2AClient({ card: card('http://localhost:9/rpc'), credential: 'secret' })).not.toThrow();
    expect(() => new A2AClient({ card: card('http://agent.example.com/rpc') })).not.toThrow();
    // the interface URL decides, not the card URL
    expect(() => new A2AClient({ card: card('http://agent.example.com/rpc'), cardUrl: 'https://agent.example.com/card.json', credential: 'secret' })).toThrow(/plain http/);
  });

  test('an authenticated call does not follow a redirect', async () => {
    const seen: any[] = [];
    const fetchFn: any = async (url: string, init: any) => {
      seen.push({ url, redirect: init.redirect });
      return new Response('', { status: 307, headers: { location: 'https://elsewhere.example.com/rpc' } });
    };
    const client = new A2AClient({ card: card('https://agent.example.com/rpc'), credential: 'secret', fetch: fetchFn });
    const e = await errorOf(client.getTask('t1'));
    expect(e.message).toMatch(/redirected us \(HTTP 307\)/);
    expect(seen).toEqual([{ url: 'https://agent.example.com/rpc', redirect: 'manual' }]);
    const s = await errorOf(collect(client.subscribeToTask('t1')));
    expect(s.message).toMatch(/redirected us/);
  });

  test('a response over the size limit is refused, declared or not', async () => {
    await expect(readJson(new Response('{"a":1}'))).resolves.toEqual({ a: 1 });
    await expect(readJson(new Response('{"a":"' + 'x'.repeat(100) + '"}'), 50)).rejects.toThrow(/larger than 50 bytes/);
    await expect(readJson(new Response('{}', { headers: { 'content-length': '999999999' } }), 50)).rejects.toThrow(/larger than 50 bytes/);
    const fetchFn = async () => new Response('{"jsonrpc":"2.0","id":1,"result":{}}', { status: 200, headers: { 'content-length': String(MAX_RESPONSE_BYTES + 1) } });
    const client = new A2AClient({ card: card('https://agent.example.com/rpc'), fetch: fetchFn });
    expect((await errorOf(client.getTask('t1'))).message).toMatch(/larger than/);
  });

  test('an event stream line or event that never ends is refused', async () => {
    const chunk = 'x'.repeat(1024 * 1024);
    const endless = (prefix: string) => new ReadableStream({
      start(c) { for (let i = 0; i < 12; i++) c.enqueue(new TextEncoder().encode(prefix + chunk)); c.close(); },
    });
    expect((await errorOf(collect(sseData(endless(''))))).message).toMatch(/line in the event stream is too long/);
    const manyLines = new ReadableStream({
      start(c) { for (let i = 0; i < 12; i++) c.enqueue(new TextEncoder().encode(`data: ${chunk}\n`)); c.close(); },
    });
    expect((await errorOf(collect(sseData(manyLines)))).message).toMatch(/event in the stream is too large/);
  });
});
