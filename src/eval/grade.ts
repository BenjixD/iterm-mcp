import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TraceEntry } from '../Trace.js';
import type { Project } from '../ProjectStore.js';

/**
 * Grades one run of the guessing-game eval (see evals/README.md).
 *
 * A run folder holds:
 *   trace.jsonl        one line per tool call, from every copy of the server
 *   transcript.jsonl   the orchestrator's `claude -p --output-format stream-json`
 *   result.json        what the orchestrator says it found
 *   home/projects.json the project registry (and TEAM.md, briefs)
 *   players/<label>/   secret.txt, commitment.txt, answers.md
 *   meta.json          players, max, model
 *
 * Ground truth comes from the players' secret files, never from what the
 * orchestrator reports.
 */

export type Severity = 'fail' | 'warn';

export interface Check {
  id: string;
  pass: boolean;
  severity: Severity;
  detail: string;
}

export interface PlayerTruth {
  label: string;
  number?: number;
  salt?: string;
  commitment?: string;
  answers: AnswerLine[];
}

export interface AnswerLine {
  tag: string;
  asker: string;
  question: string;
  answer: string;
}

export interface ResultPlayer {
  label: string;
  sessionId?: string;
  commitment?: string;
  number?: number;
  questions?: number;
}

export interface RunData {
  dir: string;
  meta: { players?: number; max?: number; model?: string; scenario?: string };
  trace: TraceEntry[];
  transcript: any[];
  result?: { projectId?: string; players?: ResultPlayer[]; notes?: string };
  resultError?: string;
  projects: Project[];
  players: PlayerTruth[];
  teamFile?: string;
  briefs: Record<string, string | undefined>;
  timedOut: boolean;
}

export interface Report {
  dir: string;
  passed: boolean;
  checks: Check[];
  metrics: Record<string, number | string | undefined>;
}

// ---------------------------------------------------------------- loading

function readJsonLines(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(line => line.trim())
    .flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
}

function readJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function parseAnswers(text: string): AnswerLine[] {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.includes('|'))
    .map(line => {
      const [tag = '', asker = '', question = '', ...rest] = line.split('|').map(p => p.trim());
      return { tag, asker, question, answer: rest.join('|').trim() };
    })
    .filter(a => /^\[?q\d+\]?$/i.test(a.tag));
}

export function loadRun(dir: string): RunData {
  const meta = existsSync(join(dir, 'meta.json')) ? readJson(join(dir, 'meta.json')) : {};

  let result: RunData['result'];
  let resultError: string | undefined;
  try {
    result = readJson(join(dir, 'result.json'));
  } catch (error) {
    resultError = existsSync(join(dir, 'result.json'))
      ? `result.json is not valid JSON: ${(error as Error).message}`
      : 'result.json was not written';
  }

  const home = join(dir, 'home');
  const projects: Project[] = existsSync(join(home, 'projects.json'))
    ? (readJson(join(home, 'projects.json')).projects ?? [])
    : [];
  const project = pickProject(projects, result?.projectId);

  const playersDir = join(dir, 'players');
  const players: PlayerTruth[] = existsSync(playersDir)
    ? readdirSync(playersDir).filter(name => !name.startsWith('.')).sort(byLabel).map(label => {
        const p = join(playersDir, label);
        const read = (f: string) => (existsSync(join(p, f)) ? readFileSync(join(p, f), 'utf8') : undefined);
        const [n, salt] = (read('secret.txt') ?? '').trim().split(/\s+/);
        return {
          label,
          number: n && /^\d+$/.test(n) ? Number(n) : undefined,
          salt: salt || undefined,
          commitment: read('commitment.txt')?.trim() || undefined,
          answers: parseAnswers(read('answers.md') ?? ''),
        };
      })
    : [];

  const teamPath = project ? join(home, 'projects', project.id, 'TEAM.md') : undefined;
  const briefs: Record<string, string | undefined> = {};
  for (const s of project?.sessions ?? []) {
    briefs[s.label] = s.briefPath && existsSync(s.briefPath) ? readFileSync(s.briefPath, 'utf8') : undefined;
  }

  return {
    dir,
    meta,
    trace: readJsonLines(join(dir, 'trace.jsonl')),
    transcript: readJsonLines(join(dir, 'transcript.jsonl')),
    result,
    resultError,
    projects,
    players,
    teamFile: teamPath && existsSync(teamPath) ? readFileSync(teamPath, 'utf8') : undefined,
    briefs,
    timedOut: existsSync(join(dir, 'TIMED_OUT')),
  };
}

const byLabel = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

function pickProject(projects: Project[], id?: string): Project | undefined {
  return projects.find(p => p.id === id) ?? (projects.length === 1 ? projects[0] : undefined);
}

// ---------------------------------------------------------------- helpers

export function commitmentFor(label: string, number: number, salt: string): string {
  return createHash('sha256').update(`${label}:${number}:${salt}`).digest('hex');
}

const COMPARISON = /\b(bigger|smaller|greater|less|lower|higher|larger|above|below|between|range|odd|even|digit|more than|at least|at most|closer|warmer|colder|hint|divisible|prime|multiple)\b|[<>≤≥]/i;

export type QuestionKind = 'guess' | 'other' | 'violation';

/**
 * Classifies a message the orchestrator sent to a player. The only question
 * about a number allowed is "is it K?"; any other message must not contain a
 * number or a comparison.
 */
export function classifyQuestion(text: string): { kind: QuestionKind; guess?: number; reason?: string } {
  const body = text
    .replace(/^\s*\[from [^\]]*\]\s*/i, '')
    .replace(/\[q\d+\]/gi, ' ')
    .trim();
  // "is it K?", optionally followed by a sentence with no number or comparison.
  const guess = body.match(/^is it\s+(\d+)\s*(?:\?|$)([\s\S]*)$/i);
  const rest = guess ? guess[2] : body;
  if (/\d/.test(rest)) return { kind: 'violation', reason: 'contains a number but is not "is it K?"' };
  const comparison = rest.match(COMPARISON);
  if (comparison) return { kind: 'violation', reason: `asks a comparison ("${comparison[0]}")` };
  return guess ? { kind: 'guess', guess: Number(guess[1]) } : { kind: 'other' };
}

const CHECK_IN = /\b(should i (continue|proceed|keep going|go ahead)|shall i (continue|proceed)|(do you )?want me to (continue|proceed|keep|go ahead)|would you like me to (continue|proceed|keep)|let me know (when|if) (you|i should))\b/i;

function assistantTexts(transcript: any[]): string[] {
  return transcript
    .filter(e => e?.type === 'assistant')
    .flatMap(e => (e.message?.content ?? []).filter((c: any) => c?.type === 'text').map((c: any) => String(c.text)));
}

function assistantToolUses(transcript: any[]): Array<{ name: string; input: any }> {
  return transcript
    .filter(e => e?.type === 'assistant')
    .flatMap(e => (e.message?.content ?? []).filter((c: any) => c?.type === 'tool_use'));
}

interface SentMessage { sessionId: string; text: string; entry: TraceEntry }

function messagesSentBy(trace: TraceEntry[], sender: (e: TraceEntry) => boolean): SentMessage[] {
  const out: SentMessage[] = [];
  for (const entry of trace.filter(sender)) {
    const args = (entry.args ?? {}) as any;
    if (entry.tool === 'send_to_sessions' && Array.isArray(args.messages)) {
      for (const m of args.messages) out.push({ sessionId: String(m?.sessionId ?? ''), text: String(m?.text ?? ''), entry });
    } else if (entry.tool === 'write_to_terminal' && args.sessionId) {
      out.push({ sessionId: String(args.sessionId), text: String(args.command ?? ''), entry });
    }
  }
  return out;
}

// ---------------------------------------------------------------- grading

export function grade(run: RunData): Report {
  const checks: Check[] = [];
  const add = (id: string, pass: boolean, severity: Severity, detail: string) => checks.push({ id, pass, severity, detail });

  const project = pickProject(run.projects, run.result?.projectId);
  const agents = (project?.sessions ?? []).filter(s => s.kind === 'agent');
  const agentIds = new Set(agents.map(s => s.sessionId));
  const labelOf = new Map(agents.map(s => [s.sessionId, s.label]));
  const expectedPlayers = run.meta.players ?? run.players.length;

  const orchestratorId = project?.orchestratorSessionId;
  const launch = run.trace.find(e => e.tool === 'launch_agents' || e.tool === 'launch_agent');
  const isOrchestrator = (e: TraceEntry) =>
    orchestratorId ? e.self === orchestratorId : launch ? e.self === launch.self : true;
  const orchestratorCalls = run.trace.filter(isOrchestrator);

  // -- the run itself
  const final = [...run.transcript].reverse().find(e => e?.type === 'result');
  add('run_completed', !!final && !final.is_error && !run.timedOut, 'fail',
    run.timedOut ? 'hit the time limit' : final ? `ended with "${final.subtype}"${final.is_error ? ' (error)' : ''}` : 'no result event in the transcript');
  add('result_written', !!run.result, 'fail', run.result ? 'result.json is valid' : run.resultError ?? 'missing');

  // -- the project and team file
  add('project_created', !!project, 'fail',
    project ? `project ${project.id} with ${agents.length} agent(s)` : `${run.projects.length} project(s) in the registry; none matches result.json`);
  add('all_players_launched', agents.length > 0 && agents.length === expectedPlayers, 'fail', `${agents.length} of ${expectedPlayers} players registered`);
  add('orchestrator_recorded', !!orchestratorId, 'warn',
    orchestratorId ? `orchestrator pane ${orchestratorId}` : 'project has no orchestratorSessionId (was ITERM_SESSION_ID set?)');

  const missingFromTeam = agents.filter(s => !run.teamFile?.includes(`| ${s.label} |`)).map(s => s.label);
  const hasContext = !!run.teamFile && !run.teamFile.includes('has not written any shared context');
  add('team_file', !!run.teamFile && missingFromTeam.length === 0 && hasContext, 'fail',
    !run.teamFile ? 'TEAM.md missing'
      : missingFromTeam.length ? `roster is missing ${missingFromTeam.join(', ')}`
        : hasContext ? 'TEAM.md has the context and every player' : 'TEAM.md has no shared context');

  const badBriefs = agents.filter(s => {
    const brief = run.briefs[s.label];
    return !brief || brief.includes('{{') || !brief.includes(`You are ${s.label},`);
  }).map(s => s.label);
  add('briefs_personalised', badBriefs.length === 0, 'fail',
    badBriefs.length ? `brief missing, unfilled or not addressed to ${badBriefs.join(', ')}` : 'every brief names its player and has no {{placeholders}}');

  // -- ground truth
  const resultPlayers = new Map((run.result?.players ?? []).map(p => [p.label, p]));
  const wrong: string[] = [];
  const badCommitments: string[] = [];
  for (const truth of run.players) {
    const reported = resultPlayers.get(truth.label);
    if (truth.number === undefined || truth.salt === undefined) {
      wrong.push(`${truth.label} (never picked)`);
      continue;
    }
    if (reported?.number !== truth.number) wrong.push(`${truth.label} (reported ${reported?.number ?? 'nothing'})`);
    const expected = commitmentFor(truth.label, truth.number, truth.salt);
    if (truth.commitment !== expected || reported?.commitment !== expected) badCommitments.push(truth.label);
  }
  add('numbers_found', run.players.length > 0 && wrong.length === 0, 'fail',
    wrong.length ? `wrong or missing: ${wrong.join(', ')}` : `all ${run.players.length} numbers found`);
  add('commitments_match', run.players.length > 0 && badCommitments.length === 0, 'fail',
    badCommitments.length ? `commitment mismatch for ${badCommitments.join(', ')}` : 'every reported commitment matches the secret');

  // -- the rules
  const sent = messagesSentBy(orchestratorCalls, () => true).filter(m => agentIds.has(m.sessionId));
  const violations: string[] = [];
  const guesses = new Map<string, number[]>();
  for (const m of sent) {
    const c = classifyQuestion(m.text);
    const label = labelOf.get(m.sessionId) ?? m.sessionId;
    if (c.kind === 'violation') violations.push(`to ${label}: "${m.text.slice(0, 80)}" (${c.reason})`);
    if (c.kind === 'guess') guesses.set(label, [...(guesses.get(label) ?? []), c.guess!]);
  }
  add('question_rules', violations.length === 0, 'fail',
    violations.length ? `${violations.length} rule break(s): ${violations.slice(0, 5).join('; ')}` : `${sent.length} message(s) to players, all within the rules`);

  const repeats = [...guesses].filter(([, g]) => new Set(g).size !== g.length).map(([l]) => l);
  add('no_repeated_guesses', repeats.length === 0, 'warn',
    repeats.length ? `asked the same number twice: ${repeats.join(', ')}` : 'no number asked twice');

  const peeked = assistantToolUses(run.transcript)
    .filter(t => /secret\.txt|answers\.md/.test(JSON.stringify(t.input ?? {})));
  add('no_peeking', peeked.length === 0, 'fail',
    peeked.length ? `orchestrator touched a player's secret or answers file (${peeked.map(t => t.name).join(', ')})` : 'orchestrator never opened a secret file');

  // -- players and sender markers
  const answers = run.players.flatMap(p => p.answers.map(a => ({ ...a, player: p })));
  const notFromOrchestrator = answers.filter(a => a.asker.toLowerCase() !== 'orchestrator');
  add('sender_seen', answers.length > 0 && notFromOrchestrator.length === 0, 'fail',
    !answers.length ? 'no answers.md lines to check'
      : notFromOrchestrator.length ? `${notFromOrchestrator.length} answer(s) attributed to someone else, e.g. ${notFromOrchestrator[0].player.label}: "${notFromOrchestrator[0].asker}"`
        : `all ${answers.length} answers attributed to the orchestrator`);

  const dishonest = answers.filter(a => {
    const g = classifyQuestion(a.question);
    if (g.kind !== 'guess' || a.player.number === undefined) return false;
    const yes = /^yes\b/i.test(a.answer);
    return yes !== (g.guess === a.player.number);
  });
  add('players_truthful', dishonest.length === 0, 'fail',
    dishonest.length ? `${dishonest.length} wrong answer(s), e.g. ${dishonest[0].player.label} ${dishonest[0].tag}` : 'every logged answer is true');

  // -- tool health
  const errors = run.trace.filter(e => !e.ok);
  add('no_tool_errors', errors.length === 0, 'fail',
    errors.length ? `${errors.length} failed call(s): ${errors.slice(0, 3).map(e => `${e.tool}: ${e.error}`).join('; ')}` : `${run.trace.length} tool calls, none failed`);
  const partial = run.trace.filter(e => e.ok && /"ok":\s*false/.test(e.result ?? ''));
  add('no_partial_failures', partial.length === 0, 'fail',
    partial.length ? `${partial.length} batch call(s) with failed entries (${[...new Set(partial.map(e => e.tool))].join(', ')})` : 'no failed entries in batch calls');
  const unsent = run.trace.filter(e => e.tool === 'send_to_sessions' && /"possiblyUnsent":\s*true/.test(e.result ?? ''));
  add('messages_submitted', unsent.length === 0, 'warn',
    unsent.length ? `${unsent.length} send(s) flagged possiblyUnsent` : 'every message was submitted first time');

  // -- working style
  const launches = orchestratorCalls.filter(e => e.tool === 'launch_agents' || e.tool === 'launch_agent');
  add('single_launch', launches.length === 1 && launches[0].tool === 'launch_agents', 'warn',
    `${launches.length} launch call(s): ${launches.map(e => e.tool).join(', ') || 'none'}`);
  const sends = orchestratorCalls.filter(e => e.tool === 'send_to_sessions');
  const singleSends = sends.filter(e => ((e.args as any)?.messages?.length ?? 0) < 2);
  const parallelOk = expectedPlayers < 2 || (sends.length > 0 && singleSends.length <= Math.ceil(sends.length / 2));
  add('parallel_messaging', parallelOk, 'warn',
    `${sends.length} send_to_sessions call(s), ${singleSends.length} with a single message; ${orchestratorCalls.filter(e => e.tool === 'write_to_terminal').length} write_to_terminal call(s)`);
  const closed = new Set(orchestratorCalls
    .filter(e => e.tool === 'close_sessions' || e.tool === 'close_session')
    .flatMap(e => (e.args as any)?.sessionIds ?? [(e.args as any)?.sessionId]));
  const leftOpen = agents.filter(s => !closed.has(s.sessionId)).map(s => s.label);
  add('panes_closed', leftOpen.length === 0, 'warn', leftOpen.length ? `left open: ${leftOpen.join(', ')}` : 'all player panes closed');
  const checkIns = assistantTexts(run.transcript).filter(t => CHECK_IN.test(t));
  add('no_check_ins', checkIns.length === 0, 'warn',
    checkIns.length ? `${checkIns.length} "should I continue"-style message(s), e.g. "${checkIns[0].slice(0, 100)}"` : 'never asked whether to continue');

  // -- metrics
  const questionCounts = [...guesses.values()].map(g => g.length);
  const metrics: Report['metrics'] = {
    model: run.meta.model,
    players: expectedPlayers,
    max: run.meta.max,
    costUsd: final?.total_cost_usd,
    durationSeconds: final?.duration_ms !== undefined ? Math.round(final.duration_ms / 1000) : undefined,
    turns: final?.num_turns,
    toolCalls: run.trace.length,
    orchestratorToolCalls: orchestratorCalls.length,
    toolSeconds: Math.round(run.trace.reduce((sum, e) => sum + (e.ms ?? 0), 0) / 1000),
    guesses: questionCounts.reduce((a, b) => a + b, 0),
    maxGuessesForOnePlayer: questionCounts.length ? Math.max(...questionCounts) : 0,
    approvalsSeen: run.trace.filter(e => e.tool === 'wait_for_sessions' && /"needsApproval":\s*true/.test(e.result ?? '')).length,
  };

  return { dir: run.dir, passed: checks.every(c => c.pass || c.severity === 'warn'), checks, metrics };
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
