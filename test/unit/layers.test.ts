import { describe, expect, test } from '@jest/globals';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// A folder may import only from itself and the folders before it in this list.
const LAYERS = ['shared', 'protocol', 'terminal', 'projects', 'teams', 'events', 'auth', 'worktrees', 'tasks', 'agents', 'a2a', 'mcp', 'cli', 'eval'];

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

function listSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? listSources(join(dir, entry.name)) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : [],
  );
}

// import x from './a.js', import './a.js', export * from './a.js', import('./a.js')
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.{1,2}\/[^'"]+)\1/g;

function buildGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const file of listSources(srcDir)) {
    const from = relative(srcDir, file);
    const deps = new Set<string>();
    for (const [, , spec] of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
      deps.add(relative(srcDir, resolve(dirname(file), spec.replace(/\.js$/, '.ts'))));
    }
    graph.set(from, [...deps].sort());
  }
  return graph;
}

const layerOf = (file: string): number => LAYERS.indexOf(file.split('/')[0]);
const folderOf = (file: string): string | undefined => (file.includes('/') ? file.split('/')[0] : undefined);

function findCycles(graph: Map<string, string[]>): string[] {
  const cycles = new Set<string>();
  const done = new Set<string>();
  const stack: string[] = [];
  const visit = (file: string): void => {
    const at = stack.indexOf(file);
    if (at >= 0) {
      const members = stack.slice(at);
      const start = members.indexOf([...members].sort()[0]);
      cycles.add([...members.slice(start), ...members.slice(0, start)].join(' > '));
      return;
    }
    if (done.has(file)) return;
    stack.push(file);
    for (const dep of graph.get(file) ?? []) visit(dep);
    stack.pop();
    done.add(file);
  };
  for (const file of [...graph.keys()].sort()) visit(file);
  return [...cycles].sort();
}

describe('source layers', () => {
  const graph = buildGraph();

  test('every relative import points at a source file', () => {
    const missing = [...graph].flatMap(([from, deps]) => deps.filter(d => !graph.has(d)).map(d => `${from} -> ${d}`));
    expect(missing).toEqual([]);
  });

  test('no folder imports from a higher layer', () => {
    const violations: string[] = [];
    for (const [from, deps] of graph) {
      const layer = layerOf(from);
      if (layer < 0) continue; // src/index.ts is the entry point and may import anything
      for (const to of deps) {
        if (layerOf(to) < 0) violations.push(`${from} -> ${to} (imports the entry point)`);
        else if (layerOf(to) > layer) violations.push(`${from} -> ${to}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test('other folders are imported only through the folder index', () => {
    const bypasses = [...graph].flatMap(([from, deps]) =>
      deps.filter(to => folderOf(to) && folderOf(to) !== folderOf(from) && to !== `${folderOf(to)}/index.ts`).map(to => `${from} -> ${to}`));
    expect(bypasses).toEqual([]);
  });

  test('no file imports the index of its own folder', () => {
    const selfImports = [...graph].flatMap(([from, deps]) =>
      deps.filter(to => folderOf(from) && to === `${folderOf(from)}/index.ts`).map(to => `${from} -> ${to}`));
    expect(selfImports).toEqual([]);
  });

  test('every top-level folder is a known layer', () => {
    const unknown = [...graph.keys()].filter(f => f.includes('/') && layerOf(f) < 0);
    expect(unknown).toEqual([]);
  });

  test('no import cycles', () => {
    expect(findCycles(graph)).toEqual([]);
  });
});
