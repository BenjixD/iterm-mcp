// Workers do their task; the orchestrator orchestrates. The tools that launch, close or reconfigure agents and projects are refused to a worker pane.
import { callerAgentSessionId, normalizeSessionId } from '../../terminal/index.js';
import { type Project, ProjectStore } from '../../projects/index.js';
import type { Args } from './shared.js';
import { ownPane } from './orchestratorPane.js';

/** Each refused tool and what it would let a worker do: "Workers can't <this>". */
const REFUSED: Readonly<Record<string, string>> = {
  launch_agents: 'launch agents',
  launch_agent: 'launch agents',
  relaunch_agent: 'relaunch agents',
  set_agent_model: "switch an agent's model",
  close_session: 'close panes',
  close_sessions: 'close panes',
  close_window: 'close windows',
  create_project: 'create projects',
  set_project_context: 'change the project context',
  delete_project: 'delete projects',
  add_session_to_project: 'change who is in a project',
  remove_session_from_project: 'change who is in a project',
  add_remote_agent: 'add remote agents',
  a2a_issue_token: 'manage tokens',
  a2a_revoke_token: 'manage tokens',
  a2a_list_tokens: 'manage tokens',
};

/** Tools that type into a pane: refused only for another agent's pane (work is handed over with task_send, which follows the charter's links). */
const TYPES_INTO_PANE = ['write_to_terminal', 'send_control_character', 'send_keys', 'send_to_sessions'];

const askOrchestrator = (what: string) => new Error(`Workers can't ${what}; ask the orchestrator with task_send.`);

/** Who is calling, as far as the server is sure: its pane (never one guessed from focus) and its opencode session. */
interface Caller {
  pane?: string;
  agentSessionId?: string;
}

function certainCaller(): Caller {
  const own = ownPane();
  return { pane: own.guessed ? undefined : own.pane, agentSessionId: callerAgentSessionId() };
}

/**
 * True for a registered agent member of a project, when the caller is not the
 * orchestrator of any project. A caller the registry doesn't know (a Claude
 * Code session outside any project, an unknown pane) is not a worker.
 */
function isWorker({ pane, agentSessionId }: Caller, projects: Project[]): boolean {
  if (!pane && !agentSessionId) return false;
  const is = (sessionId: string | undefined, agentId: string | undefined) => Boolean((pane && sessionId === pane) || (agentSessionId && agentId === agentSessionId));
  if (projects.some(p => is(p.orchestratorSessionId, p.orchestratorAgentSessionId))) return false;
  return projects.some(p => p.sessions.some(m => m.kind === 'agent' && is(m.sessionId, m.agentSessionId)));
}

/** The panes a call to a pane-typing tool names; undefined is the default pane, which the writer takes from the focus when the caller's own is unknown. */
function targetPanes(name: string, args: Args): Array<string | undefined> {
  const raw = name === 'send_to_sessions' ? (Array.isArray(args.messages) ? args.messages.map((m: any) => m?.sessionId) : []) : [args.sessionId];
  return raw.map(value => {
    try {
      return normalizeSessionId(value);
    } catch {
      return undefined; // the handler reports an invalid id
    }
  });
}

/**
 * Throws if `name` is a tool a worker may not use and the caller is a worker
 * of a project. The orchestrator, and callers that are no known worker pane,
 * keep every tool. Pane-typing tools are refused only for the pane of another
 * agent or of an orchestrator, never for a shell pane or the worker's own. Without a sessionId the writer takes the focused pane, so a worker whose own pane is unknown must name one.
 */
export function refuseWorker(name: string, args: Args, caller?: Caller, store: ProjectStore = new ProjectStore()): void {
  const refused = REFUSED[name];
  if (!refused && !TYPES_INTO_PANE.includes(name)) return;
  const who = caller ?? certainCaller();
  const projects = store.list();
  if (!isWorker(who, projects)) return;
  if (refused) throw askOrchestrator(refused);
  const agentPanes = new Set(projects.flatMap(p => [...(p.orchestratorSessionId ? [p.orchestratorSessionId] : []), ...p.sessions.filter(m => m.kind === 'agent').map(m => m.sessionId)]));
  const targets = targetPanes(name, args);
  if (targets.some(id => id !== undefined && id !== who.pane && agentPanes.has(id))) throw askOrchestrator("type into another agent's pane");
  if (!who.pane && targets.some(id => id === undefined)) throw askOrchestrator('type into the focused pane (name a shell pane with sessionId)');
}
