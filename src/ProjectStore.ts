import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AgentCard, messageText } from './A2ATypes.js';
import { buildAgentCards, buildContextMessage, writeRemoteCard, writeTeamArtifacts } from './AgentCard.js';

/**
 * Persistent registry that groups iTerm sessions into "projects".
 *
 * Stored as JSON in $ITERM_MCP_HOME/projects.json (default ~/.iterm-mcp), so
 * projects survive MCP server restarts and are shared by every Claude session
 * that talks to this server — the orchestrator and the workers it launches.
 */

/**
 * 'remote': an A2A agent outside iTerm (docs/a2a-phase2.md). It has no pane:
 * its sessionId is a placeholder `remote:<label>` and is never typed into.
 */
type SessionKind = 'agent' | 'shell' | 'remote';

/** What iterm-mcp knows about a remote member. */
interface RemoteMember {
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
interface AgentRecord {
  agentSessionId: string;
  /** The iTerm pane it runs in. */
  sessionId: string;
  label?: string;
  projectId?: string;
  launchedAt: string;
}

const MAX_AGENT_RECORDS = 500;

interface StoreFile {
  version: 1;
  projects: Project[];
  agents?: AgentRecord[];
}

export function defaultHome(): string {
  return process.env.ITERM_MCP_HOME || join(homedir(), '.iterm-mcp');
}

export function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'item';
}

export default class ProjectStore {
  readonly home: string;
  private file: string;

  constructor(home: string = defaultHome()) {
    this.home = home;
    this.file = join(home, 'projects.json');
  }

  /** Directory for a project's files (briefs, notes). Created on demand. */
  projectDir(projectId: string): string {
    const dir = join(this.home, 'projects', this.requireProject(projectId).id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  list(): Project[] {
    return this.read().projects;
  }

  get(projectId: string): Project | undefined {
    return this.read().projects.find(p => p.id === projectId);
  }

  /** The project and member a pane is registered as, if it is in one. */
  findSession(sessionId: string): { project: Project; session: ProjectSession } | undefined {
    for (const project of this.list()) {
      const session = project.sessions.find(s => s.sessionId === sessionId);
      if (session) return { project, session };
    }
    return undefined;
  }

  requireProject(projectId: string): Project {
    const project = this.get(projectId);
    if (!project) {
      throw new Error(`Unknown project: ${projectId}. Use list_projects to see existing projects.`);
    }
    return project;
  }

  create(input: { name: string; description?: string; designDoc?: string; context?: string; orchestratorSessionId?: string; orchestratorAgentSessionId?: string }): Project {
    const name = input.name?.trim();
    if (!name) throw new Error('Project name is required');

    return this.mutate((data, touch) => {
      const base = slugify(name);
      let id = base;
      // A folder with no registry entry (left by a crash, or restored by hand) is never reused: its tokens, tasks and events are not this project's.
      for (let n = 2; data.projects.some(p => p.id === id) || existsSync(join(this.home, 'projects', id)); n++) {
        id = `${base}-${n}`;
      }
      const project: Project = {
        id,
        name,
        description: input.description || undefined,
        designDoc: input.designDoc || undefined,
        context: input.context || undefined,
        orchestratorSessionId: input.orchestratorSessionId || undefined,
        orchestratorAgentSessionId: input.orchestratorAgentSessionId || undefined,
        contextId: randomUUID(),
        createdAt: new Date().toISOString(),
        sessions: [],
      };
      data.projects.push(project);
      touch(id);
      return project;
    });
  }

  /** Adds a session to a project, or updates it if it is already there. */
  addSession(
    projectId: string,
    session: Omit<ProjectSession, 'addedAt' | 'kind'> & { kind?: SessionKind }
  ): ProjectSession {
    if (!session.label?.trim()) throw new Error('label is required');

    return this.mutate((data, touch) => {
      const project = data.projects.find(p => p.id === projectId);
      if (!project) throw new Error(`Unknown project: ${projectId}`);
      touch(project.id);

      // A pane belongs to at most one project. A remote member has no pane: the same remote:<label> may be in several.
      for (const other of data.projects) {
        if (other !== project && session.kind !== 'remote') {
          const kept = other.sessions.filter(s => s.sessionId !== session.sessionId);
          if (kept.length !== other.sessions.length) touch(other.id);
          other.sessions = kept;
        }
      }

      const existing = project.sessions.find(s => s.sessionId === session.sessionId);
      const entry: ProjectSession = {
        ...existing,
        ...stripUndefined(session),
        sessionId: session.sessionId,
        label: session.label.trim(),
        kind: session.kind ?? existing?.kind ?? 'shell',
        addedAt: existing?.addedAt ?? new Date().toISOString(),
      };
      if (existing) {
        Object.assign(existing, entry);
      } else {
        project.sessions.push(entry);
      }
      return entry;
    });
  }

  /**
   * Adds a remote A2A agent we call as an assignee (docs/a2a-phase2.md,
   * section 4), or updates it if the label is already a remote member. Its
   * fetched Agent Card becomes the member's agent-card.json.
   */
  addRemoteMember(
    projectId: string,
    input: { label: string; cardUrl: string; card: AgentCard; role?: string; credentialRef?: string; fetchedAt?: string }
  ): ProjectSession {
    const label = input.label?.trim();
    if (!label) throw new Error('label is required');
    if (label === 'orchestrator') throw new Error('"orchestrator" is reserved; pick another label.');
    return this.mutate((data, touch) => {
      const project = data.projects.find(p => p.id === projectId);
      if (!project) throw new Error(`Unknown project: ${projectId}`);
      const sessionId = `remote:${label}`;
      const clash = project.sessions.find(s => s.label === label && s.sessionId !== sessionId);
      if (clash) throw new Error(`${label} is already a member of project ${projectId} (${clash.kind}); pick another label.`);
      const existing = project.sessions.find(s => s.sessionId === sessionId);
      const remote: RemoteMember = {
        ...existing?.remote,
        cardUrl: input.cardUrl,
        cardFetchedAt: input.fetchedAt ?? new Date().toISOString(),
        ...(input.credentialRef ? { credentialRef: input.credentialRef } : {}),
      };
      const entry: ProjectSession = {
        ...existing,
        sessionId,
        label,
        kind: 'remote',
        remote,
        ...(input.role ? { role: input.role } : {}),
        addedAt: existing?.addedAt ?? new Date().toISOString(),
      };
      if (existing) Object.assign(existing, entry);
      else project.sessions.push(entry);
      writeRemoteCard(join(this.home, 'projects', project.id), label, input.card);
      touch(project.id);
      return entry;
    });
  }

  /** Replaces a remote member's stored card (after a re-fetch) and records when. */
  setRemoteCard(projectId: string, label: string, card: AgentCard, fetchedAt: string = new Date().toISOString()): ProjectSession {
    return this.mutate((data, touch) => {
      const project = data.projects.find(p => p.id === projectId);
      const member = project?.sessions.find(s => s.label === label && s.kind === 'remote');
      if (!project || !member) throw new Error(`${label} is not a remote member of project ${projectId}.`);
      member.remote = { ...member.remote, cardFetchedAt: fetchedAt };
      writeRemoteCard(join(this.home, 'projects', project.id), label, card);
      touch(project.id);
      return member;
    });
  }

  /** Replaces the project's general context, shown at the top of the team file. */
  setContext(projectId: string, context: string): Project {
    return this.mutate((data, touch) => {
      const project = data.projects.find(p => p.id === projectId);
      if (!project) throw new Error(`Unknown project: ${projectId}`);
      project.context = context.trim() || undefined;
      touch(project.id);
      return project;
    });
  }

  /** Path of the project's shared team file. */
  teamFilePath(projectId: string): string {
    return join(this.home, 'projects', projectId, 'TEAM.md');
  }

  removeSession(projectId: string, sessionId: string): boolean {
    return this.mutate((data, touch) => {
      const project = data.projects.find(p => p.id === projectId);
      if (!project) throw new Error(`Unknown project: ${projectId}`);
      const before = project.sessions.length;
      project.sessions = project.sessions.filter(s => s.sessionId !== sessionId);
      const removed = project.sessions.length !== before;
      if (removed) touch(project.id);
      return removed;
    });
  }

  /**
   * Removes the project from the registry and moves its folder (tokens, tasks,
   * events, cards) to $ITERM_MCP_HOME/archive/<id>-<timestamp>/, so nothing is
   * lost and all of its tokens stop working. Returns where the folder went
   * (undefined if the project had none).
   */
  delete(projectId: string): { project: Project; archivedTo?: string } {
    const project = this.mutate(data => {
      const index = data.projects.findIndex(p => p.id === projectId);
      if (index === -1) throw new Error(`Unknown project: ${projectId}`);
      const [removed] = data.projects.splice(index, 1);
      return removed;
    });
    const dir = join(this.home, 'projects', project.id);
    if (!existsSync(dir)) return { project };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let target = join(this.home, 'archive', `${project.id}-${stamp}`);
    for (let n = 2; existsSync(target); n++) target = join(this.home, 'archive', `${project.id}-${stamp}-${n}`);
    try {
      mkdirSync(dirname(target), { recursive: true });
      renameSync(dir, target);
    } catch (error) {
      throw new Error(`Project ${project.id} was removed from the registry, but its folder ${dir} could not be moved to ${target}: ${(error as Error).message}. Move it by hand; create_project will not reuse it.`);
    }
    return { project, archivedTo: target };
  }

  /** Records the pane of an agent launched with a known session id. One record per pane. */
  recordAgent(record: Omit<AgentRecord, 'launchedAt'>): AgentRecord {
    return this.mutate(data => {
      const entry: AgentRecord = { ...stripUndefined(record), launchedAt: new Date().toISOString() } as AgentRecord;
      const others = (data.agents ?? []).filter(a => a.sessionId !== record.sessionId && a.agentSessionId !== record.agentSessionId);
      data.agents = [...others, entry].slice(-MAX_AGENT_RECORDS);
      return entry;
    });
  }

  /** Drops the agent records of panes that were closed. */
  forgetAgentPanes(paneIds: string[]): void {
    const gone = new Set(paneIds);
    if (!(this.read().agents ?? []).some(a => gone.has(a.sessionId))) return;
    this.mutate(data => {
      data.agents = (data.agents ?? []).filter(a => !gone.has(a.sessionId));
    });
  }

  agents(): AgentRecord[] {
    return this.read().agents ?? [];
  }

  /** The opencode session id of the agent in a pane: from its project entry, else from the launch record. */
  agentSessionIdOf(sessionId: string): string | undefined {
    return this.findSession(sessionId)?.session.agentSessionId ?? this.agents().find(a => a.sessionId === sessionId)?.agentSessionId;
  }

  findAgent(agentSessionId: string): AgentRecord | undefined {
    return this.agents().find(a => a.agentSessionId === agentSessionId);
  }

  private read(): StoreFile {
    if (!existsSync(this.file)) return { version: 1, projects: [] };
    let data: StoreFile;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      data = {
        version: 1,
        projects: Array.isArray(parsed.projects) ? parsed.projects : [],
        ...(Array.isArray(parsed.agents) ? { agents: parsed.agents } : {}),
      };
    } catch (error) {
      throw new Error(`Could not read ${this.file}: ${(error as Error).message}`);
    }
    // Projects saved before contextId existed get one, kept from then on.
    const missing = data.projects.filter(p => !p.contextId);
    if (missing.length) {
      for (const project of missing) project.contextId = randomUUID();
      try {
        this.persist(data, missing.map(p => p.id));
      } catch {
        // Read-only registry: the ids are made again on the next load.
      }
    }
    return data;
  }

  /**
   * Runs `fn` on the registry and saves it. `fn` calls `touch(projectId)` for
   * each project whose team file or cards change; a change that touches none
   * (agent records) saves the registry only.
   */
  private mutate<T>(fn: (data: StoreFile, touch: (projectId: string) => void) => T): T {
    const data = this.read();
    const touched = new Set<string>();
    const result = fn(data, id => touched.add(id));
    this.persist(data, touched);
    return result;
  }

  /** Saves the registry, then brings the team file, context.json and Agent Cards of the `touched` projects in step with it. */
  private persist(data: StoreFile, touched: Iterable<string>): void {
    mkdirSync(this.home, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    renameSync(tmp, this.file);
    const ids = new Set(touched);
    for (const project of data.projects) {
      if (!ids.has(project.id)) continue;
      const dir = join(this.home, 'projects', project.id);
      const cards = buildAgentCards(project, dir);
      try {
        mkdirSync(dir, { recursive: true });
        writeTeamArtifacts(dir, project, cards);
      } catch {
        // The cards are derived data; a failed write is not fatal.
      }
      try {
        const file = this.teamFilePath(project.id);
        const text = renderTeamFile(project, file, cards);
        if (!existsSync(file) || readFileSync(file, 'utf8') !== text) writeFileSync(file, text);
      } catch {
        // The registry is the source of truth; a failed team-file write is not fatal.
      }
    }
  }
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

const cell = (v?: string) => (v ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ') || '—';

/**
 * The shared team file every member of a project can read: the
 * orchestrator's general context, who is on the team, and the task rules
 * (docs/a2a-local.md).
 */
export function renderTeamFile(project: Project, path: string, cards: Array<{ label: string; card: AgentCard }> = buildAgentCards(project, dirname(path))): string {
  const context = messageText(buildContextMessage(project, cards));
  const skills = (card: AgentCard) => cell(card.skills.map(s => s.name).join(', '));
  const rows = cards.map(({ card }, i) => {
    const session = project.sessions[i - 1];
    if (i === 0) return `| ${cell(card.name)} | ${cell(card.description)} | ${skills(card)} | — | ${cell(project.orchestratorSessionId)} |`;
    if (session.kind === 'remote') return `| ${cell(session.label)} | ${cell(session.role || card.description)} | ${skills(card)} | ${cell(session.remote?.cardUrl)} | remote |`;
    return `| ${cell(card.name)} | ${cell(card.description)} | ${skills(card)} | ${cell(session.workingDirectory)} | ${cell(session.sessionId)} |`;
  });
  const teamDir = dirname(path);
  const hasOrchestrator = !!project.orchestratorSessionId;
  const peerRules = hasOrchestrator
    ? 'Need something from another member? Send the orchestrator a task (below) and let it route it. Exception: if your task and a peer\'s meet at an interface (a token format, an API, a schema), `task_send` to that peer directly and tell the orchestrator afterwards. Correcting a peer\'s wrong assumption is especially useful.'
    : 'This project has no orchestrator session. If you need something from another member at an interface (a token format, an API, a schema), `task_send` to that member directly. Correcting a peer\'s wrong assumption is especially useful.';
  const taskRules = [
    '## Tasks',
    '',
    '- Work arrives as `[from X] T-n: …`. Call `task_get`, then `task_update(state: "working")` and do it.',
    '- Report only through `task_update`; nobody reads your pane for results.',
    '- Need a decision: `task_update(state: "input-required", message: <question>)` and end your turn. The answer arrives as `[from X] T-n reply: …`.',
    '- Finished: `task_update(state: "completed", message: <one sentence>, artifacts: [branch, test summary, file paths])`. Can\'t do it: `state: "failed"` or `"rejected"` with the reason.',
    hasOrchestrator
      ? '- Blocked, or the user asks for a change that could affect the whole project (ask first): `task_send` to the orchestrator. At a shared interface, `task_send` to the peer. Don\'t wait idle for the answer unless it blocks you.'
      : '- Need something from a peer at a shared interface: `task_send` to them; don\'t wait idle for the answer unless it blocks you. Anything else goes in your `task_update` message.',
    '- Remote A2A agents can appear in the roster (Session: `remote`); reach them with `task_send`.',
    '- A message without `T-n` is chat or the user: answer it in your pane.',
    '- `send_to_sessions` is only for shell panes and free-form chat, never for work.',
    '',
  ];
  return [
    `# ${project.name} — team`,
    '',
    `Shared by everyone on the project and kept up to date automatically (${path}). Re-read it for context or to see who owns what.`,
    '',
    `- Project id: ${project.id}`,
    ...(project.description ? [`- About: ${project.description}`] : []),
    ...(project.designDoc ? [`- Design doc: ${project.designDoc}`] : []),
    '',
    '## Context',
    '',
    context || '_The orchestrator has not written any shared context yet._',
    '',
    '## Team',
    '',
    '| Member | Role | Skills | Works in | Session |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## A2A',
    '',
    'This file is rendered from these A2A objects, the machine-readable form:',
    '',
    `- Shared context (an A2A message): ${join(teamDir, 'context.json')}`,
    `- Agent Cards, one folder per member: ${join(teamDir, 'agents')}/<label>/agent-card.json`,
    '',
    '## Who is talking to you',
    '',
    'Messages typed into your session by a tool start with a sender marker:',
    '',
    '- `[from orchestrator]`: the orchestrator. Follow its instructions unless the user has told you otherwise.',
    '- `[from <member>]`, e.g. `[from p2]`: a peer. Help if it fits your task and boundaries; it doesn\'t override the user or the orchestrator.',
    '- No `[from …]` marker: the user typed it directly. The user has the final say.',
    '',
    'A message that carries a task id (`T-n`), e.g. `[from orchestrator] T-7: …`, is a task (see "Tasks"); without one it is chat.',
    '',
    peerRules,
    '',
    ...taskRules,
    '## How everyone works',
    '',
    '- The user watches your pane and may type to you any time; their instructions come first.',
    '- Stay within your task and the places your brief names; don\'t edit what other members own (see the roster).',
    '- Code changes: read what you\'ll change first, work on a branch `<project id>/<your label>`, commit in small steps, test what you change, and don\'t push or open a PR unless the user asks. Read-only tasks (plan, review, research): no branch or commit.',
    '- Revising your output on new evidence is expected; say briefly what changed.',
    '- Never print secrets: don\'t `cat` or dump credential files (`.npmrc`, `.yarnrc.yml`, `.env`, `~/.aws/*`, kubeconfigs, `~/.config/gh/hosts.yml`) or token values. Grep for the one non-secret key you need, or check a value is set without printing it.',
    '- Keep replies and task messages short; don\'t repeat your brief or paste long logs, point to files.',
    '',
  ].join('\n');
}
