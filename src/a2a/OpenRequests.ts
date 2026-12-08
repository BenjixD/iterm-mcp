import type { ServerResponse } from 'node:http';
import type { TokenCheck } from '../auth/TokenStore.js';
import { sendUnauthorized } from './http.js';

/**
 * The requests the server is serving (streams, held SendMessage calls,
 * agent/wait), each with the token that let it in. A token is checked when a
 * request starts and again every `pollMs` while it is open: once the token is
 * revoked, rotated out after its grace window or expired, the request ends
 * with 401 (or, for a stream that has started, is closed).
 */

export interface OpenRequest {
  projectId: string;
  token: string;
  res: ServerResponse;
  controller: AbortController;
}

export class OpenRequests {
  private readonly requests = new Set<OpenRequest>();
  private sweeper: NodeJS.Timeout | undefined;

  constructor(
    private readonly checkToken: (projectId: string, token: string) => TokenCheck,
    private readonly pollMs: number,
  ) {}

  get size(): number {
    return this.requests.size;
  }

  add(request: OpenRequest): void {
    this.requests.add(request);
    this.sweeper ??= setInterval(() => this.sweep(), this.pollMs).unref();
  }

  remove(request: OpenRequest): void {
    this.requests.delete(request);
    if (this.requests.size === 0) this.stopSweeping();
  }

  /** Aborts every open request (the server is closing). */
  abortAll(): void {
    this.stopSweeping();
    for (const request of this.requests) request.controller.abort();
  }

  private stopSweeping(): void {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = undefined;
  }

  private sweep(): void {
    // A timer callback that throws takes the whole daemon down; a failed look (a file being replaced) is retried on the next tick.
    try {
      const checks = new Map<string, TokenCheck>();
      for (const request of [...this.requests]) {
        const key = `${request.projectId}\n${request.token}`;
        let check = checks.get(key);
        if (!check) {
          check = this.checkToken(request.projectId, request.token);
          checks.set(key, check);
        }
        if (check.status !== 'valid') this.cutOff(request, check.status === 'expired');
      }
    } catch {
      // retried on the next tick
    }
  }

  private cutOff(request: OpenRequest, expired: boolean): void {
    this.remove(request);
    if (!request.res.headersSent) sendUnauthorized(request.res, request.token, expired);
    request.controller.abort();
    if (request.res.headersSent && !request.res.writableEnded) request.res.end();
  }
}
