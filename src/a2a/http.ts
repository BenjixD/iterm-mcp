import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

/** Small HTTP helpers of the A2A server: JSON answers, request bodies, bearer tokens. Nothing A2A-specific. */

const MAX_BODY_BYTES = 1024 * 1024;

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.writableEnded) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

/** The whole request body. Throws an error with status 413 past MAX_BODY_BYTES. */
export async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** The token of an `Authorization: Bearer <token>` header. */
export const bearerToken = (req: IncomingMessage) => /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];

/** Compares two secrets in constant time. */
export function sameSecret(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

/** Answers 401. `expired` says the token was valid once. */
export function sendUnauthorized(res: ServerResponse, token: string | undefined, expired = false): void {
  if (expired) return sendJson(res, 401, { error: 'Token expired' }, { 'WWW-Authenticate': 'Bearer error="invalid_token", error_description="expired"' });
  sendJson(res, 401, { error: token ? 'Invalid or revoked token' : 'Missing bearer token' }, {
    'WWW-Authenticate': token ? 'Bearer realm="a2a", error="invalid_token"' : 'Bearer realm="a2a"',
  });
}
