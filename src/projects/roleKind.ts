// The kind of role an agent has in a project (developer, research, ...): chosen, or guessed from its label and role. It names the agent's pane and session.

export const ROLE_KINDS = ['orchestrator', 'developer', 'research', 'reviewer', 'communicator', 'watcher'] as const;

export type RoleKind = (typeof ROLE_KINDS)[number];

const TITLES: Record<RoleKind, string> = {
  orchestrator: 'Orchestrator',
  developer: 'Developer',
  research: 'Research',
  reviewer: 'Reviewer',
  communicator: 'Communicator',
  watcher: 'Watcher',
};

/** What a name says for an agent without a kind. */
const FALLBACK_TITLE = 'Worker';

/** How a kind reads at the start of a name; "Worker" when there is none. */
export function roleTitle(kind?: RoleKind): string {
  return kind ? TITLES[kind] : FALLBACK_TITLE;
}

/**
 * A kind as the caller gave it ("developer", "Developer"; "worker" means none).
 * Undefined when it is absent; throws on a word that is not a kind.
 */
export function parseRoleKind(value: unknown): RoleKind | undefined {
  if (value === undefined || value === null) return undefined;
  const word = String(value).trim().toLowerCase();
  if (word === '' || word === FALLBACK_TITLE.toLowerCase()) return undefined;
  const kind = ROLE_KINDS.find(k => k === word);
  if (!kind) throw new Error(`roleKind must be one of ${ROLE_KINDS.join(', ')} (or leave it out), not "${String(value)}"`);
  return kind;
}

/** Words that mark a kind. A word is a run of letters or digits in a label, or a word of the role sentence. */
const WORDS: Array<[RoleKind, RegExp]> = [
  ['orchestrator', /^(orchestrat\w*|coordinator|metaorc)$/],
  ['developer', /^(coders?|dev\w*|impl\w*|engineer\w*|programmer\w*)$/],
  ['research', /^(research\w*|investigat\w*|explor\w*|analy[sz]\w*|scout\w*)$/],
  ['reviewer', /^(review\w*|audit\w*|qa|critic\w*|adversar\w*|verif\w*)$/],
  ['communicator', /^(comm?unicat\w*|slack|jira|confluence|atlassian|notif\w*|liaison)$/],
  ['watcher', /^(watch\w*|monitor\w*|observ\w*)$/],
];

/** The kind the first word that names one points to, or undefined. */
function kindOfWords(text: string): RoleKind | undefined {
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!word) continue;
    const hit = WORDS.find(([, pattern]) => pattern.test(word));
    if (hit) return hit[0];
  }
  return undefined;
}

/**
 * Guesses a kind: from the label (`coder-api` is a developer), else from the
 * role line. The first word that names a kind wins, so `research-adversary`
 * is research (the researcher's challenger), while a lone `adversary` is a
 * reviewer.
 */
export function inferRoleKind(label: string | undefined, role?: string): RoleKind | undefined {
  return kindOfWords(label ?? '') ?? kindOfWords(role ?? '');
}

/** The kind to use: the one given, else the guess; undefined means "Worker". */
export function resolveRoleKind(explicit: RoleKind | undefined, label: string | undefined, role?: string): RoleKind | undefined {
  return explicit ?? inferRoleKind(label, role);
}

/** Reviewers and watchers wait for work by design: no alarm for waiting (whether they close when done is `resolveRetire`). */
export function isOnCallKind(kind: RoleKind | undefined): boolean {
  return kind === 'reviewer' || kind === 'watcher';
}

/** Whether a finished member's pane closes (`close`) or stays open for the next task (`keep`). */
export type Retire = 'close' | 'keep';

/**
 * What a member does when its task is done: its own `retire` wins over its kind's default (developer and research
 * close; reviewer, watcher and communicator stay on call; any other follows the team's). A team that keeps
 * (`retire: keep`) keeps everyone.
 */
export function resolveRetire(team: Retire, member: { retire?: Retire; kind?: RoleKind }): Retire {
  if (team === 'keep') return 'keep';
  if (member.retire) return member.retire;
  switch (member.kind) {
    case 'developer':
    case 'research':
      return 'close';
    case 'reviewer':
    case 'watcher':
    case 'communicator':
      return 'keep';
    default:
      return team;
  }
}
