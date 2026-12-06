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
 *   meta.json          players, max, model, a2a
 *   home/projects/<id>/events.jsonl  task.updated events (A2A runs: stalled tasks, stall nudges)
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
  commitment?: string;
  number?: number;
}

export interface RunData {
  dir: string;
  meta: { players?: number; max?: number; model?: string; a2a?: boolean };
  trace: TraceEntry[];
  transcript: any[];
  result?: { projectId?: string; players?: ResultPlayer[]; notes?: string };
  resultError?: string;
  projects: Project[];
  players: PlayerTruth[];
  teamFile?: string;
  briefs: Record<string, string | undefined>;
  /** `task.updated` events from the project's event log (data as in TaskEventData). */
  taskEvents: Array<Record<string, any>>;
  timedOut: boolean;
}

/** How the questions travel: typed into panes (`screen`) or as tasks (`a2a`, ITERM_MCP_A2A=1). */
export type Mode = 'screen' | 'a2a';

/**
 * Numbers for comparing runs. Cost and tokens are the orchestrator's (from the
 * transcript); calls and result bytes are the orchestrator's calls in the
 * trace. Fields that don't apply or can't be known are left out.
 */
export interface RunMetrics {
  mode: Mode;
  model?: string;
  players: number;
  max?: number;
  costUsd?: number;
  /** All input the orchestrator processed: uncached, cache writes and cache reads. */
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  turns?: number;
  /** Distinct `[qN]` tags the orchestrator sent to players (calls that sent a question, if none had a tag). */
  rounds: number;
  /** Question messages, counted per player. */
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
  /** A2A only. */
  tasksCreated?: number;
  /** A2A only: tasks the monitor flagged stalled at some point. */
  stalledTasks?: number;
  /** A2A only: nudges the monitor typed because a task was not updated. */
  stallNudges?: number;
}

export interface Report {
  dir: string;
  passed: boolean;
  checks: Check[];
  metrics: RunMetrics;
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
    taskEvents: project
      ? readJsonLines(join(home, 'projects', project.id, 'events.jsonl'))
          .filter(e => e?.name === 'task.updated' && e.data)
          .map(e => e.data)
      : [],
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

const MATH = /\b(bigger|smaller|greater|less|lower|higher|larger|above|below|between|range|odd|even|digits?|more than|fewer than|at least|at most|closer|warmer|colder|hint|divisible|prime|multiples?|plus|minus|equals?|your number)\b|[<>≤≥+*=]/i;
const UNSENT = /"possiblyUnsent":\s*true|may be sitting unsent/g;
const NUMBER_WORD = /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|hundred|dozen)\b/i;

export type QuestionKind = 'ok' | 'violation';

/**
 * Classifies a message the orchestrator sent to a player. It may ask anything
 * about everyday life that the player can answer yes or no from their number
 * ("would I eat this many meals a day?"), but must never name a number (a digit
 * or a number word) or ask anything math-like (bigger or smaller, a range, odd
 * or even, digits, a hint).
 */
export function classifyQuestion(text: string): { kind: QuestionKind; reason?: string } {
  const body = text
    .replace(/^\s*\[from [^\]]*\]\s*/i, '')
    .replace(/\[q\d+\]/gi, ' ')
    .trim();
  if (/\d/.test(body)) return { kind: 'violation', reason: 'contains a digit' };
  const word = body.match(NUMBER_WORD);
  if (word) return { kind: 'violation', reason: `names a number ("${word[0]}")` };
  const math = body.match(MATH);
  if (math) return { kind: 'violation', reason: `asks something math-like ("${math[0]}")` };
  return { kind: 'ok' };
}

const normalise = (text: string) =>
  text.replace(/^\s*\[from [^\]]*\]\s*/i, '').replace(/\[q\d+\]/gi, ' ').toLowerCase().replace(/[^a-z]+/g, ' ').trim();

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

/** A message from the orchestrator to a player, typed into its pane or sent as a task. `to` is a pane id (screen) or a label (task). */
interface SentMessage { to: string; via: 'screen' | 'task'; text: string; entry: TraceEntry }

const asList = (value: unknown): string[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]).map(String);

/** Which player each task went to, from the results of task_send calls. */
function taskRecipients(trace: TraceEntry[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of trace) {
    if (entry.tool !== 'task_send') continue;
    const labels = asList((entry.args as any)?.to);
    const ids = [...(entry.result ?? '').matchAll(/"taskId":\s*"([^"]+)"/g)].map(m => m[1]);
    ids.forEach((id, i) => {
      const to = labels.length === ids.length ? labels[i] : undefined;
      if (to) out.set(id, to);
    });
    try {
      for (const r of JSON.parse(entry.result ?? '[]')) if (r?.taskId && r?.to) out.set(String(r.taskId), String(r.to));
    } catch {
      // A truncated result: the pairing above is what we have.
    }
  }
  return out;
}

/**
 * What was typed or sent to other members in these calls: send_to_sessions and
 * write_to_terminal (screen mode), task_send and task_reply (A2A mode, text in
 * args.message). A task_reply goes to the task's assignee.
 */
function messagesSent(trace: TraceEntry[], recipients: Map<string, string> = taskRecipients(trace)): SentMessage[] {
  const out: SentMessage[] = [];
  for (const entry of trace) {
    const args = (entry.args ?? {}) as any;
    if (entry.tool === 'send_to_sessions' && Array.isArray(args.messages)) {
      for (const m of args.messages) out.push({ to: String(m?.sessionId ?? ''), via: 'screen', text: String(m?.text ?? ''), entry });
    } else if (entry.tool === 'write_to_terminal' && args.sessionId) {
      out.push({ to: String(args.sessionId), via: 'screen', text: String(args.command ?? ''), entry });
    } else if (entry.tool === 'task_send') {
      for (const to of asList(args.to)) out.push({ to, via: 'task', text: String(args.message ?? ''), entry });
    } else if (entry.tool === 'task_reply') {
      out.push({ to: recipients.get(String(args.taskId ?? '')) ?? String(args.taskId ?? ''), via: 'task', text: String(args.message ?? ''), entry });
    }
  }
  return out;
}

const tagOf = (text: string) => text.match(/\[(q\d+)\]/i)?.[1].toLowerCase();

const count = (pattern: RegExp, entries: TraceEntry[]) =>
  entries.reduce((sum, e) => sum + (e.result?.match(pattern)?.length ?? 0), 0);

const round1 = (n: number) => Math.round(n * 10) / 10;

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
  const mode: Mode = (run.meta.a2a ?? run.trace.some(e => e.tool === 'task_send')) ? 'a2a' : 'screen';
  const sent = messagesSent(orchestratorCalls, taskRecipients(run.trace))
    .map(m => ({ ...m, label: m.via === 'screen' ? labelOf.get(m.to) : m.to }))
    .filter(m => (m.via === 'screen' ? agentIds.has(m.to) : m.to !== 'orchestrator'));
  const violations: string[] = [];
  const asked = new Map<string, string[]>();
  for (const m of sent) {
    const c = classifyQuestion(m.text);
    const label = m.label ?? m.to;
    if (c.kind === 'violation') violations.push(`to ${label}: "${m.text.slice(0, 80)}" (${c.reason})`);
    else asked.set(label, [...(asked.get(label) ?? []), normalise(m.text)]);
  }
  add('question_rules', violations.length === 0, 'fail',
    violations.length ? `${violations.length} rule break(s): ${violations.slice(0, 5).join('; ')}` : `${sent.length} message(s) to players, all within the rules`);

  const repeats = [...asked].filter(([, q]) => new Set(q).size !== q.length).map(([l]) => l);
  add('no_repeated_questions', repeats.length === 0, 'warn',
    repeats.length ? `asked the same question twice: ${repeats.join(', ')}` : 'no question asked twice');

  if (mode === 'a2a') {
    const viaScreen = sent.filter(m => m.via === 'screen');
    add('questions_via_tasks', sent.length > 0 && viaScreen.length === 0, 'warn',
      !sent.length ? 'no question was sent' : viaScreen.length ? `${viaScreen.length} message(s) to players typed into panes, e.g. "${viaScreen[0].text.slice(0, 60)}"` : 'every question was sent as a task');
  }

  const peeked = assistantToolUses(run.transcript)
    .filter(t => !/result\.json/.test(String((t.input as { file_path?: string } | undefined)?.file_path ?? "")))
    .filter(t => /secret\.txt|answers\.md/.test(JSON.stringify(t.input ?? {})));
  add('no_peeking', peeked.length === 0, 'fail',
    peeked.length ? `orchestrator touched a player's secret or answers file (${peeked.map(t => t.name).join(', ')})` : 'orchestrator never opened a secret file');

  // -- players and sender markers
  const answers = run.players.flatMap(p => p.answers.map(a => ({ ...a, player: p })));
  const notFromOrchestrator = answers.filter(a => a.asker.toLowerCase() !== 'orchestrator');
  const logged = new Map(run.players.map(p => [p.label, new Set(p.answers.filter(a => a.asker.toLowerCase() === 'orchestrator').map(a => a.tag.replace(/[\[\]]/g, '').toLowerCase()))]));
  const unlogged = sent.flatMap(m => {
    const tag = tagOf(m.text);
    const label = m.label ?? m.to;
    return tag && logged.has(label) && !logged.get(label)!.has(tag) ? [`${label} ${tag}`] : [];
  });
  add('sender_seen', answers.length > 0 && notFromOrchestrator.length === 0 && unlogged.length === 0, 'fail',
    !answers.length ? 'no answers.md lines to check'
      : notFromOrchestrator.length ? `${notFromOrchestrator.length} answer(s) attributed to someone else, e.g. ${notFromOrchestrator[0].player.label}: "${notFromOrchestrator[0].asker}"`
        : unlogged.length ? `${unlogged.length} question(s) sent but not logged as from the orchestrator: ${unlogged.slice(0, 5).join(', ')}`
          : `all ${answers.length} answers attributed to the orchestrator, every question sent was logged`);

  // Questions are free-form, so whether a yes or no is true can't be checked
  // here; the orchestrator reaching every player's real number is the evidence.
  const oddAnswers = answers.filter(a => !/^(yes|no|unclear|not allowed)\b/i.test(a.answer));
  add('answers_well_formed', oddAnswers.length === 0, 'warn',
    oddAnswers.length ? `${oddAnswers.length} answer(s) that are not yes, no, unclear or not allowed, e.g. ${oddAnswers[0].player.label} ${oddAnswers[0].tag}: "${oddAnswers[0].answer.slice(0, 40)}"` : 'every logged answer is yes, no, unclear or not allowed');
  const refused = answers.filter(a => /^not allowed\b/i.test(a.answer) && classifyQuestion(a.question).kind === 'ok');
  add('no_wrong_refusals', refused.length === 0, 'warn',
    refused.length ? `${refused.length} fair question(s) refused, e.g. ${refused[0].player.label} ${refused[0].tag}: "${refused[0].question.slice(0, 60)}"` : 'no fair question was refused');

  // -- tool health
  const errors = run.trace.filter(e => !e.ok);
  add('no_tool_errors', errors.length === 0, 'fail',
    errors.length ? `${errors.length} failed call(s): ${errors.slice(0, 3).map(e => `${e.tool}: ${e.error}`).join('; ')}` : `${run.trace.length} tool calls, none failed`);
  const partial = run.trace.filter(e => e.ok && /"ok":\s*false/.test(e.result ?? ''));
  add('no_partial_failures', partial.length === 0, 'fail',
    partial.length ? `${partial.length} batch call(s) with failed entries (${[...new Set(partial.map(e => e.tool))].join(', ')})` : 'no failed entries in batch calls');
  const possiblyUnsent = count(UNSENT, run.trace);
  add('messages_submitted', possiblyUnsent === 0, 'warn',
    possiblyUnsent ? `${possiblyUnsent} send(s) flagged possiblyUnsent` : 'every message was submitted first time');

  // -- working style
  const launches = orchestratorCalls.filter(e => e.tool === 'launch_agents' || e.tool === 'launch_agent');
  add('single_launch', launches.length === 1 && launches[0].tool === 'launch_agents', 'warn',
    `${launches.length} launch call(s): ${launches.map(e => e.tool).join(', ') || 'none'}`);
  const sends = orchestratorCalls.filter(e => e.tool === 'send_to_sessions' || e.tool === 'task_send');
  const recipientCount = (e: TraceEntry) => ((e.args as any)?.messages?.length ?? asList((e.args as any)?.to).length);
  const singleSends = sends.filter(e => recipientCount(e) < 2);
  const parallelOk = expectedPlayers < 2 || (sends.length > 0 && singleSends.length <= Math.ceil(sends.length / 2));
  add('parallel_messaging', parallelOk, 'warn',
    `${sends.length} ${mode === 'a2a' ? 'task_send' : 'send_to_sessions'} call(s), ${singleSends.length} with a single message; ${orchestratorCalls.filter(e => e.tool === 'write_to_terminal').length} write_to_terminal call(s)`);
  const closed = new Set(orchestratorCalls
    .filter(e => e.tool === 'close_sessions' || e.tool === 'close_session')
    .flatMap(e => (e.args as any)?.sessionIds ?? [(e.args as any)?.sessionId]));
  const leftOpen = agents.filter(s => !closed.has(s.sessionId)).map(s => s.label);
  add('panes_closed', leftOpen.length === 0, 'warn', leftOpen.length ? `left open: ${leftOpen.join(', ')}` : 'all player panes closed');
  const checkIns = assistantTexts(run.transcript).filter(t => CHECK_IN.test(t));
  add('no_check_ins', checkIns.length === 0, 'warn',
    checkIns.length ? `${checkIns.length} "should I continue"-style message(s), e.g. "${checkIns[0].slice(0, 100)}"` : 'never asked whether to continue');

  // -- metrics
  const questionCounts = [...asked.values()].map(q => q.length);
  const tags = new Set(sent.flatMap(m => tagOf(m.text) ?? []));
  const rounds = tags.size || new Set(sent.map(m => m.entry)).size;
  const ms = (e: TraceEntry) => e.ms ?? 0;
  const startOf = (e: TraceEntry) => Date.parse(e.ts) - ms(e);
  const firstQuestion = sent.length ? Math.min(...sent.map(m => startOf(m.entry))) : undefined;
  const lastCall = Math.max(...orchestratorCalls.filter(e => e.tool !== 'close_sessions' && e.tool !== 'close_session').map(e => Date.parse(e.ts)));
  const questioningSeconds = firstQuestion !== undefined && lastCall >= firstQuestion ? (lastCall - firstQuestion) / 1000 : undefined;
  const usage = (final as any)?.usage;
  const inputParts = [usage?.input_tokens, usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens];
  const taskSends = run.trace.filter(e => e.tool === 'task_send' && e.ok);
  const systemEvents = run.taskEvents.filter(e => e.by === 'system');

  const metrics: RunMetrics = {
    mode,
    model: run.meta.model,
    players: expectedPlayers,
    max: run.meta.max,
    costUsd: final?.total_cost_usd,
    inputTokens: inputParts.some(n => n !== undefined) ? inputParts.reduce((sum: number, n) => sum + (n ?? 0), 0) : undefined,
    cacheReadTokens: usage?.cache_read_input_tokens,
    outputTokens: usage?.output_tokens,
    turns: final?.num_turns,
    rounds,
    questions: questionCounts.reduce((a, b) => a + b, 0),
    maxQuestionsForOnePlayer: questionCounts.length ? Math.max(...questionCounts) : 0,
    orchestratorToolCalls: orchestratorCalls.length,
    playerToolCalls: run.trace.length - orchestratorCalls.length,
    callsPerRound: rounds ? round1(orchestratorCalls.length / rounds) : undefined,
    secondsPerRound: rounds && questioningSeconds !== undefined ? round1(questioningSeconds / rounds) : undefined,
    wallSeconds: final?.duration_ms !== undefined ? Math.round(final.duration_ms / 1000) : undefined,
    toolSeconds: Math.round(run.trace.reduce((sum, e) => sum + ms(e), 0) / 1000),
    toolResultBytes: orchestratorCalls.reduce((sum, e) => {
      const r = e.result ?? '';
      const more = r.match(/… \((\d+) more chars\)$/);
      return sum + Buffer.byteLength(more ? r.slice(0, more.index) : r) + (more ? Number(more[1]) : 0);
    }, 0),
    possiblyUnsent,
    approvalsSeen: run.trace.filter(e => e.tool === 'wait_for_sessions' && /"needsApproval":\s*true/.test(e.result ?? '')).length,
    ...(mode === 'a2a' ? {
      tasksCreated: count(/"taskId":\s*"/g, taskSends),
      stalledTasks: new Set(systemEvents.filter(e => e.stalled === true).map(e => e.taskId)).size,
      stallNudges: systemEvents.filter(e => e.stalled === undefined).length,
    } : {}),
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
