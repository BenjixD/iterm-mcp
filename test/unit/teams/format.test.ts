import { describe, expect, test } from '@jest/globals';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { grantedServices, serverServices } from '../../../src/projects/index.js';
import { parseTemplate } from '../../../src/teams/format.js';

const SHIPPED = fileURLToPath(new URL('../../../templates', import.meta.url));

const head = (extra = '') => `---\nformat: 1\nname: t\ndescription: d\n${extra.includes('approval:') ? '' : 'approval: orchestrator-only\n'}${extra}---\n`;

describe('shipped templates', () => {
  test.each(readdirSync(SHIPPED).filter(f => f.endsWith('.md')))('%s parses with no errors and no warnings', file => {
    const parsed = parseTemplate(readFileSync(join(SHIPPED, file), 'utf8'));
    expect(parsed.errors).toEqual([]);
    expect(parsed.warnings.filter(w => !/is still a placeholder/.test(w))).toEqual([]);
    expect(parsed.template!.members.length).toBeGreaterThan(0);
  });

  test('full-team expands to nine members with the user\'s models and agents', () => {
    const { template } = parseTemplate(readFileSync(join(SHIPPED, 'full-team.md'), 'utf8'));
    expect(template!.members.map(m => m.id)).toEqual([
      'coder-1', 'coder-2', 'coder-3', 'researcher', 'research-adversary', 'communicator', 'reviewer-1', 'reviewer-2', 'watcher',
    ]);
    const byId = Object.fromEntries(template!.members.map(m => [m.id, m]));
    expect(byId['coder-2']).toMatchObject({ kind: 'developer', worktree: true, role: expect.stringContaining('work package') });
    expect(byId['coder-2'].agent).toBeUndefined();
    expect(byId['coder-2'].context).toContain('Own only the files your task lists');
    expect(byId['reviewer-2']).toMatchObject({ model: 'openai/gpt-5.6-sol', agent: 'opencode', checks: ['coder-1', 'coder-2', 'coder-3'] });
    expect(byId['research-adversary']).toMatchObject({ kind: 'research', checks: ['researcher'] });
    expect(byId['watcher']).toMatchObject({ kind: 'watcher', agent: 'opencode' });
    expect(template).toMatchObject({ approval: 'orchestrator-only', retire: 'close', external: 'ask', externalTools: ['slack', 'atlassian'], externalRead: [] });
    expect(template!.rules).toContain('Only the communicator posts to Slack or Atlassian');
  });

  test('solo-review has an on-demand reviewer', () => {
    const { template } = parseTemplate(readFileSync(join(SHIPPED, 'solo-review.md'), 'utf8'));
    expect(template!.members.find(m => m.id === 'reviewer')).toMatchObject({ start: 'on-demand', checks: ['coder'] });
  });
});

describe('parseTemplate', () => {
  test('defaults: retire close, external ask, slack and atlassian, no agent (the launch default), no worktree', () => {
    const { template, errors } = parseTemplate(`${head()}## a\nrole: does a\n`);
    expect(errors).toEqual([]);
    expect(template).toMatchObject({ approval: 'orchestrator-only', retire: 'close', external: 'ask', externalTools: ['slack', 'atlassian'], externalRead: [] });
    expect(template!.members[0]).toMatchObject({ id: 'a', worktree: false, start: 'now', checks: [], context: '' });
    expect(template!.members[0].agent).toBeUndefined();
  });

  test('retire on a member: close or keep; absent stays absent (the kind decides later)', () => {
    const { template, errors } = parseTemplate(`${head()}## a\nrole: x\nretire: keep\n\n## b x2\nrole: y\nretire: close\n\n## c\nrole: z\n`);
    expect(errors).toEqual([]);
    expect(template!.members.map(m => m.retire)).toEqual(['keep', 'close', 'close', undefined]);
    expect('retire' in template!.members[3]).toBe(false);
  });

  test('a member retire: close in a team that keeps warns that it is ignored', () => {
    const { template, warnings } = parseTemplate(`${head('retire: keep\n')}## a\nrole: x\nretire: close\n\n## b\nrole: y\nretire: keep\n`);
    expect(template!.members.map(m => m.retire)).toEqual(['close', 'keep']);
    expect(warnings).toEqual(['line 10: retire: close on a is ignored: the team keeps everyone (retire: keep)']);
  });

  test('a member retire other than close or keep is an error with its line', () => {
    const { errors, template } = parseTemplate(`${head()}## a\nrole: x\nretire: never\n`);
    expect(template).toBeUndefined();
    expect(errors).toEqual(['line 9: retire must be close or keep (not "never")']);
  });

  test('the team model is the default for members, and a member can override it', () => {
    const { template } = parseTemplate(`${head('model: claude-opus-4-5\n')}## a\nrole: x\n\n## b\nrole: y\nmodel: claude-sonnet-5-5\n`);
    expect(template!.members.map(m => m.model)).toEqual(['claude-opus-4-5', 'claude-sonnet-5-5']);
  });

  test('keeps colons in values and splits the base context from the fields', () => {
    const { template } = parseTemplate(`${head()}## a x2\nrole: Does a: carefully\nworktree: yes\nFirst line of context.\n\nSecond paragraph: with a colon.\n`);
    expect(template!.members).toHaveLength(2);
    expect(template!.members[1]).toMatchObject({ id: 'a-2', role: 'Does a: carefully', worktree: true });
    expect(template!.members[1].context).toBe('First line of context.\n\nSecond paragraph: with a colon.');
  });

  test('a capitalised "Note:" is context, not a field', () => {
    const { template, warnings } = parseTemplate(`${head()}## a\nrole: x\nNote: be careful\n`);
    expect(warnings).toEqual([]);
    expect(template!.members[0].context).toBe('Note: be careful');
  });

  test('unknown keys warn with their line and are ignored', () => {
    const { template, warnings, errors } = parseTemplate(`${head('color: red\n')}## a\nrole: x\nmood: calm\n`);
    expect(errors).toEqual([]);
    expect(warnings).toEqual(['line 6: unknown key "color" ignored', 'line 10: unknown key "mood" ignored']);
    expect(template!.name).toBe('t');
  });

  test('a checks entry may name a whole group', () => {
    const { template } = parseTemplate(`${head()}## coder x2\nrole: c\n\n## reviewer\nrole: r\nchecks: coder\n`);
    expect(template!.members.find(m => m.id === 'reviewer')!.checks).toEqual(['coder-1', 'coder-2']);
  });

  test('infers the kind from the id unless the section says it', () => {
    const { template } = parseTemplate(`${head()}## coder\nrole: x\n\n## research-adversary\nrole: y\n\n## helper\nrole: z\n\n## helper2\nrole: z\nkind: watcher\n`);
    expect(template!.members.map(m => m.kind)).toEqual(['developer', 'research', undefined, 'watcher']);
  });

  describe('errors, each with its line', () => {
    const errorsOf = (text: string) => parseTemplate(text).errors;

    test('a member without a role', () => {
      expect(errorsOf(`${head()}## a\nworktree: yes\n`)).toEqual(['line 7: member "a" has no role']);
    });

    test('an unknown id in checks', () => {
      expect(errorsOf(`${head()}## a\nrole: x\nchecks: ghost\n`)).toEqual(['line 9: a checks "ghost", which is not a member']);
    });

    test('agent claude with a non-Anthropic model', () => {
      expect(errorsOf(`${head()}## a\nrole: x\nagent: claude\nmodel: openai/gpt-5.6-sol\n`)).toEqual(['line 10: agent claude can\'t run "openai/gpt-5.6-sol": use agent: opencode for a non-Anthropic model']);
      expect(errorsOf(`${head()}## a\nrole: x\nagent: opencode\nmodel: openai/gpt-5.6-sol\n`)).toEqual([]);
    });

    test('a non-Anthropic model without an agent line means opencode; no model means no agent', () => {
      expect(parseTemplate(`${head()}## a\nrole: x\nmodel: openai/gpt-5.6-sol\n`).template!.members[0].agent).toBe('opencode');
      expect(parseTemplate(`${head('model: gpt-5.2\n')}## a\nrole: x\n`).template!.members[0].agent).toBe('opencode');
      expect(parseTemplate(`${head()}## a\nrole: x\nmodel: claude-opus-4-5\n`).template!.members[0].agent).toBeUndefined();
    });

    test('bad values', () => {
      expect(errorsOf(`${head('approval: yolo\n')}## a\nrole: x\n`)).toEqual(['line 5: approval must be approve-all, orchestrator-only, everywhere (not "yolo")']);
      expect(errorsOf(`${head()}## a\nrole: x\nworktree: maybe\nstart: later\nagent: gemini\nkind: boss\n`)).toHaveLength(4);
    });

    test('a missing name, a wrong format, no members, duplicate ids', () => {
      expect(errorsOf(`---\nformat: 1\napproval: approve-all\n---\n## a\nrole: x\n`)).toEqual(['line 1: name is required']);
      expect(errorsOf(`---\nformat: 2\nname: t\napproval: approve-all\n---\n## a\nrole: x\n`)).toEqual(['line 2: format must be 1 (not "2")']);
      expect(errorsOf(head())[0]).toMatch(/no member/);
      expect(errorsOf(`${head()}## a\nrole: x\n\n## a\nrole: y\n`)).toEqual(['line 10: duplicate member id "a"']);
    });

    test('no front matter', () => {
      expect(errorsOf('## a\nrole: x\n')[0]).toMatch(/front matter/);
    });

    test('an id that ends in a number would collide with a group', () => {
      expect(errorsOf(`${head()}## coder-1\nrole: x\n`)[0]).toMatch(/must be lowercase/);
    });

    test('no template is returned with errors', () => {
      expect(parseTemplate(`${head()}## a\n`).template).toBeUndefined();
    });
  });

  test('a missing format line only warns', () => {
    const { template, warnings } = parseTemplate('---\nname: t\napproval: approve-all\n---\n## a\nrole: x\n');
    expect(template).toBeDefined();
    expect(warnings).toEqual(['format: 1 is missing; assuming 1']);
  });

  test('CRLF files parse', () => {
    expect(parseTemplate(`${head()}## a\nrole: x\n`.replace(/\n/g, '\r\n')).errors).toEqual([]);
  });
});

describe('approval is required', () => {
  test('a template without approval is an error, so a typo cannot loosen permissions', () => {
    const errors = parseTemplate('---\nformat: 1\nname: t\naproval: approve-all\n---\n## a\nrole: x\n').errors;
    expect(errors).toEqual(['line 5: approval is required: approve-all, orchestrator-only, everywhere']);
  });
});

describe('destinations', () => {
  const body = '## communicator\nrole: Posts\n';

  test('slack, jira, confluence and github keys are read into per-service destinations', () => {
    const { template, errors } = parseTemplate(head([
      'slack-channels: #eng, #ops', 'slack-dm: yes', 'slack-threads-only: no', 'jira-site: acme.atlassian.net', 'jira-project: ABC', 'jira-epic: ABC-12',
      'jira-issue-types: Task, Bug', 'jira-may: create, comment', 'confluence-space: ENG', 'confluence-may: create', 'github-repo: acme/api', 'github-comments: yes',
    ].map(l => `${l}\n`).join('')) + body);
    expect(errors).toEqual([]);
    expect(template!.destinations).toEqual({
      slack: { channels: ['#eng', '#ops'], dm: true, 'threads-only': 'no' },
      jira: { site: 'acme.atlassian.net', project: 'ABC', epic: 'ABC-12', 'issue-types': ['Task', 'Bug'], may: ['create', 'comment'] },
      confluence: { space: 'ENG', may: ['create'] },
      github: { repo: 'acme/api', comments: true },
    });
  });

  test('a field the service does not have, a bad yes/no and a bad "may" are errors with their line', () => {
    const { errors, template } = parseTemplate(head('slack-channel: #eng\nslack-dm: maybe\njira-may: create, delete\n') + body);
    expect(template).toBeUndefined();
    expect(errors).toEqual([
      'line 6: slack-channel: slack has channels, dm, threads-only (not "channel")',
      'line 7: slack-dm must be yes or no (not "maybe")',
      'line 8: jira-may is some of create, comment, transition, link (not "delete")',
    ]);
  });

  test('a <placeholder> or an empty value allows nothing, and none is the default', () => {
    const { template, warnings } = parseTemplate(head('slack-channels: <channels>\njira-project:\n') + body);
    expect(template!.destinations).toEqual({});
    expect(warnings).toEqual(['line 6: slack-channels is still a placeholder, so it allows nothing']);
    expect(parseTemplate(head() + body).template!.destinations).toEqual({});
  });
});

describe('what counts as a grant', () => {
  const grants = (front: string) => {
    const { template } = parseTemplate(head(front) + '## c\nrole: x\n');
    return grantedServices(template!.destinations);
  };

  test('a place to post is a grant; "no", modifiers and placeholders are not', () => {
    expect(grants('slack-channels: #a\n')).toEqual(['slack']);
    expect(grants('slack-dm: yes\n')).toEqual(['slack']);
    expect(grants('jira-epic: ABC-1\nconfluence-space: ENG\ngithub-comments: yes\n')).toEqual(['jira', 'confluence', 'github']);
    for (const none of ['slack-dm: no\n', 'github-comments: no\n', 'slack-threads-only: x\n', 'jira-may: comment\n', 'jira-site: acme\n', 'jira-issue-types: Bug\n', 'slack-channels: <a>, <b>\n']) {
      expect(grants(none)).toEqual([]);
    }
  });

  test('placeholder items are dropped from a list, the rest stay', () => {
    expect(parseTemplate(head('slack-channels: #a, <b>\n') + '## c\nrole: x\n').template!.destinations).toEqual({ slack: { channels: ['#a'] } });
  });

  test('server names stand for services', () => {
    expect(['slack', 'Slack', 'plugin_slack'].map(serverServices)).toEqual([['slack'], ['slack'], ['slack']]);
    expect(serverServices('atlassian')).toEqual(['jira', 'confluence']);
    expect(serverServices('linear')).toEqual([]);
  });
});

describe('talks-to', () => {
  const parse = (body: string) => parseTemplate(`${head()}${body}`);

  test('lists ids, expands a group, leaves out the member itself and repeats', () => {
    const { template, errors } = parse('## coder x2\nrole: c\ntalks-to: designer, coder, designer\n\n## designer\nrole: d\n');
    expect(errors).toEqual([]);
    const byId = Object.fromEntries(template!.members.map(m => [m.id, m]));
    expect(byId['coder-1'].talksTo).toEqual(['designer', 'coder-2']);
    expect(byId['coder-2'].talksTo).toEqual(['designer', 'coder-1']);
    expect(byId['designer'].talksTo).toEqual([]);
  });

  test('an unknown id is an error with its line, and the key is no longer an unknown-key warning', () => {
    const { errors, warnings } = parse('## a\nrole: r\ntalks-to: ghost\n');
    expect(errors).toEqual([expect.stringMatching(/^line \d+: a talks-to "ghost", which is not a member$/)]);
    expect(warnings).toEqual([]);
  });

  test('the charter keeps it only when there is one', async () => {
    const { buildCharter } = await import('../../../src/teams/charter.js');
    const { template } = parse('## a\nrole: r\ntalks-to: b\n\n## b\nrole: r\n');
    const [a, b] = buildCharter(template!).members;
    expect(a.talksTo).toEqual(['b']);
    expect(b).not.toHaveProperty('talksTo');
  });
});
