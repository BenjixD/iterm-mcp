// The shapes of what projects.json stores.
import type { Retire, RoleKind } from './roleKind.js';

/**
 * 'remote': an A2A agent outside iTerm. It has no pane:
 * its sessionId is a placeholder `remote:<label>` and is never typed into.
 */
export type MemberKind = 'agent' | 'shell' | 'remote';

/** What iterm-mcp knows about a remote member. */
export interface RemoteInfo {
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

/** How workers' permission prompts are handled; one mode per team (design: docs/plans/team-templates.md section 6). */
export type ApprovalMode = 'approve-all' | 'orchestrator-only' | 'everywhere';

/** Which agent CLI runs a member. */
type AgentCommand = 'claude' | 'opencode';

/** Where a charter member is: not started, running, or finished and closed (can be resumed). */
export type CharterMemberState = 'planned' | 'active' | 'retired';

/** How to bring a retired member back with its conversation (`claude --resume <sessionId>`, `opencode --session <sessionId>`). */
export interface ResumeInfo {
  agent: AgentCommand;
  sessionId: string;
  branch?: string;
  retiredAt: string;
  /** The last task message, one sentence. */
  summary?: string;
}

/** A git worktree the server made for a member. */
export interface WorktreeInfo {
  path: string;
  branch: string;
  /** The repository (its main checkout) the worktree belongs to. */
  repo: string;
}

/** One member of the approved team, from its template. */
export interface CharterMember {
  /** The label the member launches under (`coder-1`). */
  id: string;
  role: string;
  kind?: RoleKind;
  /** Absent: the default worker model. */
  model?: string;
  /** Absent: launch_agents' default (`$ITERM_MCP_AGENT_COMMAND`, else the orchestrator's own CLI). */
  agent?: AgentCommand;
  worktree: boolean;
  /** Ids this member reviews or challenges. */
  checks: string[];
  /** Ids it may `task_send` directly besides the orchestrator and its reviewer links (`linksOf`); the pair is symmetric. Absent: none. */
  talksTo?: string[];
  start: 'now' | 'on-demand';
  /** Closes when its task is done, or stays. Absent: its kind's default, else the team's (`resolveRetire`). */
  retire?: Retire;
  /** The template's text for this member: placed at the top of its brief. */
  context?: string;
  state: CharterMemberState;
  /** Set once retired. */
  resume?: ResumeInfo;
}

export type DestinationService = 'slack' | 'jira' | 'confluence' | 'github';

/** Where the communicator may post, per service (`slack`: `channels`, `dm`, `threads-only`; `jira`: `site`, `project`, `epic`, `backlog`, `issue-types`, `may`; ...). A service with nothing is draft only. */
export type Destinations = Partial<Record<DestinationService, Record<string, string | string[] | boolean>>>;

/** The team the user approved: a copy of a template's settings and members, kept in projects.json and rendered into TEAM.md. */
export interface Charter {
  /** The template's name. */
  template: string;
  approval: ApprovalMode;
  retire: Retire;
  /** Posting outside the team (Slack, Atlassian, GitHub comments): the communicator asks the user (`ask`) or not (`auto`). */
  external: 'ask' | 'auto';
  /** MCP server names that count as outside the team. */
  externalTools: string[];
  /** Tool globs of those servers that may run without asking. */
  externalRead: string[];
  /** Where the communicator may post; absent or empty: it only drafts. */
  destinations?: Destinations;
  /** The template's text before its first member, copied as the team rules. */
  rules?: string;
  /** What the orchestrator changed from the template, one line each. */
  changes?: string[];
  /** When the user approved it (ISO 8601). */
  approvedAt?: string;
  members: CharterMember[];
}

export interface Member {
  sessionId: string;
  label: string;
  kind: MemberKind;
  /** Only for kind 'remote'. */
  remote?: RemoteInfo;
  workingDirectory?: string;
  briefPath?: string;
  /** What this member is responsible for; shown in the team file. */
  role?: string;
  /** Developer, research, ...: starts its pane and session name. Absent: "Worker". */
  roleKind?: RoleKind;
  notes?: string;
  /** The agent's own session id, for opencode workers (passed as --session). */
  agentSessionId?: string;
  /** Claude workers: the conversation id given at launch (`--session-id`), so `claude --resume <id>` can bring it back. */
  claudeSessionId?: string;
  /** What the member can do, set at launch; shown in its Agent Card and the roster. */
  skills?: ProjectSkill[];
  /** What was applied at launch, so a relaunch starts the same way: the model, the agent CLI, the approval mode and the worktree. */
  model?: string;
  command?: string;
  approval?: ApprovalMode;
  worktree?: WorktreeInfo;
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
  /** The orchestrator's pane and session were renamed "Orchestrator: <name>" (done once, so a later name the user chose stays). */
  orchestratorNamed?: true;
  /** A2A contextId shared by the project's context message and, by default, its tasks. A UUID; projects saved before it existed get one on load. */
  contextId?: string;
  /** The approved team, when the project was created from a template. */
  charter?: Charter;
  createdAt: string;
  sessions: Member[];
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
