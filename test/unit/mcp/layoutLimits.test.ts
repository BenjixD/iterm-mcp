import { describe, expect, test } from '@jest/globals';
import { layoutLimitsFromEnv } from '../../../src/mcp/handlers/panes.js';

describe('layoutLimitsFromEnv', () => {
  test('defaults to 6 workers per tab and a 60x10 floor', () => {
    expect(layoutLimitsFromEnv({})).toEqual({ maxWorkersPerTab: 6, minWorkerColumns: 60, minWorkerRows: 10 });
  });

  test('reads the three variables, ignoring invalid values', () => {
    expect(layoutLimitsFromEnv({ ITERM_MCP_MAX_WORKERS_PER_TAB: '4', ITERM_MCP_MIN_WORKER_COLUMNS: '70', ITERM_MCP_MIN_WORKER_ROWS: 'x' }))
      .toEqual({ maxWorkersPerTab: 4, minWorkerColumns: 70, minWorkerRows: 10 });
    expect(layoutLimitsFromEnv({ ITERM_MCP_MAX_WORKERS_PER_TAB: '0' }).maxWorkersPerTab).toBe(6);
  });
});
