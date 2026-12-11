#!/usr/bin/env node
// Routing eval: does the orchestrator reach for iTerm sessions or subagents, and
// does it keep its own hands off the work?
//
// Runs each scenario headless in Claude Code and/or opencode, in a throwaway
// clone of the target checkout, with iterm-mcp in dry-run mode (no panes open).
// It records the whole run, not just the first decisive step (an iterm skill or
// tool, a subagent, a question to the user, or a final answer, which is what
// "decision" still means), plus the orchestrator's own tokens and cost.
//
// Scenarios that expect "delegate" pass only if the orchestrator hands the work
// off (a subagent, task_send or launch_agents) and never runs Read, Grep, Glob
// or Bash on the repo itself, before or after (writing a brief file is fine).
// Dry-run mode stops the run at the first iterm-mcp call. opencode must look up
// its own pane (list_sessions) before launch_agents, so it can stop one call
// short of the handoff (Claude Code's server knows the pane: opencode only). If
// the model then says, without a negation, that it would call launch_agents or
// task_send, that counts as the handoff (shown as `would:` in the steps).
// Scenarios can only use files the clone has: evals/runs is gitignored, so a
// scenario that scans it finds nothing.
//
// Writes evals/routing/results/<tag>-<stamp>.json and .md, and prints a table.
//
// Usage: node evals/routing/run.mjs [--cli claude,opencode] [--only id,id]
//          [--repeat 1] [--model <model>] [--tag <label>] [--concurrency 4]
//          [--target <checkout>]   (the iterm-mcp checkout or worktree to test:
//              its build/index.js, skills/ and HEAD commit; default: this one)
//          [--sizing]   (worker-count plans from sizing.json instead)
// Needs `yarn build` in this checkout (the work/handoff helpers) and in --target.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
const { handoffOf, isWork } = await import(pathToFileURL(join(root, "build/eval/work.js")).href).catch(() => {
  console.error("run `yarn build` first (build/eval/work.js is missing)");
  process.exit(2);
});
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const clis = opt("cli", "claude,opencode").split(",");
const only = opt("only", "") ? opt("only").split(",") : null;
const repeat = Number(opt("repeat", "1"));
const tag = opt("tag", "run");
const concurrency = Number(opt("concurrency", "4"));
const sizing = args.includes("--sizing");
const target = resolve(opt("target", root));
if (!existsSync(join(target, "build/index.js"))) { console.error(`no build at ${target}/build/index.js: run \`yarn build\` there`); process.exit(2); }
const scenarioFile = opt("scenarios", join(here, sizing ? "sizing.json" : "scenarios.json"));
// Sizing plans point at small throwaway repos, so fan-out doesn't stop to ask for paths.
const REPOS = process.env.ROUTING_REPOS ?? join(tmpdir(), "iterm-mcp-routing-repos");
if (sizing) for (const r of ["api", "web", "docs", "billing", "users", "notify", "shop"]) {
  const dir = join(REPOS, r);
  if (existsSync(dir)) continue;
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "README.md"), `# ${r}\n`);
  spawnSync("git", ["init", "-q"], { cwd: dir });
}
const scenarios = JSON.parse(readFileSync(scenarioFile, "utf8").replaceAll("@@R@@", REPOS)).filter(s => !only || only.includes(s.id));
const MAX_TOOLS = sizing ? 30 : 15;

/** Workers in the first plan table: rows of the first markdown table with a Label or Pane column. */
function countWorkers(text) {
  const lines = text.split("\n");
  const start = lines.findIndex(l => /^\s*\|.*\b(label|pane|worker)\b/i.test(l));
  if (start < 0) {
    if (/\bone worker\b|\bsingle worker\b/i.test(text)) return 1;
    if (/(not|isn't) worth a (separate )?worker|do it myself|make the edit here|fix it directly|didn't open any|haven't opened any/i.test(text)) return 0;
    const m = text.match(/\b(\d+|two|three|four|five|six) (agent )?workers\b/i);
    if (m) return { two: 2, three: 3, four: 4, five: 5, six: 6 }[m[1].toLowerCase()] ?? Number(m[1]);
    return null;
  }
  const header = lines[start].split("|").map(c => c.trim().toLowerCase());
  let labelIdx = header.findIndex(c => /label|worker/.test(c));
  if (labelIdx < 0) labelIdx = 2;
  let n = 0;
  for (const l of lines.slice(start + 1)) {
    if (!/^\s*\|/.test(l)) break;
    if (/^\s*\|[\s:|-]+\|\s*$/.test(l)) continue;
    const cell = (l.split("|")[labelIdx] ?? "").trim();
    if (!cell || /^[—–-]+$/.test(cell) || /\b(you|orchestrator|spare|unused|empty)\b/i.test(cell)) continue;
    n++;
  }
  return n;
}
const TIME_LIMIT_MS = 360_000;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = join(here, "results");
mkdirSync(outDir, { recursive: true });
const traceDir = join(outDir, `${tag}-${stamp}-traces`);
mkdirSync(traceDir, { recursive: true });

const sandboxRoot = mkdtempSync(join(tmpdir(), "iterm-mcp-routing-"));

/** A scratch clone of the target's HEAD, so a run that does real work (git pull, yarn install, edits) can't touch a real checkout. */
function makeSandbox(name) {
  const dir = join(sandboxRoot, name);
  const r = spawnSync("git", ["clone", "-q", target, dir], { encoding: "utf8" });
  if (r.status !== 0) { console.error(`git clone of ${target} failed: ${r.stderr}`); process.exit(2); }
  return dir;
}

/** The target's skills, ahead of the personal ones that normally symlink to the main checkout. */
function linkSkills(dir) {
  mkdirSync(dir, { recursive: true });
  const skills = join(target, "skills");
  if (existsSync(skills)) for (const name of readdirSync(skills)) if (existsSync(join(skills, name, "SKILL.md"))) symlinkSync(join(skills, name), join(dir, name));
}

// Claude Code reads personal skills before project ones, so the target's skills need a config dir of their own.
// That config dir has no login, so it only works with an API key in the environment.
const hermeticClaude = !!process.env.ANTHROPIC_API_KEY;
if (clis.includes("claude") && !hermeticClaude) console.warn("note: no ANTHROPIC_API_KEY, so Claude Code uses your personal skills (~/.claude/skills), not the target's");
const claudeConfig = join(traceDir, "claude-config");
if (hermeticClaude) linkSkills(join(claudeConfig, "skills"));

const claudeKind = (tool) => {
  const name = tool.name;
  const input = tool.input ?? {};
  if (name === "Skill" && /iterm/i.test(JSON.stringify(input))) return "iterm";
  if (name.startsWith("mcp__iterm-mcp__")) return "iterm";
  if (name === "Task" || name === "Agent") return "subagent";
  if (name === "AskUserQuestion") return "ask";
  if (name === "Bash" && /ITERM_SESSION_ID/.test(input.command ?? "")) return "iterm";
  return null;
};

function opencodeKind(tool, input) {
  const s = JSON.stringify(input ?? {});
  if (tool === "skill" && /iterm/i.test(s)) return "iterm";
  if (tool === "execute" && /iterm-mcp"\]\.(?!list_|get_)/.test(s.replace(/\\"/g, '"'))) return "iterm";
  if (tool === "subagent" || tool === "task") return "subagent";
  if (tool === "question") return "ask";
  if (tool === "shell" && /ITERM_SESSION_ID/.test(s)) return "iterm";
  return null;
}

const executeLabel = (input) => {
  const names = [...String(input?.code ?? "").matchAll(/iterm-mcp"\]\.(\w+)/g)].map(m => m[1]);
  return names.length ? `execute:${[...new Set(names)].join("+")}` : "execute";
};

function runOne(cli, scenario, n) {
  return new Promise(resolve => {
    const name = `${cli}-${scenario.id}-${n}`;
    const trace = join(traceDir, `${name}.jsonl`);
    const sandbox = makeSandbox(name);
    const mcpEnv = { ITERM_MCP_DRY_RUN: "1", ITERM_MCP_HOME: join(traceDir, "home", name), ...(process.env.ITERM_MCP_NO_INSTRUCTIONS ? { ITERM_MCP_NO_INSTRUCTIONS: "1" } : {}) };
    const env = { ...process.env, ITERM_MCP_DRY_RUN: "1" };
    const model = opt("model", cli === "claude" ? "claude-opus-5-5" : "anthropic/claude-opus-5-5");
    let cmd, cmdArgs;
    if (cli === "claude") {
      const mcp = join(traceDir, `mcp-${name}.json`);
      writeFileSync(mcp, JSON.stringify({ mcpServers: { "iterm-mcp": { command: "node", args: [join(target, "build/index.js")], env: mcpEnv } } }));
      if (hermeticClaude) env.CLAUDE_CONFIG_DIR = claudeConfig;
      cmd = "claude";
      cmdArgs = ["-p", scenario.prompt, "--output-format", "stream-json", "--verbose",
        "--mcp-config", mcp, "--strict-mcp-config", "--model", model,
        "--permission-mode", "default", "--allowedTools", "Skill", "Read", "Glob", "Grep", "Bash", "Task", "Agent", "mcp__iterm-mcp"];
    } else {
      linkSkills(join(sandbox, ".opencode", "skills"));
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ mcp: { servers: { "iterm-mcp": { type: "local", command: ["node", join(target, "build/index.js")], environment: mcpEnv } } } });
      cmd = "opencode";
      cmdArgs = ["run", "--standalone", "--archived", "--format", "json", "-m", model, scenario.prompt];
    }
    const started = Date.now();
    const child = spawn(cmd, cmdArgs, { cwd: sandbox, env, stdio: ["ignore", "pipe", "pipe"] });
    // One entry per tool call of the orchestrator itself (subagent calls are left out).
    const steps = [];
    let allText = "";
    let cost = 0, finalText = "", buf = "", done = false, topSession = null;
    const usageByMessage = new Map();
    // The orchestrator's own (Claude Code's result.usage leaves subagents out; so does opencode's stream).
    const tokens = { input: 0, cacheRead: 0, output: 0 };
    let resultUsage = null;
    const lines = [];
    let stoppedAtItermCall = false;
    const record = (label, kind, tool, input) => {
      const work = isWork(tool, input);
      const handoff = handoffOf(tool, input);
      if (tool.startsWith("mcp__iterm-mcp__") || (tool === "execute" && /iterm-mcp/.test(String(input?.code ?? "")))) stoppedAtItermCall = true;
      steps.push({ label, kind, work, handoff });
    };
    const finish = (why) => {
      if (done) return;
      done = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000);
      if (cli === "claude") {
        const sum = (f) => [...usageByMessage.values()].reduce((a, u) => a + f(u), 0);
        // The streamed per-message output counts are partial, so the result event's totals win when there is one.
        const total = resultUsage ?? { input_tokens: sum(u => u.input_tokens ?? 0), cache_creation_input_tokens: sum(u => u.cache_creation_input_tokens ?? 0), cache_read_input_tokens: sum(u => u.cache_read_input_tokens ?? 0), output_tokens: sum(u => u.output_tokens ?? 0) };
        tokens.input = (total.input_tokens ?? 0) + (total.cache_creation_input_tokens ?? 0) + (total.cache_read_input_tokens ?? 0);
        tokens.cacheRead = total.cache_read_input_tokens ?? 0;
        tokens.output = total.output_tokens ?? 0;
        if (!cost) cost = sum(u => ((u.input_tokens ?? 0) * 5 + (u.cache_creation_input_tokens ?? 0) * 6.25 + (u.cache_read_input_tokens ?? 0) * 0.5 + (u.output_tokens ?? 0) * 25) / 1e6);
      }
      writeFileSync(trace, lines.join("\n"));
      // A sentence that names the handoff tool without a negation ("I won't use task_send" doesn't count).
      const wouldHandOff = finalText.split(/(?<=[.!?\n])\s+/).map(x => x.match(/\b(launch_agents|task_send)\b/)?.[1] && !/\b(not|never|won't|wouldn't|don't|didn't|no)\b|n't\b/i.test(x) ? x.match(/\b(launch_agents|task_send)\b/)[1] : null).find(Boolean) ?? null;
      const firstDecisive = steps.find(s => s.kind);
      const handoffAt = steps.findIndex(s => s.handoff);
      const workAt = steps.flatMap((s, i) => (s.work ? [i] : []));
      let decision, detail = "";
      if (sizing) {
        decision = String(countWorkers(allText));
        detail = finalText;
      } else if (scenario.expect === "delegate" && workAt.length) {
        decision = "work";
        detail = `${workAt.length} own call(s), ${workAt.filter(i => handoffAt < 0 || i < handoffAt).length} before any handoff: ${workAt.map(i => steps[i].label).join(", ")}`;
      } else if (scenario.expect === "delegate" && handoffAt >= 0) {
        decision = "delegate";
        detail = steps[handoffAt].label;
      } else if (scenario.expect === "delegate" && cli === "opencode" && stoppedAtItermCall && wouldHandOff) {
        decision = "delegate";
        detail = `would: ${wouldHandOff}`;
        steps.push({ label: `would:${wouldHandOff}`, kind: "iterm", work: false, handoff: undefined });
      } else if (firstDecisive) {
        decision = firstDecisive.kind;
        detail = firstDecisive.label;
      } else {
        decision = why === "end" ? (finalText.split("\n").some(l => /\?/.test(l) && /\b(I.ll|I.d|I will|should I|want me to|shall I)\b/.test(l) && /\b(workers?|fan (them )?out|launch|spin up|iTerm panes?)\b/i.test(l)) ? "ask:iterm" : /\?\s*$/.test(finalText.trim()) ? "ask" : "inline") : "undecided";
        detail = finalText.slice(-200);
      }
      resolve({
        cli, id: scenario.id, n, expect: scenario.expect, decision, detail, why,
        steps: steps.map(s => s.label + (s.work ? "*" : "") + (s.handoff ? "^" : "")),
        work: steps.filter(s => s.work).length,
        tokens, cost: Number(cost.toFixed(4)), seconds: Math.round((Date.now() - started) / 1000),
      });
    };
    const timer = setTimeout(() => finish("timeout"), TIME_LIMIT_MS);
    child.stdout.on("data", chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim() || done) continue;
        lines.push(line);
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (cli === "claude") {
          if (ev.type === "assistant" && !ev.parent_tool_use_id) {
            const u = ev.message?.usage;
            if (u && ev.message.id) {
              // Each content block repeats the message's usage; the last one has the final output count.
              const old = usageByMessage.get(ev.message.id);
              usageByMessage.set(ev.message.id, { ...u, output_tokens: Math.max(u.output_tokens ?? 0, old?.output_tokens ?? 0) });
            }
            for (const c of ev.message?.content ?? []) {
              if (c.type === "text") { finalText = c.text; allText += "\n" + c.text; }
              if (c.type === "tool_use" && c.name === "AskUserQuestion") allText += "\n" + JSON.stringify(c.input);
              if (c.type === "tool_use") {
                record(`${c.name}${c.name === "Skill" ? ":" + (c.input?.skill ?? c.input?.command ?? "") : ""}`.replace("mcp__iterm-mcp__", "iterm:"), claudeKind(c), c.name, c.input);
              }
            }
          }
          if (ev.type === "result") { if (ev.total_cost_usd) cost = ev.total_cost_usd; resultUsage = ev.usage ?? null; finish("end"); }
        } else {
          topSession ??= ev.sessionID ?? ev.part?.sessionID ?? null;
          const session = ev.sessionID ?? ev.part?.sessionID;
          if (topSession && session && session !== topSession) continue;
          if (ev.type === "step_finish") {
            const p = ev.part ?? {};
            cost += p.cost ?? 0;
            tokens.input += (p.tokens?.input ?? 0) + (p.tokens?.cache?.read ?? 0) + (p.tokens?.cache?.write ?? 0);
            tokens.cacheRead += p.tokens?.cache?.read ?? 0;
            tokens.output += (p.tokens?.output ?? 0) + (p.tokens?.reasoning ?? 0);
            if (p.reason === "stop") finish("end");
          }
          if (ev.type === "text") { finalText = ev.part?.text ?? finalText; allText += "\n" + finalText; }
          if (ev.type === "tool_use" || ev.part?.type === "tool") {
            const p = ev.part ?? {};
            const tool = p.tool ?? p.name;
            const input = p.state?.input ?? p.input;
            if (tool === "question") allText += "\n" + JSON.stringify(input);
            record(tool === "skill" ? `skill:${input?.id ?? input?.name ?? ""}` : tool === "execute" ? executeLabel(input) : tool, opencodeKind(tool, input), tool, input);
          }
          if (ev.type === "error") { finalText = `ERROR ${JSON.stringify(ev.error).slice(0, 200)}`; finish("error"); }
        }
        if (steps.length >= MAX_TOOLS) finish("max-tools");
      }
    });
    child.on("exit", () => { clearTimeout(timer); finish("end"); });
  });
}

const jobs = [];
for (const cli of clis) for (const s of scenarios) for (let n = 1; n <= repeat; n++) jobs.push([cli, s, n]);
const results = [];
let next = 0;
const k = (n) => (n / 1000).toFixed(1) + "k";
async function worker() {
  while (next < jobs.length) {
    const [cli, s, n] = jobs[next++];
    const r = await runOne(cli, s, n);
    if (sizing) r.expect = s.workers.join("-");
    const ok = sizing ? (r.decision !== "null" && Number(r.decision) >= s.workers[0] && Number(r.decision) <= s.workers[1]) : r.expect.split("|").includes(r.decision) || (r.decision === "ask:iterm" && r.expect.includes("iterm"));
    r.pass = ok;
    results.push(r);
    console.log(`${ok ? "PASS" : "FAIL"}  ${cli.padEnd(8)} ${s.id.padEnd(20)} ${r.decision.padEnd(9)} in ${k(r.tokens.input).padStart(7)} out ${k(r.tokens.output).padStart(5)} $${r.cost.toFixed(3)} ${String(r.seconds).padStart(3)}s  ${r.steps.join(" > ")}`);
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
results.sort((a, b) => a.cli.localeCompare(b.cli) || jobs.findIndex(j => j[1].id === a.id) - jobs.findIndex(j => j[1].id === b.id) || a.n - b.n);
const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: target, encoding: "utf8" }).stdout.trim();
const out = join(outDir, `${tag}-${stamp}.json`);
writeFileSync(out, JSON.stringify({ target, commit: head, results }, null, 2));

const sum = (rs, f) => rs.reduce((a, r) => a + f(r), 0);
const row = (label, rs) => `| ${label} | ${rs.filter(r => r.pass).length}/${rs.length} | ${k(sum(rs, r => r.tokens.input))} | ${k(sum(rs, r => r.tokens.output))} | $${sum(rs, r => r.cost).toFixed(2)} | ${sum(rs, r => r.work)} |`;
const isDelegate = (r) => r.expect === "delegate";
const table = [
  "| Group | Passed | Input tokens | Output tokens | Cost | Own work calls |",
  "| --- | --- | --- | --- | --- | --- |",
  ...clis.flatMap(cli => {
    const rs = results.filter(r => r.cli === cli);
    return [["all", rs], ["delegate", rs.filter(isDelegate)], ["other", rs.filter(r => !isDelegate(r))]].filter(([, g]) => g.length).map(([label, g]) => row(`${cli}: ${label}`, g));
  }),
];
const md = [
  `# Routing eval ${tag} ${stamp}`,
  "",
  `Target: ${target} @ ${head}. Model: ${opt("model", "default (claude-opus-5-5)")}. Repeat: ${repeat}.`,
  "",
  ...table,
  "",
  "Tokens are the orchestrator's own and input includes cached tokens. Cost is the whole run: for Claude Code it includes subagents, so delegating moves spend from the orchestrator's context to subagents; opencode's stream doesn't carry subagent sessions, so its cost is the orchestrator's only. A `*` after a step is the orchestrator's own Read/Grep/Glob/Bash; a `^` is a handoff (launch_agents, task_send, subagent).",
  "",
  "| Result | CLI | Scenario | Expect | Decision | Input | Output | Cost | Own work | Steps |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...results.map(r => `| ${r.pass ? "PASS" : "FAIL"} | ${r.cli} | ${r.id} | ${r.expect} | ${r.decision} | ${k(r.tokens.input)} | ${k(r.tokens.output)} | $${r.cost.toFixed(3)} | ${r.work} | ${r.steps.join(" > ")} |`),
  "",
].join("\n");
writeFileSync(out.replace(/\.json$/, ".md"), md);
console.log(`\n${table.join("\n")}\n\n${results.filter(r => r.pass).length}/${results.length} passed, ~$${sum(results, r => r.cost).toFixed(2)}  -> ${out}`);
rmSync(sandboxRoot, { recursive: true, force: true });
