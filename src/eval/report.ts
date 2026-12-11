// What the grader reports: checks, metrics, and the markdown rendering.

export type Severity = 'fail' | 'warn';

export interface Check {
  id: string;
  pass: boolean;
  severity: Severity;
  detail: string;
}

/**
 * Numbers for comparing runs. Cost and tokens are the orchestrator's (from the
 * transcript); calls and result bytes are the orchestrator's calls in the
 * trace. Fields that don't apply or can't be known are left out.
 */
export interface RunMetrics {
  model?: string;
  players: number;
  max?: number;
  costUsd?: number;
  /** All input the orchestrator processed: uncached, cache writes and cache reads. */
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  turns?: number;
  /** Read, Grep, Glob and Bash calls the orchestrator made itself after launch_agents (the orchestrator_did_no_work check). */
  orchestratorWorkCalls: number;
  /** Distinct `[qN]` tags the orchestrator sent to players (calls that sent a message, if none had a tag). */
  rounds: number;
  /** Questions (messages with a `[qN]` tag, or all messages if none had one), counted per player. */
  questions: number;
  maxQuestionsForOnePlayer: number;
  orchestratorToolCalls: number;
  playerToolCalls: number;
  callsPerRound?: number;
  /** From the start of the first question to the end of the orchestrator's last call before closing the panes, over rounds. */
  secondsPerRound?: number;
  /** Duration of the orchestrator's `claude -p` run. */
  wallSeconds?: number;
  /** Time spent inside tool calls, all members. */
  toolSeconds: number;
  /** Size of the tool results the orchestrator received (the trace keeps 4000 characters of each, plus how many it cut). */
  toolResultBytes: number;
  /** Sends and nudges flagged as possibly sitting unsent in an input box. */
  possiblyUnsent: number;
  approvalsSeen: number;
  tasksCreated: number;
  /** Tasks the monitor flagged stalled at some point. */
  stalledTasks: number;
  /** Nudges the monitor typed because a task was not updated. */
  stallNudges: number;
}

export interface Report {
  dir: string;
  passed: boolean;
  checks: Check[];
  metrics: RunMetrics;
}

export function renderReport(report: Report): string {
  const icon = (c: Check) => (c.pass ? 'PASS' : c.severity === 'fail' ? 'FAIL' : 'WARN');
  return [
    `# Eval report: ${report.passed ? 'PASSED' : 'FAILED'}`,
    '',
    `Run: ${report.dir}`,
    '',
    '| Result | Check | Detail |',
    '| --- | --- | --- |',
    ...report.checks.map(c => `| ${icon(c)} | ${c.id} | ${c.detail.replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`),
    '',
    '## Metrics',
    '',
    ...Object.entries(report.metrics).filter(([, v]) => v !== undefined).map(([k, v]) => `- ${k}: ${v}`),
    '',
  ].join('\n');
}
