// Reads a run folder of the guessing-game eval into RunData (see evals/README.md for the folder).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TraceEntry } from '../mcp/trace.js';
import type { Project } from '../projects/types.js';

/**
 * The folder of one run of the guessing-game eval (see evals/README.md).
 *
 * A run folder holds:
 *   trace.jsonl        one line per tool call, from every copy of the server
 *   transcript.jsonl   the orchestrator's `claude -p --output-format stream-json`
 *   result.json        what the orchestrator says it found
 *   home/projects.json the project registry (and TEAM.md, briefs)
 *   players/<label>/   secret.txt, commitment.txt, answers.md
 *   meta.json          players, max, model
 *   home/projects/<id>/events.jsonl  task.updated events (stalled tasks, stall nudges)
 *
 * Ground truth comes from the players' secret files, never from what the
 * orchestrator reports.
 */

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
  meta: { players?: number; max?: number; model?: string };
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

export function pickProject(projects: Project[], id?: string): Project | undefined {
  return projects.find(p => p.id === id) ?? (projects.length === 1 ? projects[0] : undefined);
}
