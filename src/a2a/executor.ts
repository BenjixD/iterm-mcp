import type TaskService from '../tasks/TaskService.js';
import type { Caller } from '../tasks/TaskService.js';
import type { Args } from '../shared/args.js';
import { EXECUTOR_METHODS } from './contracts.js';
import type { ExecutorGetTaskParams, ExecutorListTasksParams, ExecutorMethod, ExecutorUpdateTaskParams, ExecutorWaitParams } from './contracts.js';
import { RPC_CODES, RpcError, invalidParams } from './jsonrpc.js';

/**
 * The executor API (docs/a2a-binding.md): what an agent hosted by the daemon
 * calls to read its tasks, update them and wait for news, as JSON-RPC methods
 * under /_agent/p/<projectId>/<label>/ (server.ts authenticates the member).
 * Each method runs the task rules of TaskService for the caller and returns
 * exactly what the matching task_* tool returned before: agent/getTask the
 * task_get view, agent/listTasks the task_list result, agent/updateTask the
 * task_update result and agent/wait the task_wait result.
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
    default:
      throw new RpcError(RPC_CODES.MethodNotFound, `Method not found: ${method}`);
  }
}
