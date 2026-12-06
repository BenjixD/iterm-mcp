import type { Mode, Report, RunMetrics } from './grade.js';

/**
 * Compares graded runs of the two modes (screen messages and A2A tasks): the
 * pass rate and the median of each metric, as a markdown table.
 */

type Numeric = Exclude<{ [K in keyof RunMetrics]: RunMetrics[K] extends number | undefined ? K : never }[keyof RunMetrics], undefined>;

interface Row {
  label: string;
  key: Numeric;
  a2aOnly?: boolean;
}

export const ROWS: Row[] = [
  { label: 'Orchestrator cost (USD)', key: 'costUsd' },
  { label: 'Input tokens', key: 'inputTokens' },
  { label: 'Output tokens', key: 'outputTokens' },
  { label: 'Orchestrator tool calls', key: 'orchestratorToolCalls' },
  { label: 'Tool calls per round', key: 'callsPerRound' },
  { label: 'Rounds', key: 'rounds' },
  { label: 'Seconds per round', key: 'secondsPerRound' },
  { label: 'Wall time (s)', key: 'wallSeconds' },
  { label: 'Tool result bytes received', key: 'toolResultBytes' },
  { label: 'possiblyUnsent', key: 'possiblyUnsent' },
  { label: 'Tasks created', key: 'tasksCreated', a2aOnly: true },
  { label: 'Stalled tasks', key: 'stalledTasks', a2aOnly: true },
  { label: 'Stall nudges', key: 'stallNudges', a2aOnly: true },
];

export function median(values: number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  if (!sorted.length) return undefined;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const show = (n: number | undefined) =>
  n === undefined ? 'n/a' : Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);

const medianOf = (reports: Report[], key: Numeric) =>
  median(reports.flatMap(r => (typeof r.metrics[key] === 'number' ? [r.metrics[key] as number] : [])));

function change(screen: number | undefined, a2a: number | undefined): string {
  if (screen === undefined || a2a === undefined) return '-';
  if (screen === 0) return a2a === 0 ? '0%' : '-';
  const pct = Math.round(((a2a - screen) / screen) * 100);
  return `${pct > 0 ? '+' : ''}${pct}%`;
}

const rate = (reports: Report[]) =>
  reports.length ? `${reports.filter(r => r.passed).length}/${reports.length} (${Math.round((reports.filter(r => r.passed).length / reports.length) * 100)}%)` : 'n/a';

/** The comparison as markdown. Runs are grouped by `metrics.mode`. */
export function renderComparison(reports: Report[], generatedAt: Date = new Date()): string {
  const by = (mode: Mode) => reports.filter(r => r.metrics.mode === mode);
  const screen = by('screen');
  const a2a = by('a2a');
  const first = reports[0]?.metrics;

  const lines = [
    '# Eval comparison: screen vs A2A',
    '',
    `Generated ${generatedAt.toISOString()}. ${screen.length} screen run(s), ${a2a.length} A2A run(s)` +
      (first ? `; ${first.players} players, model ${first.model ?? 'default'}.` : '.'),
    'Values are medians over the runs of each mode; "change" is A2A against screen.',
    '',
    '| Metric | Screen | A2A | Change |',
    '| --- | --- | --- | --- |',
    `| Pass rate | ${rate(screen)} | ${rate(a2a)} | - |`,
  ];
  for (const row of ROWS) {
    const s = row.a2aOnly ? undefined : medianOf(screen, row.key);
    const a = medianOf(a2a, row.key);
    if (row.a2aOnly && a === undefined) continue;
    lines.push(`| ${row.label} | ${row.a2aOnly ? '-' : show(s)} | ${show(a)} | ${row.a2aOnly ? '-' : change(s, a)} |`);
  }

  lines.push('', '## Runs', '', '| Mode | Run | Result | Failed checks |', '| --- | --- | --- | --- |');
  for (const r of [...screen, ...a2a]) {
    const failed = r.checks.filter(c => !c.pass).map(c => `${c.severity === 'fail' ? '' : '(warn) '}${c.id}`);
    lines.push(`| ${r.metrics.mode} | ${r.dir} | ${r.passed ? 'PASS' : 'FAIL'} | ${failed.join(', ') || '-'} |`);
  }
  lines.push('');
  return lines.join('\n');
}
