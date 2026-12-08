// The shapes of what projects.json stores.

/**
 * 'remote': an A2A agent outside iTerm (docs/a2a-phase2.md). It has no pane:
 * its sessionId is a placeholder `remote:<label>` and is never typed into.
 */
export type SessionKind = 'agent' | 'shell' | 'remote';

/** What iterm-mcp knows about a remote member. */
export interface RemoteMember {
  /** Its Agent Card URL, for an assignee we call. Absent for a remote that only sends (token holder). */
  cardUrl?: string;
  /** macOS Keychain item (service "iterm-mcp-a2a", account) holding the credential we send it. Never the credential itself. */
  credentialRef?: string;
  /** When its card was last fetched (ISO 8601). */
  cardFetchedAt?: string;
}

/** A skill a member advertises in its Agent Card (A2A AgentSkill). Missing id and tags are filled in when the card is built. */
export interface ProjectSkill {
  id?: string;
  name: string;
  description: string;
  tags?: string[];
  examples?: string[];
}

export interface ProjectSession {
  sessionId: string;
  label: string;
  kind: SessionKind;
  /** Only for kind 'remote'. */
  remote?: RemoteMember;
  workingDirectory?: string;
  briefPath?: string;
  /** What this member is responsible for; shown in the team file. */
  role?: string;
  notes?: string;
  /** The agent's own session id, for opencode workers (passed as --session). */
  agentSessionId?: string;
  /** What the member can do, set at launch; shown in its Agent Card and the roster. */
  skills?: ProjectSkill[];
  addedAt: string;
}

export interface Project {
  id: string;
  name: string;
  description?: string;
  designDoc?: string;
  /** General context the orchestrator wrote for the whole team (markdown). */
  context?: string;
  /** The pane that created the project and coordinates it. */
  orchestratorSessionId?: string;
  /** The orchestrator's opencode session id, when it runs in opencode. */
  orchestratorAgentSessionId?: string;
  /** A2A contextId shared by the project's context message and, by default, its tasks. A UUID; projects saved before it existed get one on load. */
  contextId?: string;
  createdAt: string;
  sessions: ProjectSession[];
}

/**
 * An agent this server launched with a session id it chose (opencode), so a
 * call carrying that id can be traced to its pane, in a project or not.
 */
export interface AgentRecord {
  agentSessionId: string;
  /** The iTerm pane it runs in. */
  sessionId: string;
  label?: string;
  projectId?: string;
  launchedAt: string;
}
