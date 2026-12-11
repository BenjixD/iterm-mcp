// The team template file: a strict markdown subset (front matter, then one `## <id>` section per member), parsed and checked here.
import { type Destinations, inferRoleKind, isDestinationKey, readDestinations, type Retire, ROLE_KINDS, type RoleKind } from '../projects/index.js';

const APPROVALS = ['approve-all', 'orchestrator-only', 'everywhere'] as const;
const AGENTS = ['claude', 'opencode'] as const;
const DEFAULT_EXTERNAL_TOOLS = ['slack', 'atlassian'];

/** A member of a template, after `x<N>` has been expanded. */
export interface TemplateMember {
  id: string;
  /** The section's id without `-<n>`; members of one `x<N>` section share it. */
  group: string;
  role: string;
  kind?: RoleKind;
  /** Absent: the team's `model`, else the default worker model. */
  model?: string;
  /** Absent: the launch default. Set by `agent:`, or opencode when the model is not Anthropic's. */
  agent?: (typeof AGENTS)[number];
  worktree: boolean;
  /** Ids it reviews or challenges (a group id is expanded to its members). */
  checks: string[];
  /** Ids it may `task_send` directly (a group id is expanded to its members); the pair is symmetric. */
  talksTo: string[];
  start: 'now' | 'on-demand';
  /** Set by `retire:`. Absent: its kind's default, else the team's (`resolveRetire`). */
  retire?: Retire;
  /** The text after the fields: placed at the top of the member's brief. */
  context: string;
}

export interface Template {
  name: string;
  description: string;
  approval: (typeof APPROVALS)[number];
  retire: Retire;
  external: 'ask' | 'auto';
  externalTools: string[];
  externalRead: string[];
  /** Where the communicator may post; none: it only drafts. */
  destinations: Destinations;
  /** The text before the first member. */
  rules: string;
  members: TemplateMember[];
}

export interface ParseResult {
  /** Set only when there are no errors. */
  template?: Template;
  /** `line 12: ...` */
  errors: string[];
  warnings: string[];
}

const FIELD = /^([a-z][a-z0-9-]*):[ \t]*(.*)$/;
const HEADING = /^##[ \t]+(\S+)(?:[ \t]+x(\d+))?[ \t]*$/;

/** Is this model id one Claude Code can run? (`claude-sonnet-5-5`, `anthropic/...`, the aliases `sonnet`, `opus`, `haiku`.) */
function isAnthropicModel(model: string): boolean {
  if (/^(claude|anthropic\/|sonnet|opus|haiku)/i.test(model)) return true;
  return !model.includes('/') && !/^(gpt|o\d|gemini|grok|llama|deepseek|mistral)/i.test(model);
}

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map(item => item.trim()).filter(Boolean);
}

interface Field { value: string; line: number }

/** The leading `key: value` lines of `lines` (starting at `first`), and the index where the rest begins. */
function readFields(lines: string[], first: number, last: number): { fields: Map<string, Field>; next: number } {
  const fields = new Map<string, Field>();
  let i = first;
  for (; i < last; i++) {
    const match = FIELD.exec(lines[i]);
    if (!match) break;
    fields.set(match[1], { value: match[2].trim(), line: i + 1 });
  }
  return { fields, next: i };
}

/**
 * Parses and checks a template. Unknown keys are warnings (a saved template
 * survives a renamed key); everything else wrong is an error with its line.
 */
export function parseTemplate(source: string): ParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (line: number, message: string) => { errors.push(`line ${line}: ${message}`); };
  const lines = source.replace(/\r\n?/g, '\n').split('\n');

  let at = 0;
  while (at < lines.length && !lines[at].trim()) at++;
  if (lines[at]?.trim() !== '---') {
    return { errors: [`line ${at + 1}: the file must start with a front matter block between --- lines`], warnings };
  }
  const close = lines.findIndex((l, i) => i > at && l.trim() === '---');
  if (close < 0) return { errors: [`line ${at + 1}: the front matter has no closing ---`], warnings };
  const front = readFields(lines, at + 1, close);
  for (let i = front.next; i < close; i++) {
    if (lines[i].trim()) fail(i + 1, `front matter lines are "key: value", not "${lines[i].trim()}"`);
  }

  const known = new Set(['format', 'name', 'description', 'approval', 'model', 'retire', 'external', 'external-tools', 'external-read']);
  for (const [key, field] of front.fields) if (!known.has(key) && !isDestinationKey(key)) warnings.push(`line ${field.line}: unknown key "${key}" ignored`);
  const get = (key: string) => front.fields.get(key);
  const pick = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
    const field = get(key);
    if (!field || !field.value) return fallback;
    if (!(allowed as readonly string[]).includes(field.value)) {
      fail(field.line, `${key} must be ${allowed.join(', ')} (not "${field.value}")`);
      return fallback;
    }
    return field.value as T;
  };

  const format = get('format');
  if (!format) warnings.push('format: 1 is missing; assuming 1');
  else if (format.value !== '1') fail(format.line, `format must be 1 (not "${format.value}")`);
  const name = get('name');
  if (!name?.value) fail(at + 1, 'name is required');
  else if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name.value)) fail(name.line, `name must be letters, digits, ".", "_" or "-" (not "${name.value}")`);
  const approval = pick('approval', APPROVALS, 'everywhere');
  if (!get('approval')?.value) fail(front.fields.size ? close + 1 : at + 1, `approval is required: ${APPROVALS.join(', ')}`);
  const retire = pick('retire', ['keep', 'close'] as const, 'close');
  const external = pick('external', ['ask', 'auto'] as const, 'ask');
  const destinations = readDestinations(front.fields, fail, message => warnings.push(message));
  const teamModel = get('model')?.value || undefined;

  // The members: from the first `## ` line on.
  const firstMember = lines.findIndex((l, i) => i > close && /^##[ \t]/.test(l));
  const rulesEnd = firstMember < 0 ? lines.length : firstMember;
  const rules = lines.slice(close + 1, rulesEnd).join('\n').trim();

  interface Section { heading: { id: string; count?: number; line: number }; fields: Map<string, Field>; context: string }
  const sections: Section[] = [];
  if (firstMember >= 0) {
    const starts = lines.flatMap((l, i) => (i >= firstMember && /^##[ \t]/.test(l) ? [i] : []));
    starts.forEach((start, k) => {
      const end = k + 1 < starts.length ? starts[k + 1] : lines.length;
      const match = HEADING.exec(lines[start]);
      if (!match) {
        fail(start + 1, `a member heading is "## <id>" or "## <id> x<N>", not "${lines[start].trim()}"`);
        return;
      }
      if (!/^[a-z][a-z0-9-]*$/.test(match[1]) || /-\d+$/.test(match[1])) {
        fail(start + 1, `member id "${match[1]}" must be lowercase letters, digits and "-", and not end in -<number>`);
        return;
      }
      const count = match[2] === undefined ? undefined : Number(match[2]);
      if (count !== undefined && (count < 1 || count > 12)) {
        fail(start + 1, `x${count}: a group has 1 to 12 members`);
        return;
      }
      const read = readFields(lines, start + 1, end);
      sections.push({
        heading: { id: match[1], count, line: start + 1 },
        fields: read.fields,
        context: lines.slice(read.next, end).join('\n').trim(),
      });
    });
  }
  if (firstMember >= 0 && sections.length === 0 && errors.length === 0) fail(firstMember + 1, 'no member found');
  if (firstMember < 0) fail(lines.length, 'the template has no member: add "## <id>" sections');

  // Expand x<N> and check ids.
  const memberKeys = new Set(['role', 'kind', 'model', 'agent', 'worktree', 'checks', 'talks-to', 'start', 'retire']);
  const members: TemplateMember[] = [];
  const checkLines = new Map<string, number>();
  const talkLines = new Map<string, number>();
  const groups = new Map<string, string[]>();
  for (const section of sections) {
    const { id, count, line } = section.heading;
    for (const [key, field] of section.fields) if (!memberKeys.has(key)) warnings.push(`line ${field.line}: unknown key "${key}" ignored`);
    const role = section.fields.get('role');
    if (!role?.value) fail(line, `member "${id}" has no role`);
    const kindField = section.fields.get('kind');
    let kind: RoleKind | undefined;
    if (kindField?.value) {
      const wanted = kindField.value.toLowerCase();
      kind = ROLE_KINDS.find(k => k === wanted && k !== 'orchestrator');
      if (!kind) fail(kindField.line, `kind must be ${ROLE_KINDS.filter(k => k !== 'orchestrator').join(', ')} (not "${kindField.value}")`);
    } else {
      kind = inferRoleKind(id);
    }
    const agentField = section.fields.get('agent');
    let agent: TemplateMember['agent'];
    if (agentField?.value) {
      if (!(AGENTS as readonly string[]).includes(agentField.value)) fail(agentField.line, `agent must be ${AGENTS.join(' or ')} (not "${agentField.value}")`);
      else agent = agentField.value as TemplateMember['agent'];
    }
    const modelField = section.fields.get('model');
    const model = modelField?.value || teamModel || undefined;
    if (!agent && model && !isAnthropicModel(model)) agent = 'opencode';
    if (agent === 'claude' && model && !isAnthropicModel(model)) {
      fail(modelField?.line ?? line, `agent claude can't run "${model}": use agent: opencode for a non-Anthropic model`);
    }
    const worktreeField = section.fields.get('worktree');
    if (worktreeField?.value && worktreeField.value !== 'yes' && worktreeField.value !== 'no') fail(worktreeField.line, `worktree must be yes or no (not "${worktreeField.value}")`);
    const startField = section.fields.get('start');
    if (startField?.value && startField.value !== 'now' && startField.value !== 'on-demand') fail(startField.line, `start must be now or on-demand (not "${startField.value}")`);
    const retireField = section.fields.get('retire');
    let memberRetire: Retire | undefined;
    if (retireField?.value) {
      if (retireField.value !== 'close' && retireField.value !== 'keep') fail(retireField.line, `retire must be close or keep (not "${retireField.value}")`);
      else memberRetire = retireField.value;
      if (memberRetire === 'close' && retire === 'keep') warnings.push(`line ${retireField.line}: retire: close on ${id} is ignored: the team keeps everyone (retire: keep)`);
    }
    const checksField = section.fields.get('checks');
    const talksField = section.fields.get('talks-to');

    if (groups.has(id)) fail(line, `duplicate member id "${id}"`);
    const ids = count === undefined ? [id] : Array.from({ length: count }, (_, n) => `${id}-${n + 1}`);
    groups.set(id, ids);
    for (const memberId of ids) {
      if (checksField) checkLines.set(memberId, checksField.line);
      if (talksField) talkLines.set(memberId, talksField.line);
      members.push({
        id: memberId,
        group: id,
        role: role?.value ?? '',
        ...(kind ? { kind } : {}),
        ...(model ? { model } : {}),
        ...(agent ? { agent } : {}),
        worktree: worktreeField?.value === 'yes',
        checks: list(checksField?.value),
        talksTo: list(talksField?.value),
        start: startField?.value === 'on-demand' ? 'on-demand' : 'now',
        ...(memberRetire ? { retire: memberRetire } : {}),
        context: section.context,
      });
    }
  }
  // `checks` and `talks-to` name members or whole groups.
  const byId = new Set(members.map(m => m.id));
  const expandIds = (member: TemplateMember, targets: string[], key: 'checks' | 'talks-to', lines: Map<string, number>): string[] => {
    const expanded: string[] = [];
    for (const target of targets) {
      const ids = byId.has(target) ? [target] : groups.get(target);
      if (!ids) fail(lines.get(member.id) ?? 0, `${member.id} ${key} "${target}", which is not a member`);
      else for (const id of ids) if (id !== member.id && !expanded.includes(id)) expanded.push(id);
    }
    return expanded;
  };
  for (const member of members) {
    member.checks = expandIds(member, member.checks, 'checks', checkLines);
    member.talksTo = expandIds(member, member.talksTo, 'talks-to', talkLines);
  }

  if (errors.length) return { errors, warnings };
  return {
    errors,
    warnings,
    template: {
      name: name!.value,
      description: get('description')?.value ?? '',
      approval,
      retire,
      external,
      externalTools: get('external-tools') ? list(get('external-tools')!.value) : DEFAULT_EXTERNAL_TOOLS,
      externalRead: list(get('external-read')?.value),
      destinations,
      rules,
      members,
    },
  };
}
