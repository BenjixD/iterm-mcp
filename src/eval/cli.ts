#!/usr/bin/env node
// Command line for the eval grader: grades a run folder and writes its report files.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { grade } from './grade.js';
import { renderReport } from './report.js';
import { loadRun } from './runData.js';

// Usage: node build/eval/cli.js <run folder> [--quiet]
// Writes report.md, report.json and metrics.json into the run folder; exits 1 on failure.
const dir = process.argv[2];
if (!dir) {
  console.error('usage: node build/eval/cli.js <run folder> [--quiet]');
  process.exit(2);
}

const report = grade(loadRun(resolve(dir)));
const markdown = renderReport(report);
writeFileSync(join(dir, 'report.md'), markdown);
writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
writeFileSync(join(dir, 'metrics.json'), JSON.stringify({ passed: report.passed, ...report.metrics }, null, 2) + '\n');
if (!process.argv.includes('--quiet')) console.log(markdown);
process.exit(report.passed ? 0 : 1);
