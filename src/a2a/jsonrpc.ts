import { A2A_ERROR_CODES, A2AErrorName } from '../protocol/types.js';

/**
 * JSON-RPC 2.0 pieces for the A2A binding (spec section 9): requests,
 * responses and the error codes, including A2A's own (section 5.4).
 */

export type RpcId = string | number | null;

export interface RpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

export const RPC_CODES = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const;

const STANDARD_MESSAGES: Record<number, string> = {
  [RPC_CODES.ParseError]: 'Invalid JSON payload',
  [RPC_CODES.InvalidRequest]: 'Request payload validation error',
  [RPC_CODES.MethodNotFound]: 'Method not found',
  [RPC_CODES.InvalidParams]: 'Invalid parameters',
  [RPC_CODES.InternalError]: 'Internal error',
};

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown[]) {
    super(message);
  }
}

/** An A2A error by name; `reason` in the ErrorInfo detail is the name in UPPER_SNAKE without "Error". */
export function a2aError(name: A2AErrorName, message: string, metadata: Record<string, string> = {}): RpcError {
  const reason = name.replace(/Error$/, '').replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
  return new RpcError(A2A_ERROR_CODES[name], message, [{
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason,
    domain: 'a2a-protocol.org',
    metadata: { ...metadata, timestamp: new Date().toISOString() },
  }]);
}

export function invalidParams(message: string): RpcError {
  return new RpcError(RPC_CODES.InvalidParams, message);
}

/** Turns anything thrown into an RpcError: A2A names at the start of a message, plain errors from the task tools as invalid params. */
export function toRpcError(error: unknown): RpcError {
  if (error instanceof RpcError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const named = /^(\w+Error): ([\s\S]*)$/.exec(message);
  if (named && named[1] in A2A_ERROR_CODES) return a2aError(named[1] as A2AErrorName, named[2]);
  if (error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string') {
    return new RpcError(RPC_CODES.InternalError, STANDARD_MESSAGES[RPC_CODES.InternalError]);
  }
  return invalidParams(message);
}

export function rpcResult(id: RpcId, result: unknown) {
  return { jsonrpc: '2.0' as const, id, result };
}

export function rpcFailure(id: RpcId, error: RpcError) {
  return {
    jsonrpc: '2.0' as const,
    id,
    error: {
      code: error.code,
      message: error.message || STANDARD_MESSAGES[error.code] || 'Error',
      ...(error.data ? { data: error.data } : {}),
    },
  };
}

/** Checks the request envelope. Throws InvalidRequest (id null) if it is not a single JSON-RPC 2.0 request with an id. */
export function parseRequest(body: unknown): RpcRequest {
  const r = body as Partial<RpcRequest> | null;
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new RpcError(RPC_CODES.InvalidRequest, 'Request payload validation error: expected one JSON-RPC request object (batches are not supported)');
  if (r.jsonrpc !== '2.0') throw new RpcError(RPC_CODES.InvalidRequest, 'Request payload validation error: jsonrpc must be "2.0"');
  if (typeof r.method !== 'string' || r.method === '') throw new RpcError(RPC_CODES.InvalidRequest, 'Request payload validation error: method is required');
  if (typeof r.id !== 'string' && typeof r.id !== 'number') throw new RpcError(RPC_CODES.InvalidRequest, 'Request payload validation error: id must be a string or a number');
  if (r.params !== undefined && (r.params === null || typeof r.params !== 'object' || Array.isArray(r.params))) {
    throw new RpcError(RPC_CODES.InvalidRequest, 'Request payload validation error: params must be an object');
  }
  return r as RpcRequest;
}
