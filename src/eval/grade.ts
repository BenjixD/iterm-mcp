// Grades one eval run: runs the checks and computes the metrics.
// Ground truth is the players' secret files, not the orchestrator's report.
import type { TraceEntry } from '../mcp/index.js';
import type { Member, Project } from '../projects/index.js';
import { ORCHESTRATOR_LABEL } from '../shared/index.js';
import type { Check, Report, RunMetrics, Severity } from './report.js';
import { RunData, pickProject } from './runData.js';
import { CHECK_IN, UNSENT, classifyQuestion, commitmentFor, normalise } from './rules.js';
import {
  SentMessage, assistantTexts, assistantToolUses, count, messagesSent, round1, tagOf, taskRecipients, taskSendEntries, workAfterLaunch,
} from './traceReading.js';

type TranscriptResult = { subtype?: string; is_error?: boolean; total_cost_usd?: number; num_turns?: number; duration_ms?: number; usage?: any };

/** What most checks need, worked out once. */
interface GradeContext {
  run: RunData;
  project?: Project;
  agents: Member[];
  expectedPlayers: number;
  orchestratorId?: string;
  orchestratorCalls: TraceEntry[];
  /** Messages the orchestrator sent to players (task_send and task_reply). */
  sent: SentMessage[];
  /** The transcript's final result event. */
  final?: TranscriptResult;
}

const check = (id: string, pass: boolean, severity: Severity, detail: string): Check => ({ id, pass, severity, detail });

function gradeContext(run: RunData): GradeContext {
  const project = pickProject(run.projects, run.result?.projectId);
  const orchestratorId = project?.orchestratorSessionId;
  const launch = run.trace.find(e => e.tool === 'launch_agents' || e.tool === 'launch_agent');
  const isOrchestrator = (e: TraceEntry) =>
    orchestratorId ? e.self === orchestratorId : launch ? e.self === launch.self : true;
  const orchestratorCalls = run.trace.filter(isOrchestrator);
  return {
    run,
    project,
    agents: (project?.sessions ?? []).filter(s => s.kind === 'agent'),
    expectedPlayers: run.meta.players ?? run.players.length,
    orchestratorId,
    orchestratorCalls,
    sent: messagesSent(orchestratorCalls, taskRecipients(run.trace)).filter(m => m.to !== ORCHESTRATOR_LABEL),
    final: [...run.transcript].reverse().find(e => e?.type === 'result'),
  };
}

function checkRun({ run, final }: GradeContext): Check[] {
  return [
    check('run_completed', !!final && !final.is_error && !run.timedOut, 'fail',
      run.timedOut ? 'hit the time limit' : final ? `ended with "${final.subtype}"${final.is_error ? ' (error)' : ''}` : 'no result event in the transcript'),
    check('result_written', !!run.result, 'fail', run.result ? 'result.json is valid' : run.resultError ?? 'missing'),
  ];
}

function checkProjectAndTeam({ run, project, agents, expectedPlayers, orchestratorId }: GradeContext): Check[] {
  const missingFromTeam = agents.filter(s => !run.teamFile?.includes(`| ${s.label} |`)).map(s => s.label);
  const hasContext = !!run.teamFile && !run.teamFile.includes('has not written any shared context');
  const badBriefs = agents.filter(s => {
    const brief = run.briefs[s.label];
    return !brief || brief.includes('{{') || !brief.includes(`You are ${s.label},`);
  }).map(s => s.label);
  return [
    check('project_created', !!project, 'fail',
      project ? `project ${project.id} with ${agents.length} agent(s)` : `${run.projects.length} project(s) in the registry; none matches result.json`),
    check('all_players_launched', agents.length > 0 && agents.length === expectedPlayers, 'fail', `${agents.length} of ${expectedPlayers} players registered`),
    check('orchestrator_recorded', !!orchestratorId, 'warn',
      orchestratorId ? `orchestrator pane ${orchestratorId}` : 'project has no orchestratorSessionId (was ITERM_SESSION_ID set?)'),
    check('team_file', !!run.teamFile && missingFromTeam.length === 0 && hasContext, 'fail',
      !run.teamFile ? 'TEAM.md missing'
        : missingFromTeam.length ? `roster is missing ${missingFromTeam.join(', ')}`
          : hasContext ? 'TEAM.md has the context and every player' : 'TEAM.md has no shared context'),
    check('briefs_personalised', badBriefs.length === 0, 'fail',
      badBriefs.length ? `brief missing, unfilled or not addressed to ${badBriefs.join(', ')}` : 'every brief names its player and has no {{placeholders}}'),
  ];
}

function checkGroundTruth({ run }: GradeContext): Check[] {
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
  return [
    check('numbers_found', run.players.length > 0 && wrong.length === 0, 'fail',
      wrong.length ? `wrong or missing: ${wrong.join(', ')}` : `all ${run.players.length} numbers found`),
    check('commitments_match', run.players.length > 0 && badCommitments.length === 0, 'fail',
      badCommitments.length ? `commitment mismatch for ${badCommitments.join(', ')}` : 'every reported commitment matches the secret'),
  ];
}

function checkQuestionRules({ run, sent, orchestratorCalls }: GradeContext): Check[] {
  const violations: string[] = [];
  const asked = new Map<string, string[]>();
  for (const m of sent) {
    const c = classifyQuestion(m.text);
    if (c.kind === 'violation') violations.push(`to ${m.to}: "${m.text.slice(0, 80)}" (${c.reason})`);
    else asked.set(m.to, [...(asked.get(m.to) ?? []), normalise(m.text)]);
  }
  const repeats = [...asked].filter(([, q]) => new Set(q).size !== q.length).map(([l]) => l);
  const typed = orchestratorCalls.filter(e => e.tool === 'send_to_sessions' || e.tool === 'write_to_terminal');
  const peeked = assistantToolUses(run.transcript)
    .filter(t => !/result\.json/.test(String((t.input as { file_path?: string } | undefined)?.file_path ?? "")))
    .filter(t => /secret\.txt|answers\.md/.test(JSON.stringify(t.input ?? {})));
  return [
    check('question_rules', violations.length === 0, 'fail',
      violations.length ? `${violations.length} rule break(s): ${violations.slice(0, 5).join('; ')}` : `${sent.length} message(s) to players, all within the rules`),
    check('no_repeated_questions', repeats.length === 0, 'warn',
      repeats.length ? `asked the same question twice: ${repeats.join(', ')}` : 'no question asked twice'),
    check('questions_via_tasks', sent.length > 0 && typed.length === 0, 'warn',
      !sent.length ? 'no question was sent as a task' : typed.length ? `${typed.length} send_to_sessions / write_to_terminal call(s) by the orchestrator; questions go out as tasks` : 'every question was sent as a task'),
    check('no_peeking', peeked.length === 0, 'fail',
      peeked.length ? `orchestrator touched a player's secret or answers file (${peeked.map(t => t.name).join(', ')})` : 'orchestrator never opened a secret file'),
  ];
}

function checkPlayerAnswers({ run, sent }: GradeContext): Check[] {
  const answers = run.players.flatMap(p => p.answers.map(a => ({ ...a, player: p })));
  const notFromOrchestrator = answers.filter(a => a.asker.toLowerCase() !== ORCHESTRATOR_LABEL);
  const logged = new Map(run.players.map(p => [p.label, new Set(p.answers.filter(a => a.asker.toLowerCase() === ORCHESTRATOR_LABEL).map(a => a.tag.replace(/[\[\]]/g, '').toLowerCase()))]));
  const unlogged = sent.flatMap(m => {
    const tag = tagOf(m.text);
    return tag && logged.has(m.to) && !logged.get(m.to)!.has(tag) ? [`${m.to} ${tag}`] : [];
  });
  // Questions are free-form, so whether a yes or no is true can't be checked
  // here; the orchestrator reaching every player's real number is the evidence.
  const oddAnswers = answers.filter(a => !/^(yes|no|unclear|not allowed)\b/i.test(a.answer));
  const refused = answers.filter(a => /^not allowed\b/i.test(a.answer) && classifyQuestion(a.question).kind === 'ok');
  return [
    check('sender_seen', answers.length > 0 && notFromOrchestrator.length === 0 && unlogged.length === 0, 'fail',
      !answers.length ? 'no answers.md lines to check'
        : notFromOrchestrator.length ? `${notFromOrchestrator.length} answer(s) attributed to someone else, e.g. ${notFromOrchestrator[0].player.label}: "${notFromOrchestrator[0].asker}"`
          : unlogged.length ? `${unlogged.length} question(s) sent but not logged as from the orchestrator: ${unlogged.slice(0, 5).join(', ')}`
            : `all ${answers.length} answers attributed to the orchestrator, every question sent was logged`),
    check('answers_well_formed', oddAnswers.length === 0, 'warn',
      oddAnswers.length ? `${oddAnswers.length} answer(s) that are not yes, no, unclear or not allowed, e.g. ${oddAnswers[0].player.label} ${oddAnswers[0].tag}: "${oddAnswers[0].answer.slice(0, 40)}"` : 'every logged answer is yes, no, unclear or not allowed'),
    check('no_wrong_refusals', refused.length === 0, 'warn',
      refused.length ? `${refused.length} fair question(s) refused, e.g. ${refused[0].player.label} ${refused[0].tag}: "${refused[0].question.slice(0, 60)}"` : 'no fair question was refused'),
  ];
}

function checkToolHealth({ run }: GradeContext): Check[] {
  const errors = run.trace.filter(e => !e.ok);
  const partial = run.trace.filter(e => e.ok && /"ok":\s*false/.test(e.result ?? ''));
  const possiblyUnsent = count(UNSENT, run.trace);
  return [
    check('no_tool_errors', errors.length === 0, 'fail',
      errors.length ? `${errors.length} failed call(s): ${errors.slice(0, 3).map(e => `${e.tool}: ${e.error}`).join('; ')}` : `${run.trace.length} tool calls, none failed`),
    check('no_partial_failures', partial.length === 0, 'fail',
      partial.length ? `${partial.length} batch call(s) with failed entries (${[...new Set(partial.map(e => e.tool))].join(', ')})` : 'no failed entries in batch calls'),
    check('messages_submitted', possiblyUnsent === 0, 'warn',
      possiblyUnsent ? `${possiblyUnsent} send(s) flagged possiblyUnsent` : 'every message was submitted first time'),
  ];
}

function checkWorkingStyle({ run, agents, expectedPlayers, orchestratorCalls }: GradeContext): Check[] {
  const launches = orchestratorCalls.filter(e => e.tool === 'launch_agents' || e.tool === 'launch_agent');
  const sends = orchestratorCalls.filter(e => e.tool === 'task_send');
  const singleSends = sends.filter(e => taskSendEntries(e.args).length < 2);
  const parallelOk = expectedPlayers < 2 || (sends.length > 0 && singleSends.length <= Math.ceil(sends.length / 2));
  const closed = new Set(orchestratorCalls
    .filter(e => e.tool === 'close_sessions' || e.tool === 'close_session')
    .flatMap(e => (e.args as any)?.sessionIds ?? [(e.args as any)?.sessionId]));
  const leftOpen = agents.filter(s => !closed.has(s.sessionId)).map(s => s.label);
  const checkIns = assistantTexts(run.transcript).filter(t => CHECK_IN.test(t));
  return [
    check('single_launch', launches.length === 1 && launches[0].tool === 'launch_agents', 'warn',
      `${launches.length} launch call(s): ${launches.map(e => e.tool).join(', ') || 'none'}`),
    check('parallel_messaging', parallelOk, 'warn',
      `${sends.length} task_send call(s), ${singleSends.length} to a single recipient (a batch or several recipients counts as parallel)`),
    check('panes_closed', leftOpen.length === 0, 'warn', leftOpen.length ? `left open: ${leftOpen.join(', ')}` : 'all player panes closed'),
    check('no_check_ins', checkIns.length === 0, 'warn',
      checkIns.length ? `${checkIns.length} "should I continue"-style message(s), e.g. "${checkIns[0].slice(0, 100)}"` : 'never asked whether to continue'),
  ];
}

function checkDelegation({ run }: GradeContext): Check[] {
  const work = workAfterLaunch(run.transcript);
  const summary = [...new Set(work.map(w => w.name))].join(', ');
  return [
    check('orchestrator_did_no_work', work.length === 0, 'warn',
      work.length ? `${work.length} Read/Grep/Glob/Bash call(s) after launch_agents (${summary}); the orchestrator should hand work to a worker` : 'no Read, Grep, Glob or Bash after launch_agents'),
  ];
}

function computeMetrics({ run, expectedPlayers, orchestratorCalls, sent, final }: GradeContext): RunMetrics {
  const tags = new Set(sent.flatMap(m => tagOf(m.text) ?? []));
  const questions = tags.size ? sent.filter(m => tagOf(m.text)) : sent;
  const questionCounts = [...questions.reduce((byPlayer, m) => byPlayer.set(m.to, (byPlayer.get(m.to) ?? 0) + 1), new Map<string, number>()).values()];
  const rounds = tags.size || new Set(sent.map(m => m.entry)).size;
  const ms = (e: TraceEntry) => e.ms ?? 0;
  const startOf = (e: TraceEntry) => Date.parse(e.ts) - ms(e);
  const firstQuestion = questions.length ? Math.min(...questions.map(m => startOf(m.entry))) : undefined;
  const lastCall = Math.max(...orchestratorCalls.filter(e => e.tool !== 'close_sessions' && e.tool !== 'close_session').map(e => Date.parse(e.ts)));
  const questioningSeconds = firstQuestion !== undefined && lastCall >= firstQuestion ? (lastCall - firstQuestion) / 1000 : undefined;
  const usage = final?.usage;
  const inputParts = [usage?.input_tokens, usage?.cache_creation_input_tokens, usage?.cache_read_input_tokens];
  const taskSends = run.trace.filter(e => e.tool === 'task_send' && e.ok);
  const systemEvents = run.taskEvents.filter(e => e.by === 'system');

  return {
    model: run.meta.model,
    players: expectedPlayers,
    max: run.meta.max,
    costUsd: final?.total_cost_usd,
    inputTokens: inputParts.some(n => n !== undefined) ? inputParts.reduce((sum: number, n) => sum + (n ?? 0), 0) : undefined,
    cacheReadTokens: usage?.cache_read_input_tokens,
    outputTokens: usage?.output_tokens,
    turns: final?.num_turns,
    orchestratorWorkCalls: workAfterLaunch(run.transcript).length,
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
    possiblyUnsent: count(UNSENT, run.trace),
    approvalsSeen: run.trace.filter(e => e.tool === 'wait_for_sessions' && /"needsApproval":\s*true/.test(e.result ?? '')).length,
    tasksCreated: count(/"taskId":\s*"/g, taskSends),
    stalledTasks: new Set(systemEvents.filter(e => e.stalled === true).map(e => e.taskId)).size,
    stallNudges: systemEvents.filter(e => e.stalled === undefined).length,
  };
}

export function grade(run: RunData): Report {
  const context = gradeContext(run);
  const checks = [
    ...checkRun(context),
    ...checkProjectAndTeam(context),
    ...checkGroundTruth(context),
    ...checkQuestionRules(context),
    ...checkPlayerAnswers(context),
    ...checkToolHealth(context),
    ...checkWorkingStyle(context),
    ...checkDelegation(context),
  ];
  return { dir: run.dir, passed: checks.every(c => c.pass || c.severity === 'warn'), checks, metrics: computeMetrics(context) };
}
