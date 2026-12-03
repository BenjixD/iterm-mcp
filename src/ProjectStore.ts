import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Persistent registry that groups iTerm sessions into "projects".
 *
 * Stored as JSON in $ITERM_MCP_HOME/projects.json (default ~/.iterm-mcp), so
 * projects survive MCP server restarts and are shared by every Claude session
 * that talks to this server — the orchestrator and the workers it launches.
 */

export type SessionKind = 'agent' | 'shell';

export interface ProjectSession {
  sessionId: string;
  label: string;
  kind: SessionKind;
  workingDirectory?: string;
  briefPath?: string;
  notes?: string;
  addedAt: string;
}

export interface Project {
  id: string;
  name: string;
  description?: string;
  designDoc?: string;
  createdAt: string;
  sessions: ProjectSession[];
}

interface StoreFile {
  version: 1;
  projects: Project[];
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

  requireProject(projectId: string): Project {
    const project = this.get(projectId);
    if (!project) {
      throw new Error(`Unknown project: ${projectId}. Use list_projects to see existing projects.`);
    }
    return project;
  }

  create(input: { name: string; description?: string; designDoc?: string }): Project {
    const name = input.name?.trim();
    if (!name) throw new Error('Project name is required');

    return this.mutate(data => {
      const base = slugify(name);
      let id = base;
      for (let n = 2; data.projects.some(p => p.id === id); n++) {
        id = `${base}-${n}`;
      }
      const project: Project = {
        id,
        name,
        description: input.description || undefined,
        designDoc: input.designDoc || undefined,
        createdAt: new Date().toISOString(),
        sessions: [],
      };
      data.projects.push(project);
      return project;
    });
  }

  /** Adds a session to a project, or updates it if it is already there. */
  addSession(
    projectId: string,
    session: Omit<ProjectSession, 'addedAt' | 'kind'> & { kind?: SessionKind }
  ): ProjectSession {
    if (!session.label?.trim()) throw new Error('label is required');

    return this.mutate(data => {
      const project = data.projects.find(p => p.id === projectId);
      if (!project) throw new Error(`Unknown project: ${projectId}`);

      // A pane belongs to at most one project.
      for (const other of data.projects) {
        if (other !== project) {
          other.sessions = other.sessions.filter(s => s.sessionId !== session.sessionId);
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

  removeSession(projectId: string, sessionId: string): boolean {
    return this.mutate(data => {
      const project = data.projects.find(p => p.id === projectId);
      if (!project) throw new Error(`Unknown project: ${projectId}`);
      const before = project.sessions.length;
      project.sessions = project.sessions.filter(s => s.sessionId !== sessionId);
      return project.sessions.length !== before;
    });
  }

  delete(projectId: string): Project {
    return this.mutate(data => {
      const index = data.projects.findIndex(p => p.id === projectId);
      if (index === -1) throw new Error(`Unknown project: ${projectId}`);
      const [removed] = data.projects.splice(index, 1);
      return removed;
    });
  }

  private read(): StoreFile {
    if (!existsSync(this.file)) return { version: 1, projects: [] };
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      return { version: 1, projects: Array.isArray(parsed.projects) ? parsed.projects : [] };
    } catch (error) {
      throw new Error(`Could not read ${this.file}: ${(error as Error).message}`);
    }
  }

  private mutate<T>(fn: (data: StoreFile) => T): T {
    const data = this.read();
    const result = fn(data);
    mkdirSync(this.home, { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    renameSync(tmp, this.file);
    return result;
  }
}

function stripUndefined<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
