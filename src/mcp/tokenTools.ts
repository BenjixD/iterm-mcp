// The a2a_issue_token, a2a_revoke_token and a2a_list_tokens MCP tools (orchestrator only), on top of the token store.
import TaskTools from './TaskTools.js';
import { memberHttpUrl } from '../protocol/contracts.js';
import { ensureDaemon } from '../a2a/daemonClient.js';
import { membersOf } from '../projects/members.js';
import { TokenStore, issueRemoteToken, listTokens, revokeRemoteToken } from '../auth/TokenStore.js';
import { ORCHESTRATOR_LABEL } from '../shared/ids.js';

/**
 * The a2a_issue_token, a2a_revoke_token and a2a_list_tokens MCP tools, on top
 * of the TokenStore. They run in the iterm-mcp process, as a
 * client of the daemon, like the task tools.
 */

export const TOKEN_TOOL_NAMES = ['a2a_issue_token', 'a2a_revoke_token', 'a2a_list_tokens'] as const;
type TokenToolName = (typeof TOKEN_TOOL_NAMES)[number];

export function isTokenTool(name: string): name is TokenToolName {
  return (TOKEN_TOOL_NAMES as readonly string[]).includes(name);
}

const VERBS: Record<TokenToolName, string> = { a2a_issue_token: 'issue', a2a_revoke_token: 'revoke', a2a_list_tokens: 'list' };

/**
 * The a2a_issue_token, a2a_revoke_token and a2a_list_tokens tools. Only the
 * project's orchestrator may call them (the caller is the pane the call comes
 * from). Issuing starts the daemon if needed and returns the token once, with
 * its expiry and where to reach the team.
 */
export async function runTokenTool(name: TokenToolName, args: Record<string, unknown>, tasks: TaskTools = new TaskTools(), ensure: typeof ensureDaemon = ensureDaemon): Promise<Record<string, unknown>> {
  const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
  if (!projectId) throw new Error('projectId is required');
  const label = typeof args.label === 'string' ? args.label.trim() : '';
  if (name !== 'a2a_list_tokens' && !label) throw new Error('label is required');
  const caller = tasks.caller(projectId);
  if (caller.label !== ORCHESTRATOR_LABEL) throw new Error(`Not allowed: only the orchestrator of project ${projectId} can ${VERBS[name]} tokens.`);
  const tokens = new TokenStore(tasks.projects.home);

  if (name === 'a2a_list_tokens') {
    return { projectId, tokens: listTokens(tasks.projects, tokens, projectId) };
  }
  if (name === 'a2a_revoke_token') {
    return { projectId, label, revoked: revokeRemoteToken(tasks.projects, tokens, projectId, label) };
  }
  const role = typeof args.role === 'string' ? args.role : undefined;
  const { token, created, expiresAt, previousValidUntil } = issueRemoteToken(tasks.projects, tokens, projectId, label, role, {
    ...(args.ttlDays !== undefined ? { ttlDays: args.ttlDays as number } : {}),
    ...(args.graceMinutes !== undefined ? { graceMinutes: args.graceMinutes as number } : {}),
  });
  const result: Record<string, unknown> = {
    projectId,
    label,
    token,
    expiresAt,
    scheme: 'Bearer',
    note: `Shown once; only its hash is kept. It expires at ${expiresAt}; issue again before then to rotate it. ${previousValidUntil ? `The previous token of ${label} keeps working until ${previousValidUntil}.` : 'Issuing again gives a new token and keeps this one working for the grace window.'} Send it as "Authorization: Bearer <token>". Requests from it are tasks from this remote member.`,
    newMember: created,
    ...(previousValidUntil ? { previousTokenValidUntil: previousValidUntil } : {}),
  };
  try {
    const { port } = await ensure({ home: tasks.projects.home });
    const template = memberHttpUrl(port, projectId, 'MEMBER').replace('MEMBER', '<member>');
    result.agentUrlTemplate = template;
    result.cardUrlTemplate = `${template}.well-known/agent-card.json`;
    result.members = membersOf(tasks.projects.requireProject(projectId)).filter(member => member.kind === 'agent').map(member => member.label);
  } catch (error) {
    result.warning = `The token is issued, but the A2A daemon could not be started: ${(error as Error).message}`;
  }
  return result;
}
