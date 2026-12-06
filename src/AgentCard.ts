import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  A2A_PROTOCOL_VERSION, AgentCard, AgentSkill, JSONRPC_BINDING, Message, TEAM_EXTENSION_URI, memberInterfaceUrl,
} from './A2ATypes.js';
import type ProjectStore from './ProjectStore.js';
import type { Project, ProjectSession, ProjectSkill } from './ProjectStore.js';
import { slugify } from './ProjectStore.js';

/**
 * The team in A2A form (docs/a2a-design.md, "The team in A2A form"): an Agent
 * Card for every member and the shared context as a Message. TEAM.md is
 * rendered from them, and they are written next to it:
 *
 *   <project dir>/context.json
 *   <project dir>/agents/<label>/agent-card.json
 *
 * Cards hold no pane ids, paths or other local data; those stay in projects.json.
 * Their one interface is JSON-RPC, with a placeholder URL: the daemon serves
 * the card with its real address (src/a2a/servedCard.ts).
 *
 * A remote member we call (kind 'remote' with a cardUrl) has the card it
 * published instead: fetched once, stored as its agent-card.json, and
 * re-fetched by refreshCard when older than a day.
 */

export const ORCHESTRATOR_LABEL = 'orchestrator';
export const ORCHESTRATOR_ROLE = 'Plans the work, assigns tasks, answers questions and coordinates the team';

const MODES = ['text/plain', 'application/json'];

let cachedVersion: string | undefined;

/** iterm-mcp's own version, read once from package.json (one level above build/ and src/). */
export function packageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) version = pkg.version;
  } catch {
    // Not found: a placeholder keeps the card valid.
  }
  cachedVersion = version;
  return version;
}

/** Folder name for a member's card: its label, made safe as one path segment. */
export function cardFolder(label: string): string {
  const encoded = encodeURIComponent(label);
  return /^\.+$/.test(encoded) ? encoded.replace(/\./g, '%2E') : encoded;
}

/** Path of a member's card, relative to the project folder. */
export function cardRelativePath(label: string): string {
  return `agents/${cardFolder(label)}/agent-card.json`;
}

const nonEmptyStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map(v => v.trim()) : [];

/**
 * Checks the `skills` argument of launch_agent(s) and relaunch_agent:
 * [{ id?, name, description, tags?, examples? }]. Undefined stays undefined.
 */
export function parseSkills(value: unknown): ProjectSkill[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error('skills must be an array of { id?, name, description, tags?, examples? }');
  return value.map((raw, i) => {
    const s = (raw ?? {}) as Record<string, unknown>;
    const name = typeof s.name === 'string' ? s.name.trim() : '';
    const description = typeof s.description === 'string' ? s.description.trim() : '';
    if (!name) throw new Error(`skills[${i}].name is required`);
    if (!description) throw new Error(`skills[${i}].description is required`);
    const id = typeof s.id === 'string' ? s.id.trim() : '';
    const tags = nonEmptyStrings(s.tags);
    const examples = nonEmptyStrings(s.examples);
    return { ...(id ? { id } : {}), name, description, ...(tags.length ? { tags } : {}), ...(examples.length ? { examples } : {}) };
  });
}

function memberDescription(member: ProjectSession | typeof ORCHESTRATOR_LABEL): string {
  if (typeof member === 'string') return ORCHESTRATOR_ROLE;
  return member.role?.trim() || member.notes?.trim() || (member.kind === 'shell' ? 'Shell pane' : member.kind === 'remote' ? 'Remote A2A agent' : 'Agent worker');
}

function skillsFor(project: Project, member: ProjectSession | typeof ORCHESTRATOR_LABEL, label: string, description: string): AgentSkill[] {
  const given = typeof member === 'string' ? [] : member.skills ?? [];
  if (!given.length) {
    return [{ id: label, name: label, description, tags: [project.id, typeof member === 'string' ? 'orchestrator' : 'worker'] }];
  }
  const used = new Set<string>();
  return given.map(s => {
    const base = s.id?.trim() || slugify(s.name);
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    const tags = nonEmptyStrings(s.tags);
    const examples = nonEmptyStrings(s.examples);
    return {
      id,
      name: s.name,
      description: s.description,
      tags: tags.length ? tags : [project.id, 'worker'],
      ...(examples.length ? { examples } : {}),
    };
  });
}

/** Writes the card a remote member published, as its agent-card.json under the project folder `dir`. */
export function writeRemoteCard(dir: string, label: string, card: AgentCard): void {
  writeAtomic(join(dir, cardRelativePath(label)), JSON.stringify(card, null, 2) + '\n');
}

/** The stored card of a remote member, or undefined if there is none yet. */
export function readRemoteCard(dir: string, label: string): AgentCard | undefined {
  try {
    const card = JSON.parse(readFileSync(join(dir, cardRelativePath(label)), 'utf8'));
    return card && typeof card === 'object' && Array.isArray(card.supportedInterfaces) ? card as AgentCard : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Agent Card of one member: a project session, or "orchestrator" for the
 * orchestrator's. `stored` is the card a remote member published; it is used
 * as it is.
 */
export function buildAgentCard(project: Project, member: ProjectSession | typeof ORCHESTRATOR_LABEL, stored?: AgentCard): AgentCard {
  if (stored && typeof member !== 'string' && member.kind === 'remote') return stored;
  const label = typeof member === 'string' ? member : member.label;
  const description = memberDescription(member);
  return {
    name: label,
    description,
    supportedInterfaces: [{
      url: memberInterfaceUrl(project.id, label),
      protocolBinding: JSONRPC_BINDING,
      protocolVersion: A2A_PROTOCOL_VERSION,
    }],
    version: packageVersion(),
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [{
        uri: TEAM_EXTENSION_URI,
        description: 'iterm-mcp team membership: the project this agent belongs to, and whether it is the orchestrator or a worker.',
        required: false,
        params: { projectId: project.id, member: typeof member === 'string' ? 'orchestrator' : 'worker' },
      }],
    },
    defaultInputModes: [...MODES],
    defaultOutputModes: [...MODES],
    skills: skillsFor(project, member, label, description),
  };
}

/** Every member's card, the orchestrator's first. Pass the project folder `dir` to use the stored cards of remote members. */
export function buildAgentCards(project: Project, dir?: string): Array<{ label: string; card: AgentCard }> {
  return [
    { label: ORCHESTRATOR_LABEL, card: buildAgentCard(project, ORCHESTRATOR_LABEL) },
    ...project.sessions.map(s => ({
      label: s.label,
      card: buildAgentCard(project, s, dir && s.kind === 'remote' ? readRemoteCard(dir, s.label) : undefined),
    })),
  ];
}

/** The shared context as an A2A Message: the context markdown, then the project and its members as data. Pass `cards` if you have built them already. */
export function buildContextMessage(project: Project, cards: Array<{ label: string; card: AgentCard }> = buildAgentCards(project)): Message {
  const context = project.context?.trim();
  return {
    messageId: randomUUID(),
    ...(project.contextId ? { contextId: project.contextId } : {}),
    role: 'ROLE_USER',
    extensions: [TEAM_EXTENSION_URI],
    parts: [
      ...(context ? [{ text: context, mediaType: 'text/markdown' }] : []),
      {
        data: {
          project: {
            id: project.id,
            name: project.name,
            ...(project.description ? { description: project.description } : {}),
            ...(project.designDoc ? { designDoc: project.designDoc } : {}),
          },
          members: cards.map(({ label, card }) => ({
            label,
            role: card.description,
            card: cardRelativePath(label),
          })),
        },
        mediaType: 'application/json',
      },
    ],
  };
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  renameSync(tmp, file);
}

/**
 * Writes context.json and every member's agent-card.json under `dir` (the
 * project folder), atomically, and deletes the card folders of members that
 * are gone. context.json keeps its messageId until its content changes.
 * Pass `cards` if you have built them already.
 */
export function writeTeamArtifacts(dir: string, project: Project, cards: Array<{ label: string; card: AgentCard }> = buildAgentCards(project, dir)): void {
  for (const { label, card } of cards) {
    const file = join(dir, cardRelativePath(label));
    const text = JSON.stringify(card, null, 2) + '\n';
    if (!existsSync(file) || readFileSync(file, 'utf8') !== text) writeAtomic(file, text);
  }

  const agentsDir = join(dir, 'agents');
  const keep = new Set(cards.map(c => cardFolder(c.label)));
  if (existsSync(agentsDir)) {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !keep.has(entry.name) && existsSync(join(agentsDir, entry.name, 'agent-card.json'))) {
        rmSync(join(agentsDir, entry.name), { recursive: true, force: true });
      }
    }
  }

  const contextFile = join(dir, 'context.json');
  const message = buildContextMessage(project, cards);
  try {
    const { messageId: _old, ...before } = JSON.parse(readFileSync(contextFile, 'utf8'));
    const { messageId: _new, ...after } = message;
    if (JSON.stringify(before) === JSON.stringify(after)) return;
  } catch {
    // No readable context.json yet: write the new one.
  }
  writeAtomic(contextFile, JSON.stringify(message, null, 2) + '\n');
}

const CARD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** True if a remote member's card was never fetched or is older than a day. */
export function cardIsStale(member: ProjectSession, now: number = Date.now()): boolean {
  const fetched = Date.parse(member.remote?.cardFetchedAt ?? '');
  return !(now - fetched < CARD_MAX_AGE_MS);
}

export interface RefreshCardOptions {
  fetch?: typeof fetch;
  now?: () => number;
  /** Re-fetch even if the stored card is fresh. */
  force?: boolean;
}

/**
 * Re-fetches a remote member's card if it is older than a day (or `force`)
 * and stores it. Returns the card in use. If the fetch fails the stored card
 * stays, and the error is thrown only when there is none.
 */
export async function refreshCard(projects: ProjectStore, projectId: string, label: string, options: RefreshCardOptions = {}): Promise<AgentCard | undefined> {
  const member = projects.requireProject(projectId).sessions.find(s => s.label === label && s.kind === 'remote');
  if (!member?.remote?.cardUrl) throw new Error(`${label} is not a remote member of project ${projectId} with a card URL.`);
  const now = options.now?.() ?? Date.now();
  const dir = join(projects.home, 'projects', projectId);
  const stored = readRemoteCard(dir, label);
  if (stored && !options.force && !cardIsStale(member, now)) return stored;
  try {
    const { fetchAgentCard } = await import('./a2a/client.js');
    const card = await fetchAgentCard(member.remote.cardUrl, { fetch: options.fetch });
    projects.setRemoteCard(projectId, label, card, new Date(now).toISOString());
    return card;
  } catch (error) {
    if (!stored) throw error;
    return stored;
  }
}
