// The project registry (projects.json). Keeps each project's team file and Agent Cards in step;
// the rendering is in teamFile.ts and agentCard.ts.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentCard } from '../protocol/index.js';
import { defaultHome, ORCHESTRATOR_LABEL, slugify, writeFileAtomic } from '../shared/index.js';
import { findMemberBySessionId } from './members.js';
import { buildAgentCards, writeRemoteCard, writeTeamArtifacts } from './agentCard.js';
import { renderTeamFile } from './teamFile.js';
import type { AgentRecord, Charter, Project, Member, RemoteInfo, MemberKind } from './types.js';

const MAX_AGENT_RECORDS = 500;

interface StoreFile {
  version: 1;
  projects: Project[];
  agents?: AgentRecord[];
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

  /** The project and member a pane belongs to, if it is in a project. */
  findMembership(sessionId: string): { project: Project; member: Member } | undefined {
    for (const project of this.list()) {
      const member = findMemberBySessionId(project, sessionId);
      if (member) return { project, member };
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

  create(input: { name: string; description?: string; designDoc?: string; context?: string; orchestratorSessionId?: string; orchestratorAgentSessionId?: string; charter?: Charter }): Project {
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
        charter: input.charter,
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
  addMember(
    projectId: string,
    session: Omit<Member, 'addedAt' | 'kind'> & { kind?: MemberKind }
  ): Member {
    if (!session.label?.trim()) throw new Error('label is required');

    return this.mutate((data, touch) => {
      const project = projectIn(data, projectId);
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
      const entry: Member = {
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
   * Adds a remote A2A agent we call as an assignee, or updates it if the label
   * is already a remote member. Its fetched Agent Card becomes the member's
   * agent-card.json.
   */
  addRemoteMember(
    projectId: string,
    input: { label: string; cardUrl: string; card: AgentCard; role?: string; credentialRef?: string; fetchedAt?: string }
  ): Member {
    const label = input.label?.trim();
    if (!label) throw new Error('label is required');
    if (label === ORCHESTRATOR_LABEL) throw new Error('"orchestrator" is reserved; pick another label.');
    return this.mutate((data, touch) => {
      const project = projectIn(data, projectId);
      const sessionId = `remote:${label}`;
      const clash = project.sessions.find(s => s.label === label && s.sessionId !== sessionId);
      if (clash) throw new Error(`${label} is already a member of project ${projectId} (${clash.kind}); pick another label.`);
      const existing = project.sessions.find(s => s.sessionId === sessionId);
      const remote: RemoteInfo = {
        ...existing?.remote,
        cardUrl: input.cardUrl,
        cardFetchedAt: input.fetchedAt ?? new Date().toISOString(),
        ...(input.credentialRef ? { credentialRef: input.credentialRef } : {}),
      };
      const entry: Member = {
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
  setRemoteCard(projectId: string, label: string, card: AgentCard, fetchedAt: string = new Date().toISOString()): Member {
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
      const project = projectIn(data, projectId);
      project.context = context.trim() || undefined;
      touch(project.id);
      return project;
    });
  }

  /** Changes the project's charter in place (and its team file); does nothing for a project without one. */
  updateCharter(projectId: string, change: (charter: Charter) => void): void {
    this.mutate((data, touch) => {
      const charter = projectIn(data, projectId).charter;
      if (!charter) return;
      change(charter);
      touch(projectId);
    });
  }

  /** Records that the orchestrator's pane and session carry their "Orchestrator: <name>" name. */
  markOrchestratorNamed(projectId: string): void {
    this.mutate((data, touch) => {
      const project = projectIn(data, projectId);
      project.orchestratorNamed = true;
      touch(project.id);
    });
  }

  /** Path of the project's shared team file. */
  teamFilePath(projectId: string): string {
    return join(this.home, 'projects', projectId, 'TEAM.md');
  }

  removeMember(projectId: string, sessionId: string): boolean {
    return this.mutate((data, touch) => {
      const project = projectIn(data, projectId);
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
    return this.findMembership(sessionId)?.member.agentSessionId ?? this.agents().find(a => a.sessionId === sessionId)?.agentSessionId;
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
    writeFileAtomic(this.file, JSON.stringify(data, null, 2) + '\n');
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
        if (!existsSync(file) || readFileSync(file, 'utf8') !== text) writeFileAtomic(file, text);
      } catch {
        // The registry is the source of truth; a failed team-file write is not fatal.
      }
    }
  }
}

function projectIn(data: StoreFile, projectId: string): Project {
  const project = data.projects.find(p => p.id === projectId);
  if (!project) throw new Error(`Unknown project: ${projectId}`);
  return project;
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
