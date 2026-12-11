// The charter as text for TEAM.md: the hierarchy, and the rules in plain words; pure.
import { ORCHESTRATOR_LABEL } from '../shared/index.js';
import { describeDestinations } from './destinations.js';
import { resolveRetire, type RoleKind } from './roleKind.js';
import type { Charter, CharterMember } from './types.js';

const split = (id: string) => {
  const match = /^(.*)-(\d+)$/.exec(id);
  return match ? { base: match[1], n: Number(match[2]) } : undefined;
};

/** `coder-1`, `coder-2`, `coder-3` as `coder-1..3`; other ids as they are. */
function collapse(ids: string[]): string {
  const out: string[] = [];
  for (let i = 0; i < ids.length;) {
    const first = split(ids[i]);
    let j = i;
    while (first && j + 1 < ids.length) {
      const next = split(ids[j + 1]);
      if (!next || next.base !== first.base || next.n !== split(ids[j])!.n + 1) break;
      j++;
    }
    out.push(j > i ? `${ids[i]}..${split(ids[j])!.n}` : ids[i]);
    i = j + 1;
  }
  return out.join(', ');
}

/** user, orchestrator, then each member (a `-1..n` group on one line); a member that checks others shows as "checked by" on them. */
export function renderHierarchy(charter: Charter): string {
  const checkedBy = new Map<string, string[]>();
  for (const member of charter.members) {
    for (const target of member.checks) checkedBy.set(target, [...(checkedBy.get(target) ?? []), member.id]);
  }
  const lines: Array<{ ids: string[] }> = [];
  for (const member of charter.members.filter(m => m.checks.length === 0)) {
    const base = split(member.id)?.base;
    const previous = lines[lines.length - 1];
    if (base && previous && split(previous.ids[0])?.base === base) previous.ids.push(member.id);
    else lines.push({ ids: [member.id] });
  }
  const rows = lines.map(({ ids }) => {
    const checkers = [...new Set(ids.flatMap(id => checkedBy.get(id) ?? []))];
    return `${collapse(ids)}${checkers.length ? `  (checked by ${collapse(checkers)})` : ''}`;
  });
  return ['user', '└─ orchestrator', ...rows.map((row, i) => `   ${i === rows.length - 1 ? '└─' : '├─'} ${row}`)].join('\n');
}

const stamp = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

function externalLine(charter: Charter): string {
  const where = [...charter.externalTools, 'GitHub comments'].join(', ');
  const poster = charter.members.some(m => m.kind === 'communicator');
  if (!poster) return `External: nobody on this team posts to ${where}; ask the orchestrator.`;
  const destinations = describeDestinations(charter.destinations);
  const rule = charter.external === 'auto'
    ? `External: posting to ${where} is the communicator's job, and it needs no extra yes from the user (\`external: auto\`).`
    : `External: posting to ${where} is the communicator's job, and needs the user's yes each time (\`external: ask\`).`;
  return [rule, '', 'Destinations (the only places the communicator may post; `external: auto` counts only for a service with a place granted):', ...(destinations.length ? destinations.map(line => `- ${line}`) : ['- none approved: the communicator only drafts, nothing is posted.'])].join('\n');
}

/** The "## Charter" section of TEAM.md. */
export function renderCharter(charter: Charter): string[] {
  const changes = charter.changes?.length ? ` (changes: ${charter.changes.join('; ')})` : '';
  return [
    '## Charter',
    '',
    `Template: ${charter.template}${changes} · Approval: ${charter.approval}${charter.approvedAt ? ` · Approved: ${stamp(charter.approvedAt)} (recorded when the orchestrator created the project)` : ''}`,
    '',
    ...(charter.rules ? [`Rules: ${charter.rules.replace(/^Rules:\s*/i, '')}`, ''] : []),
    'Hierarchy:',
    '',
    '```',
    renderHierarchy(charter),
    '```',
    '',
    'Authority: the orchestrator changes the team and tells the user. The watcher only proposes (to the orchestrator).',
    '',
    'Finished work: if you changed code, push your branch and open a PR. What happens when your task is done is per member (the "When done" column of the Team table): a member that closes has its pane closed and its worktree removed once the task is completed and the worktree is clean and pushed, and the orchestrator is told and can resume it; a member that stays on call keeps its pane open until the orchestrator closes it.' + (charter.retire === 'keep' ? ' This team keeps everyone (`retire: keep`).' : ''),
    '',
    externalLine(charter),
    '',
  ];
}

/** The charter member with this label. */
export function charterMemberOf(charter: Charter | undefined, label: string): CharterMember | undefined {
  return charter?.members.find(member => member.id === label);
}

/** What happens to a charter member when its task is done; `launchedKind` is the kind it was launched with, for a member whose charter entry has none. */
export function retireOf(charter: Charter, label: string, launchedKind?: RoleKind): 'close' | 'keep' | undefined {
  const member = charterMemberOf(charter, label);
  return member && resolveRetire(charter.retire, { retire: member.retire, kind: member.kind ?? launchedKind });
}

/** The roster cell for it. */
export function describeRetire(retire: 'close' | 'keep' | undefined): string {
  return retire === 'close' ? 'closes when done' : retire === 'keep' ? 'stays on call' : '—';
}

/**
 * The members `label` may `task_send` directly, besides the orchestrator: those it checks and those that check it, and its `talks-to` pairs.
 * Every link works both ways. In charter order.
 */
export function linksOf(charter: Charter, label: string): string[] {
  const own = charterMemberOf(charter, label);
  const linked = new Set([...(own?.checks ?? []), ...(own?.talksTo ?? [])]);
  for (const other of charter.members) {
    if (other.checks.includes(label) || other.talksTo?.includes(label)) linked.add(other.id);
  }
  return charter.members.map(member => member.id).filter(id => id !== label && linked.has(id));
}

/** The roster cell for `linksOf`: the orchestrator, then those. */
export function describeLinks(charter: Charter, label: string): string {
  return collapse([ORCHESTRATOR_LABEL, ...linksOf(charter, label)]);
}
