#!/usr/bin/env node
// What agents pay for when they use iterm-mcp, in bytes and ~tokens (bytes / 4).
//   yarn measure              build, then measure
//   yarn measure --no-build   measure the current build/
//   yarn measure --json       machine-readable output
//   yarn measure --no-build --target <checkout>   measure another checkout or worktree (build it first)
// Runs offline, without iTerm: the server gets a throwaway $ITERM_MCP_HOME, the
// task replies come from TaskService with a fake pane, and pane-reading replies
// come from the pure formatter functions.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const targetAt = argv.indexOf('--target');
const root = targetAt >= 0 ? resolve(argv[targetAt + 1]) : join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(argv);
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const rows = [];
const add = (group, name, text, note = '') => rows.push({ group, name, bytes: text == null ? null : bytes(text), note });
const importBuild = (f) => import(pathToFileURL(join(root, 'build', f)).href);
const attempt = async (group, name, fn, note) => {
  try { add(group, name, await fn(), note); } catch (e) { add(group, name, null, `n/a: ${String(e.message).slice(0, 60)}`); }
};

if (!args.has('--no-build')) {
  const r = spawnSync('yarn', ['build'], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
  if (r.status !== 0) { console.error('yarn build failed'); process.exit(1); }
}

/** One server process over stdio; calls go one at a time. */
async function withServer(home, fn) {
  const child = spawn('node', [join(root, 'build/index.js')], {
    cwd: root, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, ITERM_MCP_HOME: home, ITERM_SESSION_ID: 'w0t0p0:MEASURE-ORCH', ITERM_MCP_TRACE: '' },
  });
  const waiting = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch { /* not a reply */ }
    }
  });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const mine = ++id;
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 20000);
    waiting.set(mine, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, params }) + '\n');
  });
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'measure', version: '1' } });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    return await fn({
      init: init.result,
      list: () => rpc('tools/list', {}),
      call: async (name, a) => {
        const m = await rpc('tools/call', { name, arguments: a });
        return m.error ? `ERROR ${m.error.message}` : m.result.content.map((c) => c.text ?? '').join('\n');
      },
    });
  } finally {
    child.kill();
  }
}

const home = mkdtempSync(join(tmpdir(), 'iterm-mcp-measure-'));
try {
  await withServer(home, async (s) => {
    const list = await s.list();
    add('every turn', `tools/list (${list.result.tools.length} tools)`, JSON.stringify(list));
    add('every turn', 'server instructions', s.init.instructions ?? '');
    const sample = [
      ['create_project', { name: 'Demo', description: 'A demo project', orchestratorSessionId: 'MEASURE-ORCH', context: 'Goal: add retries to the billing client.' }],
      ['add_session_to_project', { projectId: 'demo', sessionId: 'MEASURE-W1', label: 'api', kind: 'agent', role: 'Owns the billing API' }],
      ['list_projects', {}],
      ['get_project', { projectId: 'demo' }, 'no pane output'],
    ];
    for (const [name, a, note] of sample) {
      try { add('replies', name, await s.call(name, a), note); } catch (e) { add('replies', name, null, `n/a: ${e.message}`); }
    }
  });
} catch (e) {
  add('every turn', 'server (could not run)', null, String(e.message).slice(0, 60));
} finally {
  rmSync(home, { recursive: true, force: true });
}

// Skills: the frontmatter description is loaded every turn, the whole file when the skill is used.
const skillsDir = join(root, 'skills');
for (const dir of readdirSync(skillsDir).sort()) {
  const file = join(skillsDir, dir, 'SKILL.md');
  if (!existsSync(file)) continue;
  const text = readFileSync(file, 'utf8');
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
  const description = /^description:\s*(.*)$/m.exec(front?.[1] ?? '')?.[1] ?? '';
  add('every turn', `skill ${dir}: description`, description);
  add('when used', `skill ${dir}: whole file`, text);
}

// The team file rules, read by every worker; and the task tools, through TaskService with a fake pane.
await attempt('when used', 'team file rules (with orchestrator)', async () => {
  const { renderTeamFile } = await importBuild('projects/teamFile.js');
  const project = { id: 'p', name: 'P', createdAt: '', sessions: [], orchestratorSessionId: 'O' };
  const text = renderTeamFile(project, '/t/TEAM.md');
  return text.slice(text.indexOf('## Who is talking to you'));
});

const taskHome = mkdtempSync(join(tmpdir(), 'iterm-mcp-measure-'));
try {
  const { default: ProjectStore } = await importBuild('projects/ProjectStore.js');
  const { default: TaskStore } = await importBuild('tasks/TaskStore.js');
  const { default: EventLog } = await importBuild('events/EventLog.js');
  const { default: TaskService } = await importBuild('tasks/TaskService.js');
  const projects = new ProjectStore(taskHome);
  projects.create({ name: 'Demo', orchestratorSessionId: 'ORCH' });
  projects.addMember('demo', { sessionId: 'W1', label: 'api', kind: 'agent' });
  const service = new TaskService({ store: new TaskStore(taskHome), projects, events: new EventLog(taskHome) });
  const orch = service.caller('demo', 'orchestrator');
  const worker = service.caller('demo', 'api');
  const reply = async (name, fn, note) => attempt('replies', name, async () => JSON.stringify(await fn()), note);
  await reply('task_send', () => service.sendMany(orch, { to: 'api', message: 'Add retry to the billing client' }));
  await attempt('replies', 'task pointer typed into the pane', async () => {
    const { mailText } = await importBuild('tasks/MailBox.js');
    return mailText(['T-1']);
  }, 'what the worker sees');
  await reply('task_get', () => service.get(worker, { taskId: 'T-1' }), '1 message');
  await reply('task_update (working)', () => service.update(worker, { taskId: 'T-1', state: 'working' }));
  await reply('task_update (completed)', () => service.update(worker, { taskId: 'T-1', state: 'completed', message: 'Added retry with backoff', artifacts: [{ name: 'summary', text: 'branch api-retry; tests pass' }] }));
  await reply('task_list', () => service.list(orch, {}), '1 task');
  await reply('task_wait', () => service.wait(orch, { timeoutSeconds: 1 }), 'no news');
} catch (e) {
  add('replies', 'task tools (could not run)', null, String(e.message).slice(0, 60));
} finally {
  rmSync(taskHome, { recursive: true, force: true });
}

// Pure formatters.
await attempt('replies', 'write_to_terminal', async () => {
  const { writeToTerminalReply } = await importBuild('terminal/TerminalWriter.js');
  return writeToTerminalReply('a\nb', Array.from({ length: 14 }, (_, i) => `l${i}`).join('\n'));
}, '12 new lines');
await attempt('replies', 'read_terminal_output', async () => {
  const { compactOutput } = await importBuild('terminal/paneOutput.js');
  return compactOutput(readFileSync(join(root, 'test/fixtures/opencode-done-narrow.txt'), 'utf8'));
}, 'compactOutput of a fixture pane');

const order = ['every turn', 'when used', 'replies'];
rows.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
const everyTurn = rows.filter((r) => r.group === 'every turn').reduce((n, r) => n + (r.bytes ?? 0), 0);
if (args.has('--json')) {
  console.log(JSON.stringify({ rows, everyTurn: { bytes: everyTurn, tokens: Math.round(everyTurn / 4) } }, null, 2));
} else {
  const num = (n) => (n == null ? '-' : n.toLocaleString('en-US'));
  const w = Math.max(...rows.map((r) => r.name.length));
  let group = '';
  for (const r of rows) {
    if (r.group !== group) {
      group = r.group;
      console.log(`\n${group.toUpperCase()}${group === 'every turn' ? ' (in context on every turn)' : group === 'when used' ? ' (read when the skill or team file is opened)' : ' (tool results, offline samples)'}`);
    }
    console.log(`  ${r.name.padEnd(w)} ${num(r.bytes).padStart(8)} B ${num(r.bytes == null ? null : Math.round(r.bytes / 4)).padStart(7)} tok${r.note ? '  ' + r.note : ''}`);
  }
  console.log(`\nPAID EVERY TURN: ${num(everyTurn)} B, ~${num(Math.round(everyTurn / 4))} tokens (tools/list + instructions + skill descriptions)`);
}
