import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool } from '../../../src/mcp/handlers/index.js';
import { refuseWorker } from '../../../src/mcp/handlers/workerGuard.js';
import { ProjectStore } from '../../../src/projects/index.js';
import { withCaller } from '../../../src/terminal/index.js';

const ORCH = 'ORCH-PANE';
const OTHER_ORCH = 'OTHER-ORCH-PANE';
const CODER = 'CODER-PANE';
const PEER = 'PEER-PANE';
const SHELL = 'SHELL-PANE';
const STRANGER = 'STRANGER-PANE';

const REFUSED_TOOLS: Array<[string, string]> = [
  ['launch_agents', 'launch agents'],
  ['launch_agent', 'launch agents'],
  ['relaunch_agent', 'relaunch agents'],
  ['set_agent_model', "switch an agent's model"],
  ['close_session', 'close panes'],
  ['close_sessions', 'close panes'],
  ['close_window', 'close windows'],
  ['create_project', 'create projects'],
  ['set_project_context', 'change the project context'],
  ['delete_project', 'delete projects'],
  ['add_session_to_project', 'change who is in a project'],
  ['remove_session_from_project', 'change who is in a project'],
  ['add_remote_agent', 'add remote agents'],
  ['a2a_issue_token', 'manage tokens'],
  ['a2a_revoke_token', 'manage tokens'],
  ['a2a_list_tokens', 'manage tokens'],
];
const TYPING_TOOLS = ['write_to_terminal', 'send_control_character', 'send_keys', 'send_to_sessions'];

const SAVED = { home: process.env.ITERM_MCP_HOME, pane: process.env.ITERM_SESSION_ID };
let home: string;
let store: ProjectStore;

const workerMessage = (what: string) => `Workers can't ${what}; ask the orchestrator with task_send.`;
const argsFor = (tool: string, sessionId: string): Record<string, unknown> => (tool === 'send_to_sessions' ? { messages: [{ sessionId, text: 'hi' }] } : { sessionId });
const refusal = (tool: string, args: Record<string, unknown>, pane: string | undefined, agentSessionId?: string) => {
  try {
    refuseWorker(tool, args, { pane, agentSessionId }, store);
  } catch (e) {
    return (e as Error).message;
  }
  return undefined;
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'iterm-mcp-guard-'));
  process.env.ITERM_MCP_HOME = home;
  delete process.env.ITERM_SESSION_ID;
  store = new ProjectStore(home);
  store.create({ name: 'Crew', orchestratorSessionId: ORCH, orchestratorAgentSessionId: 'ses_orch' });
  store.addMember('crew', { sessionId: CODER, label: 'coder', kind: 'agent', agentSessionId: 'ses_coder' });
  store.addMember('crew', { sessionId: PEER, label: 'peer', kind: 'agent' });
  store.addMember('crew', { sessionId: SHELL, label: 'logs', kind: 'shell' });
  store.create({ name: 'Other', orchestratorSessionId: OTHER_ORCH });
});

afterEach(() => {
  for (const [key, value] of [['ITERM_MCP_HOME', SAVED.home], ['ITERM_SESSION_ID', SAVED.pane]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

describe('a worker pane', () => {
  test.each(REFUSED_TOOLS)('cannot use %s', (tool, what) => {
    expect(refusal(tool, {}, CODER)).toBe(workerMessage(what));
  });

  test('the tool is refused before its handler runs, for a pane found in the registry', async () => {
    await withCaller({ sessionId: CODER, agentSessionId: 'ses_x', source: 'registry' }, async () => {
      await expect(runTool('delete_project', { projectId: 'crew' })).rejects.toThrow(workerMessage('delete projects'));
    });
    expect(store.get('crew')).toBeDefined();
  });

  test('cannot type into another agent\'s pane or an orchestrator\'s, with any pane-typing tool', () => {
    for (const tool of TYPING_TOOLS) {
      expect(refusal(tool, argsFor(tool, PEER), CODER)).toBe(workerMessage("type into another agent's pane"));
      expect(refusal(tool, argsFor(tool, ORCH), CODER)).toBe(workerMessage("type into another agent's pane"));
      expect(refusal(tool, argsFor(tool, `w0t1p2:${OTHER_ORCH}`), CODER)).toBe(workerMessage("type into another agent's pane"));
    }
  });

  test('may type into a shell pane, its own pane, a pane that is in no project, or the default pane', () => {
    for (const tool of TYPING_TOOLS) {
      for (const target of [SHELL, CODER, STRANGER]) expect(refusal(tool, argsFor(tool, target), CODER)).toBeUndefined();
      expect(refusal(tool, tool === 'send_to_sessions' ? { messages: [{ text: 'hi' }] } : {}, CODER)).toBeUndefined();
    }
  });

  test('without a sessionId the writer takes the focused pane: refused when the worker\'s own pane is unknown, open when it is known', () => {
    for (const tool of TYPING_TOOLS) {
      const args = tool === 'send_to_sessions' ? { messages: [{ text: 'hi' }] } : {};
      expect(refusal(tool, args, undefined, 'ses_coder')).toBe(workerMessage('type into the focused pane (name a shell pane with sessionId)'));
      expect(refusal(tool, argsFor(tool, SHELL), undefined, 'ses_coder')).toBeUndefined();
      expect(refusal(tool, args, CODER)).toBeUndefined();
    }
  });

  test('keeps the tools that read, list and create panes, and the task tools', () => {
    for (const tool of ['read_terminal_output', 'wait_for_sessions', 'list_sessions', 'list_projects', 'get_project', 'create_session', 'create_sessions', 'task_send', 'task_update', 'task_wait']) {
      expect(refusal(tool, { sessionId: PEER }, CODER)).toBeUndefined();
    }
  });

  test('under opencode it is known by its agent session when its pane is unknown', () => {
    expect(refusal('close_sessions', {}, undefined, 'ses_coder')).toBe(workerMessage('close panes'));
    expect(refusal('close_sessions', {}, undefined, 'ses_unknown')).toBeUndefined();
  });

  test('under opencode a call from its agent session is refused inside withCaller, even when the pane is only a guess', async () => {
    await withCaller({ sessionId: STRANGER, agentSessionId: 'ses_coder', source: 'focus' }, async () => {
      await expect(runTool('delete_project', { projectId: 'crew' })).rejects.toThrow(workerMessage('delete projects'));
    });
    expect(store.get('crew')).toBeDefined();
  });
});

describe('callers that keep every tool', () => {
  test('the orchestrator of a project, by pane or by opencode session', () => {
    for (const [tool] of REFUSED_TOOLS) {
      expect(refusal(tool, {}, ORCH)).toBeUndefined();
      expect(refusal(tool, {}, undefined, 'ses_orch')).toBeUndefined();
    }
    for (const tool of TYPING_TOOLS) expect(refusal(tool, argsFor(tool, PEER), ORCH)).toBeUndefined();
  });

  test('a pane that is no known worker, a shell member, and a caller with no pane at all', () => {
    for (const [tool] of REFUSED_TOOLS) {
      expect(refusal(tool, {}, STRANGER)).toBeUndefined();
      expect(refusal(tool, {}, SHELL)).toBeUndefined();
      expect(refusal(tool, {}, undefined)).toBeUndefined();
    }
    for (const tool of TYPING_TOOLS) expect(refusal(tool, argsFor(tool, PEER), STRANGER)).toBeUndefined();
  });

  test('a session outside any project can run the tool, and so can the orchestrator through runTool', async () => {
    await withCaller({ sessionId: STRANGER, agentSessionId: 'ses_stranger', source: 'registry' }, () => runTool('delete_project', { projectId: 'other' }));
    expect(store.get('other')).toBeUndefined();
    await withCaller({ sessionId: ORCH, agentSessionId: 'ses_orch', source: 'registry' }, () => runTool('delete_project', { projectId: 'crew' }));
    expect(store.get('crew')).toBeUndefined();
  });

  test('the orchestrator of a project that also has a member row in another is never a worker', () => {
    store.addMember('other', { sessionId: 'LEAD-PANE', label: 'lead', kind: 'agent' });
    store.create({ name: 'Third', orchestratorSessionId: 'LEAD-PANE' });
    expect(refusal('delete_project', {}, 'LEAD-PANE')).toBeUndefined();
  });
});
