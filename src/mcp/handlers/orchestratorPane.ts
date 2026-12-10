// Which pane a layout is planned against: the caller's own, or an error, never a guess.
import { checkClaimedPane, orchestratorAgent } from '../../agents/index.js';
import { callerAgentSessionId, callerSessionId, callerSource } from '../../terminal/index.js';

const FIND_OWN_PANE = 'Your pane is the one marked isSelf in list_sessions (not if selfGuessed), else the one titled "OC | <your session title>". Don\'t take it from $ITERM_SESSION_ID in your shell: under opencode that is the pane of the shared opencode service.';

export interface Deps {
  agentSessionId: () => string | undefined;
  serverIsOpencode: () => boolean;
  ownPane: () => string | undefined;
  source: () => string | undefined;
  checkClaimed: (agentSessionId: string, pane: string) => Promise<string | undefined>;
}

const defaultDeps: Deps = {
  agentSessionId: callerAgentSessionId,
  serverIsOpencode: () => orchestratorAgent() === 'opencode',
  ownPane: callerSessionId,
  source: callerSource,
  checkClaimed: (agentSessionId, pane) => checkClaimedPane(agentSessionId, pane),
};

/**
 * The caller's own pane, if the server knows it. A server that runs in the
 * caller's pane (Claude Code) knows it from its environment. opencode shares
 * one server between sessions, so there ITERM_SESSION_ID is the pane of the
 * shared service: the pane counts only if found for this session (registry,
 * title: certain; focus: `guessed`). `pane` is undefined when it is unknown.
 */
export function ownPane(deps: Deps = defaultDeps): { pane?: string; guessed?: boolean } {
  const own = deps.ownPane();
  if (deps.agentSessionId() === undefined && !deps.serverIsOpencode()) return { pane: own };
  const source = deps.source();
  if (own && (source === 'registry' || source === 'title')) return { pane: own };
  if (own && source === 'focus') return { pane: own, guessed: true };
  return {};
}

/**
 * The orchestrator's pane, whose size a layout is planned against. A server
 * that runs in the caller's pane (Claude Code) knows it from its environment.
 * opencode shares one server between sessions, so ITERM_SESSION_ID and the
 * frontmost window say nothing about the caller: the pane must be one the
 * server found for this session (registry, title, focus) or one the caller
 * passed that checks out. Otherwise this throws and says how to pass it.
 */
export async function orchestratorPane(claimed: string | undefined, deps: Deps = defaultDeps): Promise<{ pane?: string; note?: string }> {
  const agentSessionId = deps.agentSessionId();
  if (claimed) {
    const problem = agentSessionId ? await deps.checkClaimed(agentSessionId, claimed) : undefined;
    if (problem) throw new Error(`Can't plan the layout against ${claimed} as your pane: ${problem}. ${FIND_OWN_PANE}`);
    return { pane: claimed };
  }
  const own = ownPane(deps);
  if (own.pane) return own.guessed ? { pane: own.pane, note: 'Your pane was guessed from the focused pane.' } : { pane: own.pane };
  if (agentSessionId === undefined && !deps.serverIsOpencode()) return { pane: undefined };
  throw new Error(`Can't tell which pane is yours (opencode shares one server between sessions), so no layout was planned. Pass it: orchestratorSessionId for launch_agents, sessionId for create_session. ${FIND_OWN_PANE}`);
}
