import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handlers } from '../../../src/mcp/handlers/index.js';
import { installTemplates, templatesDir } from '../../../src/teams/templates.js';

const SAVED = { home: process.env.ITERM_MCP_HOME, xdg: process.env.XDG_CONFIG_HOME };
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'iterm-mcp-team-'));
  process.env.ITERM_MCP_HOME = join(root, 'home');
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  installTemplates({ dir: templatesDir() });
});

afterEach(() => {
  for (const [key, value] of [['ITERM_MCP_HOME', SAVED.home], ['XDG_CONFIG_HOME', SAVED.xdg]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('create_project with team', () => {
  test('an unknown team is an error that lists the templates, and nothing is created', async () => {
    await expect(handlers.get('create_project')!({ name: 'Nope', team: 'ghost' })).rejects.toThrow(/Unknown team template "ghost"\. Available: feature-team, full-team, research-pair, solo-review/);
    expect(existsSync(join(root, 'home', 'projects', 'nope'))).toBe(false);
  });
});
