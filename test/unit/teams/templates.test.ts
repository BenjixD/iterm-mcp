import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installTemplates, loadTemplate, templateNames, templatesDir, writeIndex } from '../../../src/teams/templates.js';

const sample = (name: string, extra = '') => `---\nformat: 1\nname: ${name}\ndescription: the ${name} team\napproval: approve-all\n---\n## a\nrole: does a${extra}\n`;

let root: string;
let shipped: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'iterm-mcp-templates-'));
  shipped = join(root, 'shipped');
  dir = join(root, 'user');
  mkdirSync(shipped);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('templatesDir', () => {
  test('is under $XDG_CONFIG_HOME, else ~/.config', () => {
    expect(templatesDir({ XDG_CONFIG_HOME: '/x' })).toBe('/x/iterm-mcp/templates');
    expect(templatesDir({})).toMatch(/\.config\/iterm-mcp\/templates$/);
  });
});

describe('installTemplates', () => {
  test('copies the samples and records them', () => {
    writeFileSync(join(shipped, 'one.md'), sample('one'));
    const result = installTemplates({ shipped, dir });
    expect(result).toEqual({ written: ['one.md'], newerShipped: [] });
    expect(readFileSync(join(dir, 'one.md'), 'utf8')).toBe(sample('one'));
    expect(Object.keys(JSON.parse(readFileSync(join(dir, '.shipped.json'), 'utf8')))).toEqual(['one.md']);
  });

  test('is a no-op the second time', () => {
    writeFileSync(join(shipped, 'one.md'), sample('one'));
    installTemplates({ shipped, dir });
    expect(installTemplates({ shipped, dir })).toEqual({ written: [], newerShipped: [] });
  });

  test('replaces an unedited file with a newer shipped text', () => {
    writeFileSync(join(shipped, 'one.md'), sample('one'));
    installTemplates({ shipped, dir });
    writeFileSync(join(shipped, 'one.md'), sample('one', '\nmore text'));
    expect(installTemplates({ shipped, dir }).written).toEqual(['one.md']);
    expect(readFileSync(join(dir, 'one.md'), 'utf8')).toContain('more text');
  });

  test('never overwrites a file the user edited, and says a newer one exists', () => {
    writeFileSync(join(shipped, 'one.md'), sample('one'));
    installTemplates({ shipped, dir });
    writeFileSync(join(dir, 'one.md'), sample('one', '\nmy edit'));
    writeFileSync(join(shipped, 'one.md'), sample('one', '\nnewer'));
    expect(installTemplates({ shipped, dir })).toEqual({ written: [], newerShipped: ['one.md'] });
    expect(readFileSync(join(dir, 'one.md'), 'utf8')).toContain('my edit');
    writeIndex(dir, ['one.md']);
    expect(readFileSync(join(dir, 'INDEX.md'), 'utf8')).toContain('- one: the one team (a newer shipped version exists)');
  });

  test('a file the user deleted stays deleted', () => {
    writeFileSync(join(shipped, 'one.md'), sample('one'));
    installTemplates({ shipped, dir });
    rmSync(join(dir, 'one.md'));
    expect(installTemplates({ shipped, dir }).written).toEqual([]);
    expect(existsSync(join(dir, 'one.md'))).toBe(false);
  });

  test('a file of the user\'s with the same name is kept and not recorded', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'one.md'), sample('mine'));
    writeFileSync(join(shipped, 'one.md'), sample('one'));
    expect(installTemplates({ shipped, dir }).written).toEqual([]);
    expect(readFileSync(join(dir, 'one.md'), 'utf8')).toBe(sample('mine'));
  });

  test('without a shipped folder it does nothing', () => {
    expect(installTemplates({ shipped: join(root, 'nope'), dir })).toEqual({ written: [], newerShipped: [] });
    expect(existsSync(dir)).toBe(false);
  });

  test('the packaged samples install', () => {
    const result = installTemplates({ dir });
    expect(result.written.sort()).toEqual(['feature-team.md', 'full-team.md', 'research-pair.md', 'solo-review.md']);
    writeIndex(dir);
    const index = readFileSync(join(dir, 'INDEX.md'), 'utf8');
    for (const name of ['full-team', 'solo-review', 'research-pair', 'feature-team']) expect(index).toContain(`- ${name}: `);
  });
});

describe('INDEX.md', () => {
  test('lists valid templates by name and flags the broken ones; ignores files without a name', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'good.md'), sample('good'));
    writeFileSync(join(dir, 'broken.md'), `---\nformat: 1\nname: broken\napproval: approve-all\n---\n## a\n`);
    writeFileSync(join(dir, 'notes.md'), '# my notes\n');
    writeIndex(dir);
    const index = readFileSync(join(dir, 'INDEX.md'), 'utf8');
    expect(index).toContain('- good: the good team');
    expect(index).toContain('- broken.md: line 6: member "a" has no role');
    expect(index).not.toContain('notes');
    expect(templateNames(dir)).toEqual(['good']);
  });
});

describe('loadTemplate', () => {
  beforeEach(() => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'file-name.md'), sample('the-name'));
  });

  test('finds a template by name or by file name', () => {
    expect(loadTemplate('the-name', dir).template.name).toBe('the-name');
    expect(loadTemplate('file-name', dir).template.name).toBe('the-name');
    expect(loadTemplate('file-name.md', dir).text).toBe(sample('the-name'));
  });

  test('an unknown name lists the available ones', () => {
    expect(() => loadTemplate('nope', dir)).toThrow(/Unknown team template "nope"\. Available: the-name/);
  });

  test('a path reads a draft, with the installed template of the same name as its base', () => {
    const draft = join(root, 'draft.md');
    writeFileSync(draft, sample('the-name', '\nmodel: claude-opus-4-5'));
    const loaded = loadTemplate(draft, dir);
    expect(loaded.template.members[0].model).toBe('claude-opus-4-5');
    expect(loaded.base?.members[0].model).toBeUndefined();
  });

  test('an invalid draft fails with its errors, a missing path with its path', () => {
    const draft = join(root, 'bad.md');
    writeFileSync(draft, `---\nformat: 1\nname: bad\napproval: approve-all\n---\n## a\n`);
    expect(() => loadTemplate(draft, dir)).toThrow(/bad\.md is not a valid team template:\nline 6: member "a" has no role/);
    expect(() => loadTemplate(join(root, 'none.md'), dir)).toThrow(/no such file/);
  });

  test('the folder listing stays clean', () => {
    writeIndex(dir);
    expect(readdirSync(dir).sort()).toEqual(['INDEX.md', 'file-name.md']);
  });
});
