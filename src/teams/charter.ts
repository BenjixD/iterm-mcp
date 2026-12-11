// The approved team of a project (its charter): built from a template, and the state of its members.
import { type Charter, type CharterMemberState, describeDestinationChanges, type Member, ProjectStore, type ResumeInfo } from '../projects/index.js';
import type { Template, TemplateMember } from './format.js';

/** What a draft changed against the template it was copied from, one short phrase each. */
function describeChanges(base: Template, draft: Template): string[] {
  const changes: string[] = [];
  const groupsOf = (t: Template) => {
    const groups = new Map<string, TemplateMember[]>();
    for (const member of t.members) groups.set(member.group, [...(groups.get(member.group) ?? []), member]);
    return groups;
  };
  const before = groupsOf(base);
  const after = groupsOf(draft);
  for (const [group, was] of before) {
    const now = after.get(group);
    if (!now) changes.push(`${was.length} ${group} removed`);
    else if (now.length < was.length) changes.push(`${was.length - now.length} ${group} removed`);
    else if (now.length > was.length) changes.push(`${now.length - was.length} ${group} added`);
  }
  for (const [group, now] of after) {
    const was = before.get(group);
    if (!was) { changes.push(`${now.length} ${group} added`); continue; }
    for (const key of ['model', 'agent', 'worktree', 'start', 'retire'] as const) {
      if (was[0][key] !== now[0][key]) changes.push(`${group} ${key}: ${was[0][key] ?? 'default'} → ${now[0][key] ?? 'default'}`);
    }
  }
  for (const key of ['approval', 'retire', 'external'] as const) {
    if (base[key] !== draft[key]) changes.push(`${key}: ${base[key]} → ${draft[key]}`);
  }
  if (base.externalTools.join() !== draft.externalTools.join()) changes.push(`external-tools: ${base.externalTools.join(', ') || 'none'} → ${draft.externalTools.join(', ') || 'none'}`);
  if (base.externalRead.join() !== draft.externalRead.join()) changes.push(`external-read: ${base.externalRead.join(', ') || 'none'} → ${draft.externalRead.join(', ') || 'none'}`);
  changes.push(...describeDestinationChanges(base.destinations, draft.destinations));
  return changes;
}

/** The charter the user approves: the template's settings and members, all `planned`, with what a draft changed. */
export function buildCharter(template: Template, base?: Template, approvedAt: string = new Date().toISOString()): Charter {
  const changes = base ? describeChanges(base, template) : [];
  return {
    template: template.name,
    approval: template.approval,
    retire: template.retire,
    external: template.external,
    externalTools: template.externalTools,
    externalRead: template.externalRead,
    ...(Object.keys(template.destinations).length ? { destinations: template.destinations } : {}),
    ...(template.rules ? { rules: template.rules } : {}),
    ...(changes.length ? { changes } : {}),
    approvedAt,
    members: template.members.map(m => ({
      id: m.id,
      role: m.role,
      ...(m.kind ? { kind: m.kind } : {}),
      ...(m.model ? { model: m.model } : {}),
      ...(m.agent ? { agent: m.agent } : {}),
      worktree: m.worktree,
      checks: m.checks,
      ...(m.talksTo.length ? { talksTo: m.talksTo } : {}),
      start: m.start,
      ...(m.retire ? { retire: m.retire } : {}),
      ...(m.context ? { context: m.context } : {}),
      state: 'planned' as const,
    })),
  };
}

/**
 * Records that a charter member is `active` (launched or added), `retired`
 * (removed or closed, with the `resume` info to come back with; going `active` clears it) or `planned`. A member the charter does not list, launched
 * or added with `added`, is appended to it as active. Does nothing for a project without a charter.
 */
export function markCharterMember(projectId: string, label: string, state: CharterMemberState, store: ProjectStore = new ProjectStore(), resume?: ResumeInfo, added?: Member): void {
  store.updateCharter(projectId, charter => {
    const member = charter.members.find(m => m.id === label);
    if (member) {
      member.state = state;
      if (state === 'retired' && resume) member.resume = resume;
      else if (state === 'active') delete member.resume;
    }
    else if (added && state === 'active') {
      charter.members.push({
        id: label,
        role: added.role ?? '',
        ...(added.roleKind ? { kind: added.roleKind } : {}),
        ...(added.model ? { model: added.model } : {}),
        ...(added.command === 'opencode' || added.command === 'claude' ? { agent: added.command } : {}),
        worktree: Boolean(added.worktree),
        checks: [],
        start: 'now',
        state: 'active',
      });
    }
  });
}
