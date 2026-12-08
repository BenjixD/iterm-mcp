import { join } from 'node:path';
import { readRemoteCard } from '../projects/agentCard.js';
import { findMemberByLabel } from '../projects/members.js';
import type ProjectStore from '../projects/ProjectStore.js';
import type { Member } from '../projects/types.js';
import type { AgentCard } from '../protocol/types.js';
import { fetchAgentCard } from './A2AClient.js';

const CARD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** True if a remote member's card was never fetched or is older than a day. */
function cardIsStale(member: Member, now: number = Date.now()): boolean {
  const fetched = Date.parse(member.remote?.cardFetchedAt ?? '');
  return !(now - fetched < CARD_MAX_AGE_MS);
}

interface RefreshCardOptions {
  fetch?: typeof fetch;
  now?: () => number;
}

/**
 * Re-fetches a remote member's card if it is older than a day and stores it. Returns the card in use. If the fetch fails the stored card
 * stays, and the error is thrown only when there is none.
 */
export async function refreshCard(projects: ProjectStore, projectId: string, label: string, options: RefreshCardOptions = {}): Promise<AgentCard | undefined> {
  const member = findMemberByLabel(projects.requireProject(projectId), label);
  if (member?.kind !== 'remote' || !member.remote?.cardUrl) throw new Error(`${label} is not a remote member of project ${projectId} with a card URL.`);
  const now = options.now?.() ?? Date.now();
  const dir = join(projects.home, 'projects', projectId);
  const stored = readRemoteCard(dir, label);
  if (stored && !cardIsStale(member, now)) return stored;
  try {
    const card = await fetchAgentCard(member.remote.cardUrl, { fetch: options.fetch });
    projects.setRemoteCard(projectId, label, card, new Date(now).toISOString());
    return card;
  } catch (error) {
    if (!stored) throw error;
    return stored;
  }
}
