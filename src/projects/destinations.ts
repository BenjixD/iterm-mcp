// Where the communicator may post, per service, as a template or charter says it: parsed from `slack-channels: ...`
// front matter keys, and put into words for the brief and TEAM.md.
import type { Destinations, DestinationService } from './types.js';

type Kind = 'list' | 'text' | 'bool' | readonly string[];

/** Every key is `<service>-<field>`; a service with no field set is not approved for posting. */
const FIELDS: Record<DestinationService, Record<string, Kind>> = {
  slack: { channels: 'list', dm: 'bool', 'threads-only': 'text' },
  jira: { site: 'text', project: 'text', epic: 'text', backlog: 'text', 'issue-types': 'list', may: ['create', 'comment', 'transition', 'link'] },
  confluence: { space: 'text', parent: 'text', may: ['create', 'update', 'comment'] },
  github: { repo: 'text', comments: 'bool' },
};

const SERVICES = Object.keys(FIELDS) as DestinationService[];

interface Field { value: string; line: number }

/** The `<service>-<field>` keys a front matter may have. */
export function isDestinationKey(key: string): boolean {
  return SERVICES.some(service => key.startsWith(`${service}-`));
}

const items = (value: string) => value.split(',').map(item => item.trim()).filter(item => item && !/^<.*>$/.test(item));

/**
 * The destinations in a front matter's fields. A value in `<angle brackets>` is a placeholder the orchestrator has
 * not filled in yet, and counts as nothing; a field the service does not have is an error.
 */
export function readDestinations(fields: Map<string, Field>, fail: (line: number, message: string) => void, warn: (message: string) => void): Destinations {
  const out: Destinations = {};
  for (const [key, field] of fields) {
    const service = SERVICES.find(s => key.startsWith(`${s}-`));
    if (!service) continue;
    const name = key.slice(service.length + 1);
    const kind = FIELDS[service][name];
    if (!kind) {
      fail(field.line, `${key}: ${service} has ${Object.keys(FIELDS[service]).join(', ')} (not "${name}")`);
      continue;
    }
    if (!field.value) continue;
    if (/^<.*>$/.test(field.value)) {
      warn(`line ${field.line}: ${key} is still a placeholder, so it allows nothing`);
      continue;
    }
    let value: string | string[] | boolean;
    if (kind === 'bool') {
      if (field.value !== 'yes' && field.value !== 'no') { fail(field.line, `${key} must be yes or no (not "${field.value}")`); continue; }
      value = field.value === 'yes';
    } else if (kind === 'list') {
      value = items(field.value);
    } else if (kind === 'text') {
      value = field.value;
    } else {
      const chosen = items(field.value);
      const bad = chosen.find(item => !kind.includes(item));
      if (bad) { fail(field.line, `${key} is some of ${kind.join(', ')} (not "${bad}")`); continue; }
      value = chosen;
    }
    if (Array.isArray(value) && !value.length) continue;
    (out[service] ??= {})[name] = value;
  }
  return out;
}

const show = (value: string | string[] | boolean) => typeof value === 'boolean' ? (value ? 'yes' : 'no') : Array.isArray(value) ? value.join(', ') : value;

/** One line per service the user approved posting to: `Slack: channels #a, #b; dm yes`. */
export function describeDestinations(destinations: Destinations | undefined): string[] {
  const granted = grantedServices(destinations);
  return SERVICES.flatMap(service => {
    const fields = Object.entries(destinations?.[service] ?? {});
    if (!granted.includes(service)) return [];
    return [`${service[0].toUpperCase()}${service.slice(1)}: ${fields.map(([name, value]) => `${name.replace('-', ' ')} ${show(value)}`).join('; ')}`];
  });
}

/** What each service has granted: a place to post, not a limit (`dm: no`, `may`, `threads-only`, `site` and `issue-types` grant nothing). */
const GRANTS: Record<DestinationService, (fields: Record<string, string | string[] | boolean>) => boolean> = {
  slack: f => Boolean((f.channels as string[] | undefined)?.length) || f.dm === true,
  jira: f => Boolean(f.project || f.epic || f.backlog),
  confluence: f => Boolean(f.space || f.parent),
  github: f => Boolean(f.repo) || f.comments === true,
};

/** The services the user approved posting to. */
export function grantedServices(destinations: Destinations | undefined): DestinationService[] {
  return SERVICES.filter(service => destinations?.[service] && GRANTS[service](destinations[service]!));
}

/** The destination services an MCP server name stands for (`slack`; `atlassian`, `jira`, `confluence`); none for a name that is not recognised. */
export function serverServices(server: string): DestinationService[] {
  const name = server.toLowerCase();
  if (name.includes('slack')) return ['slack'];
  if (/atlassian|jira|confluence/.test(name)) return ['jira', 'confluence'];
  return [];
}

/** What the communicator's brief says about where it may post. */
export function destinationsBrief(destinations: Destinations | undefined): string {
  const lines = describeDestinations(destinations);
  if (!grantedServices(destinations).length) {
    return 'Destinations: none are approved. Draft in your drafts folder and give the drafts to the orchestrator; post nothing, not even with a yes from the user.';
  }
  return [
    'Destinations the user approved: post only here, and only what the entry allows (a service not listed: draft only).',
    ...lines.map(line => `- ${line}`),
    'Anywhere else, or something the list does not say, is forbidden by the charter even if your tools would let you; ask the orchestrator to ask the user.',
  ].join('\n');
}

/** What a draft changed against its template, for the "changes" line. */
export function describeDestinationChanges(base: Destinations | undefined, draft: Destinations | undefined): string[] {
  const before = describeDestinations(base);
  const after = describeDestinations(draft);
  const changes: string[] = [];
  for (const line of after) if (!before.includes(line)) changes.push(`destinations ${line}`);
  for (const line of before) if (!after.some(l => l.split(':')[0] === line.split(':')[0])) changes.push(`destinations ${line.split(':')[0]} removed`);
  return changes;
}
