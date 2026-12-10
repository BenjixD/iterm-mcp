import type { Caller, TaskService } from '../tasks/index.js';
import type { Args } from '../shared/index.js';
import { EXECUTOR_METHODS, type ExecutorGetTaskParams, type ExecutorListTasksParams, type ExecutorMethod, type ExecutorStopCheckParams, type ExecutorUpdateTaskParams, type ExecutorWaitParams } from '../protocol/index.js';
import { RPC_CODES, RpcError, invalidParams } from './jsonrpc.js';

/**
 * The executor API: the JSON-RPC methods an agent's iterm-mcp process calls to
 * read its tasks, update them and wait for news (agent/getTask, listTasks,
 * updateTask, wait, and stopCheck for a Claude worker's Stop hook), under /_agent/p/<projectId>/<label>/. Each runs
 * TaskService for the caller and returns what the matching task_* tool shows.
 */

export function isExecutorMethod(method: string): method is ExecutorMethod {
  return (EXECUTOR_METHODS as readonly string[]).includes(method);
}

function id(params: Args): string {
  if (typeof params.id !== 'string' || params.id === '') throw invalidParams('id is required');
  return params.id;
}

/** Runs one executor method for `caller`. Rule failures throw plain Errors, which the server turns into JSON-RPC errors. */
export async function runExecutor(service: TaskService, caller: Caller, method: string, params: Args, signal?: AbortSignal): Promise<unknown> {
  switch (method) {
    case 'agent/getTask': {
      const { historyLength } = params as unknown as ExecutorGetTaskParams;
      return service.get(caller, { taskId: id(params), ...(historyLength !== undefined ? { historyLength } : {}) });
    }
    case 'agent/listTasks':
      return service.list(caller, params as ExecutorListTasksParams as Args);
    case 'agent/updateTask': {
      const { state, message, artifacts } = params as unknown as ExecutorUpdateTaskParams;
      return service.update(caller, { taskId: id(params), state, message, artifacts });
    }
    case 'agent/wait': {
      const { taskIds, returnWhen, timeoutSeconds, cursor } = params as ExecutorWaitParams as Args;
      return service.wait(caller, { taskIds, returnWhen, timeoutSeconds, cursor }, signal);
    }
    case 'agent/stopCheck': {
      const { stopHookActive } = params as ExecutorStopCheckParams;
      return service.stopCheck(caller, stopHookActive === true);
    }
    default:
      throw new RpcError(RPC_CODES.MethodNotFound, `Method not found: ${method}`);
  }
}
