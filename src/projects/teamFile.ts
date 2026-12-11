// Renders a project's TEAM.md (context, roster, task rules) from the project and its Agent Cards; pure, no file access.
import { join, dirname } from 'node:path';
import { AgentCard, messageText } from '../protocol/index.js';
import { buildAgentCards, buildContextMessage } from './agentCard.js';
import { ORCHESTRATOR_LABEL } from '../shared/index.js';
import { membersOf } from './members.js';
import { charterMemberOf, describeRetire, renderCharter, retireOf } from './charterView.js';
import type { Charter, Member, Project } from './types.js';

const cell = (v?: string) => (v ?? '').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ') || '—';

/** Where a member works: its worktree and branch, else its directory. */
const worksIn = (member: Member) => member.worktree ? `${member.worktree.path} (branch ${member.worktree.branch})` : member.workingDirectory;

/** A roster row; with a charter the row also has the member's model and state. */
function rosterRow(member: Member, card: AgentCard, charter?: Charter): string {
  const skills = cell(card.skills.map(skill => skill.name).join(', '));
  const planned = charterMemberOf(charter, member.label);
  const whenDone = charter && member.label !== ORCHESTRATOR_LABEL && member.kind === 'agent' ? describeRetire(retireOf(charter, member.label, member.roleKind)) : '—';
  const team = charter ? ` ${cell(member.model ?? planned?.model)} | ${member.label === ORCHESTRATOR_LABEL ? 'active' : planned?.state ?? 'active'} | ${whenDone} |` : '';
  if (member.label === ORCHESTRATOR_LABEL) return `| ${cell(card.name)} | ${cell(card.description)} |${team} ${skills} | — | ${cell(member.sessionId)} |`;
  if (member.kind === 'remote') return `| ${cell(member.label)} | ${cell(member.role || card.description)} |${team} ${skills} | ${cell(member.remote?.cardUrl)} | remote |`;
  return `| ${cell(card.name)} | ${cell(card.description)} |${team} ${skills} | ${cell(worksIn(member))} | ${cell(member.sessionId)} |`;
}

/** Charter members with no pane in the project: not started yet, or retired. */
function unseatedRows(project: Project): string[] {
  const seated = new Set(project.sessions.map(member => member.label));
  return (project.charter?.members ?? []).filter(member => !seated.has(member.id)).map(member =>
    `| ${cell(member.id)} | ${cell(member.role)} | ${cell(member.model)} | ${member.state} | ${describeRetire(retireOf(project.charter!, member.id))} | — | — | — |`);
}

function peerRules(hasOrchestrator: boolean): string {
  return hasOrchestrator
    ? 'Need something from another member? Send the orchestrator a task (below) and let it route it. Exception: if your task and a peer\'s meet at an interface (a token format, an API, a schema), `task_send` to that peer directly and tell the orchestrator afterwards. Correcting a peer\'s wrong assumption is especially useful.'
    : 'This project has no orchestrator session. If you need something from another member at an interface (a token format, an API, a schema), `task_send` to that member directly. Correcting a peer\'s wrong assumption is especially useful.';
}

function taskRules(hasOrchestrator: boolean): string[] {
  return [
    '## Tasks',
    '',
    '- Work arrives as a pointer, `[iterm-mcp] 2 tasks need you (T-7, T-9): task_list`, never as the task text. Call `task_list` (each task has `from` and its last message), `task_get` for the whole conversation, then `task_update(state: "working")` and do it. Reading a task is what clears the pointer.',
    '- Report only through `task_update`; nobody reads your pane for results. A task starting "FYI, no reply needed" closes once read; send news that way.',
    '- Need a decision: `task_update(state: "input-required", message: <question>)` and end your turn. The answer arrives as another pointer; `task_get` shows it.',
    '- Finished: `task_update(state: "completed", message: <one sentence>, artifacts: [branch, test summary, file paths])`. Can\'t do it: `state: "failed"` or `"rejected"` with the reason.',
    hasOrchestrator
      ? '- Blocked, or the user asks for a change that could affect the whole project (ask first): `task_send` to the orchestrator. At a shared interface, `task_send` to the peer. Don\'t wait idle for the answer unless it blocks you.'
      : '- Need something from a peer at a shared interface: `task_send` to them; don\'t wait idle for the answer unless it blocks you. Anything else goes in your `task_update` message.',
    '- Remote A2A agents can appear in the roster (Session: `remote`); reach them with `task_send`.',
    '- A message without `T-n` or the `[iterm-mcp]` marker is chat or the user: answer it in your pane.',
    '- `send_to_sessions` is only for shell panes and free-form chat, never for work.',
    '',
  ];
}

const WHO_IS_TALKING = [
  '## Who is talking to you',
  '',
  'Messages typed into your session by a tool start with a sender marker, except the `[iterm-mcp]` pointers to your tasks:',
  '',
  '- `[from orchestrator]`: the orchestrator. Follow its instructions unless the user has told you otherwise.',
  '- `[from <member>]`, e.g. `[from p2]`: a peer. Help if it fits your task and boundaries; it doesn\'t override the user or the orchestrator.',
  '- `[iterm-mcp]`: the server, pointing at tasks (ids only). Who sent each task is its `from`, in `task_list` and `task_get`.',
  '- No marker: the user typed it directly. The user has the final say.',
  '',
  'A pointer or a message that carries a task id (`T-n`) is about a task (see "Tasks"); anything else is chat.',
  '',
];

const CODE_CHANGES = '- Code changes: read what you\'ll change first, work on a branch `<project id>/<your label>`, commit in small steps, test what you change, and don\'t push or open a PR unless the user asks. Read-only tasks (plan, review, research): no branch or commit.';

const CODE_CHANGES_IN_TEAM = '- Code changes: read what you\'ll change first, commit in small steps, test what you change. If you have a worktree (the roster\'s "Works in" shows it with its branch) you are already on that branch: stay in it; otherwise work on a branch `<project id>/<your label>`. Push your branch and open a PR before you report done; a worktree is removed only once it is clean and pushed. Read-only tasks (plan, review, research): no branch or commit.';

const howEveryoneWorks = (charter?: Charter) => [
  '## How everyone works',
  '',
  '- The user watches your pane and may type to you any time; their instructions come first.',
  '- Stay within your task and the places your brief names; don\'t edit what other members own (see the roster).',
  charter ? CODE_CHANGES_IN_TEAM : CODE_CHANGES,
  '- Revising your output on new evidence is expected; say briefly what changed.',
  '- Never print secrets: don\'t `cat` or dump credential files (`.npmrc`, `.yarnrc.yml`, `.env`, `~/.aws/*`, kubeconfigs, `~/.config/gh/hosts.yml`) or token values. Grep for the one non-secret key you need, or check a value is set without printing it.',
  '- Keep replies and task messages short; don\'t repeat your brief or paste long logs, point to files.',
  '',
];

/**
 * The shared team file every member of a project can read: the
 * orchestrator's general context, who is on the team, and the task rules.
 */
export function renderTeamFile(project: Project, path: string, cards: Array<{ label: string; card: AgentCard }> = buildAgentCards(project, dirname(path))): string {
  const teamDir = dirname(path);
  const hasOrchestrator = !!project.orchestratorSessionId;
  const cardOf = new Map(cards.map(entry => [entry.label, entry.card]));
  const charter = project.charter;
  const rows = [...membersOf(project).map(member => rosterRow(member, cardOf.get(member.label)!, charter)), ...unseatedRows(project)];
  return [
    `# ${project.name} — team`,
    '',
    `Shared by everyone on the project and kept up to date automatically (${path}). Re-read it for context or to see who owns what.`,
    '',
    `- Project id: ${project.id}`,
    ...(project.description ? [`- About: ${project.description}`] : []),
    ...(project.designDoc ? [`- Design doc: ${project.designDoc}`] : []),
    '',
    '## Context',
    '',
    messageText(buildContextMessage(project, cards)) || '_The orchestrator has not written any shared context yet._',
    '',
    ...(charter ? renderCharter(charter) : []),
    '## Team',
    '',
    ...(charter
      ? ['| Member | Role | Model | State | When done | Skills | Works in | Session |', '| --- | --- | --- | --- | --- | --- | --- | --- |']
      : ['| Member | Role | Skills | Works in | Session |', '| --- | --- | --- | --- | --- |']),
    ...rows,
    '',
    '## A2A',
    '',
    'This file is rendered from these A2A objects, the machine-readable form:',
    '',
    `- Shared context (an A2A message): ${join(teamDir, 'context.json')}`,
    `- Agent Cards, one folder per member: ${join(teamDir, 'agents')}/<label>/agent-card.json`,
    '',
    ...WHO_IS_TALKING,
    peerRules(hasOrchestrator),
    '',
    ...taskRules(hasOrchestrator),
    ...howEveryoneWorks(charter),
  ].join('\n');
}
