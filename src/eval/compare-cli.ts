#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderComparison } from './compare.js';
import { grade, loadRun } from './grade.js';

// Usage: node build/eval/compare-cli.js [--out <file>] <run folder>...
// Grades every run folder again, prints the comparison of the two modes
// (taken from each run's meta.json) and writes it to --out if given.
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const out = outIndex >= 0 ? args.splice(outIndex, 2)[1] : undefined;
if (!args.length || args.some(a => a.startsWith('-'))) {
  console.error('usage: node build/eval/compare-cli.js [--out <file>] <run folder>...');
  process.exit(2);
}

const markdown = renderComparison(args.map(dir => grade(loadRun(resolve(dir)))));
if (out) writeFileSync(out, markdown);
console.log(markdown);
