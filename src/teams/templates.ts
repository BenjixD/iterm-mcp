// Where team templates live, installing the shipped samples, the INDEX.md the orchestrator reads, and finding a template by name or path.
import { createHash } from 'node:crypto';
import { copyFileSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome, writeFileAtomic } from '../shared/index.js';
import { parseTemplate, type Template } from './format.js';

const MANIFEST = '.shipped.json';
const INDEX = 'INDEX.md';

/** `~/.config/iterm-mcp/templates` (`$XDG_CONFIG_HOME` honoured): the user's templates. */
export function templatesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'iterm-mcp', 'templates');
}

/** The samples this package ships (`templates/` next to `build/` and `src/`). */
function shippedDir(): string {
  return fileURLToPath(new URL('../../templates', import.meta.url));
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function templateFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f => f.endsWith('.md') && f !== INDEX && !f.startsWith('.')).sort();
}

function readManifest(dir: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export interface InstallResult {
  /** Files copied for the first time or replaced by a newer shipped text (the user had not edited them). */
  written: string[];
  /** Files the user edited, for which a different shipped text exists. */
  newerShipped: string[];
}

/**
 * Puts the shipped samples in the user's folder without ever overwriting a file the user changed.
 * `.shipped.json` records the hash of what was shipped; a file that still has it is unedited and may
 * be replaced by a newer sample; one the user deleted stays deleted.
 */
export function installTemplates(options: { shipped?: string; dir?: string } = {}): InstallResult {
  const shipped = options.shipped ?? shippedDir();
  const dir = options.dir ?? templatesDir();
  const result: InstallResult = { written: [], newerShipped: [] };
  if (!existsSync(shipped)) return result;
  mkdirSync(dir, { recursive: true });
  const manifest = readManifest(dir);
  let changed = false;
  for (const file of templateFiles(shipped)) {
    const text = readFileSync(join(shipped, file), 'utf8');
    const target = join(dir, file);
    const recorded = manifest[file];
    try {
      if (recorded === undefined) {
        if (existsSync(target)) continue; // the user's own file with this name
        copyFileSync(join(shipped, file), target, constants.COPYFILE_EXCL);
        manifest[file] = sha(text);
        result.written.push(file);
        changed = true;
      } else if (existsSync(target)) {
        const unedited = sha(readFileSync(target, 'utf8')) === recorded;
        if (sha(text) === recorded) continue;
        if (unedited) {
          writeFileAtomic(target, text);
          manifest[file] = sha(text);
          result.written.push(file);
          changed = true;
        } else {
          result.newerShipped.push(file);
        }
      }
    } catch {
      // One file failing must not stop the rest, or the server.
    }
  }
  if (changed) writeFileAtomic(join(dir, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
  return result;
}

interface Found { file: string; template: Template; text: string }

/** Every valid template of the folder, and a line for each file that is not one. */
function scan(dir: string): { found: Found[]; problems: string[] } {
  const found: Found[] = [];
  const problems: string[] = [];
  for (const file of templateFiles(dir)) {
    const text = readFileSync(join(dir, file), 'utf8');
    const parsed = parseTemplate(text);
    if (parsed.template) found.push({ file, template: parsed.template, text });
    else if (/^name:/m.test(text)) problems.push(`${file}: ${parsed.errors[0]}`);
  }
  return { found, problems };
}

/** The names of the valid templates in a folder. */
export function templateNames(dir: string = templatesDir()): string[] {
  return scan(dir).found.map(f => f.template.name);
}

/** Writes INDEX.md: one `name: description` line per valid template, so the orchestrator reads one file. */
export function writeIndex(dir: string = templatesDir(), newerShipped: string[] = []): void {
  const { found, problems } = scan(dir);
  const lines = [
    '# Team templates',
    '',
    'Pass a name as `team` to `create_project`. Adapt a copy in `$ITERM_MCP_HOME/drafts/`, never these files.',
    '',
    ...found.map(f => `- ${f.template.name}: ${f.template.description || '(no description)'}${newerShipped.includes(f.file) ? ' (a newer shipped version exists)' : ''}`),
    ...(found.length ? [] : ['_No templates yet._']),
    ...(problems.length ? ['', 'Not usable:', ...problems.map(p => `- ${p}`)] : []),
    '',
  ];
  writeFileAtomic(join(dir, INDEX), lines.join('\n'));
}

/** Server start: installs the samples and rewrites INDEX.md. Never throws. */
export function setUpTemplates(): void {
  try {
    const dir = templatesDir();
    const { newerShipped } = installTemplates({ dir });
    writeIndex(dir, newerShipped);
  } catch (error) {
    console.error('iterm-mcp: could not set up team templates:', (error as Error).message);
  }
}

export interface LoadedTemplate {
  template: Template;
  /** The file's text, copied into the project. */
  text: string;
  /** The user's installed template of the same name when `team` was a draft path: what the draft changed is measured against it. */
  base?: Template;
}

/** A name, a file name or a path. A path (has a `/` or starts with `~` or `.`) is read as given. */
export function loadTemplate(team: string, dir: string = templatesDir()): LoadedTemplate {
  const wanted = team.trim();
  if (!wanted) throw new Error('team is empty');
  const { found } = scan(dir);
  if (/[\\/]/.test(wanted) || /^[~.]/.test(wanted)) {
    const file = resolve(expandHome(wanted));
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`team: no such file ${file}`);
    const text = readFileSync(file, 'utf8');
    const parsed = parseTemplate(text);
    if (!parsed.template) throw new Error(`${basename(file)} is not a valid team template:\n${parsed.errors.join('\n')}`);
    return { template: parsed.template, text, base: found.find(f => f.template.name === parsed.template!.name)?.template };
  }
  const hit = found.find(f => f.template.name === wanted) ?? found.find(f => f.file === wanted || f.file === `${wanted}.md`);
  if (!hit) {
    const names = found.map(f => f.template.name);
    throw new Error(`Unknown team template "${wanted}". Available: ${names.length ? names.join(', ') : 'none'} (in ${dir}).`);
  }
  return { template: hit.template, text: hit.text };
}
