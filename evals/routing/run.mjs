#!/usr/bin/env node
// Routing eval: does the orchestrator reach for iTerm sessions or subagents?
//
// Runs each scenario headless in Claude Code and/or opencode, with iterm-mcp in
// dry-run mode (no panes open), watches the event stream, and stops at the first
// decisive step: an iterm skill or tool, a subagent, a question to the user, or
// a final answer. Writes evals/routing/results/<stamp>.json and prints a table.
//
// Usage: node evals/routing/run.mjs [--cli claude,opencode] [--only id,id]
//          [--repeat 1] [--model <model>] [--tag <label>] [--concurrency 4]
//          [--sizing]   (worker-count plans from sizing.json instead)
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");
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
const MAX_TOOLS = sizing ? 30 : 10;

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
const TIME_LIMIT_MS = 240_000;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = join(here, "results");
mkdirSync(outDir, { recursive: true });
const traceDir = join(outDir, `${tag}-${stamp}-traces`);
mkdirSync(traceDir, { recursive: true });

function classifyClaude(tool) {
  const name = tool.name;
  const input = tool.input ?? {};
  if (name === "Skill" && /iterm/i.test(JSON.stringify(input))) return "iterm";
  if (name.startsWith("mcp__iterm-mcp__")) return "iterm";
  if (name === "Task" || name === "Agent") return "subagent";
  if (name === "AskUserQuestion") return "ask";
  if (name === "Bash" && /ITERM_SESSION_ID/.test(input.command ?? "")) return "iterm";
  return null;
}

function classifyOpencode(tool, input) {
  const s = JSON.stringify(input ?? {});
  if (tool === "skill" && /iterm/i.test(s)) return "iterm";
  if (tool === "execute" && /iterm-mcp"\]\.(?!list_|get_)/.test(s.replace(/\\"/g, '"'))) return "iterm";
  if (tool === "subagent" || tool === "task") return "subagent";
  if (tool === "question") return "ask";
  if (tool === "shell" && /ITERM_SESSION_ID/.test(s)) return "iterm";
  return null;
}

function runOne(cli, scenario, n) {
  return new Promise(resolve => {
    const trace = join(traceDir, `${cli}-${scenario.id}-${n}.jsonl`);
    const env = { ...process.env, ITERM_MCP_DRY_RUN: "1" };
    let cmd, cmdArgs;
    if (cli === "claude") {
      const mcp = join(traceDir, "mcp.json");
      writeFileSync(mcp, JSON.stringify({ mcpServers: { "iterm-mcp": { command: "node", args: [join(root, "build/index.js")], env: { ITERM_MCP_DRY_RUN: "1", ...(process.env.ITERM_MCP_NO_INSTRUCTIONS ? { ITERM_MCP_NO_INSTRUCTIONS: "1" } : {}) } } } }));
      cmd = "claude";
      cmdArgs = ["-p", scenario.prompt, "--output-format", "stream-json", "--verbose",
        "--mcp-config", mcp, "--strict-mcp-config", "--model", opt("model", "claude-opus-5-5"),
        "--permission-mode", "default", "--allowedTools", "Skill", "Read", "Glob", "Grep", "mcp__iterm-mcp"];
    } else {
      cmd = "opencode";
      cmdArgs = ["run", "--standalone", "--archived", "--format", "json", "-m", opt("model", "anthropic/claude-opus-5-5"), scenario.prompt];
    }
    const started = Date.now();
    const child = spawn(cmd, cmdArgs, { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    const steps = [];
    let allText = "";
    let decision = null, detail = "", cost = 0, finalText = "", buf = "", done = false, tools = 0;
    const lines = [];
    const finish = (why) => {
      if (done) return;
      done = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000);
      if (!decision) {
        decision = why === "end" ? (finalText.split("\n").some(l => /\?/.test(l) && /\b(I.ll|I.d|I will|should I|want me to|shall I)\b/.test(l) && /\b(workers?|fan (them )?out|launch|spin up|iTerm panes?)\b/i.test(l)) ? "ask:iterm" : /\?\s*$/.test(finalText.trim()) ? "ask" : "inline") : "undecided";
        detail = finalText.slice(-200);
      }
      writeFileSync(trace, lines.join("\n"));
      if (sizing) { const w = countWorkers(allText); decision = String(w); detail = finalText; }
      resolve({ cli, id: scenario.id, n, expect: scenario.expect, decision, detail, steps, cost: Number(cost.toFixed(4)), seconds: Math.round((Date.now() - started) / 1000) });
    };
    const decide = (d, det) => { if (sizing) return; decision = d; detail = det; finish("decided"); };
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
          if (ev.type === "assistant") {
            const u = ev.message?.usage;
            if (u) cost += ((u.input_tokens ?? 0) * 5 + (u.cache_creation_input_tokens ?? 0) * 6.25 + (u.cache_read_input_tokens ?? 0) * 0.5 + (u.output_tokens ?? 0) * 25) / 1e6;
            for (const c of ev.message?.content ?? []) {
              if (c.type === "text") { finalText = c.text; allText += "\n" + c.text; }
              if (c.type === "tool_use" && c.name === "AskUserQuestion") allText += "\n" + JSON.stringify(c.input);
              if (c.type === "tool_use") {
                tools++;
                steps.push(`${c.name}${c.name === "Skill" ? ":" + (c.input?.skill ?? c.input?.command ?? "") : ""}`);
                const d = classifyClaude(c);
                if (d) return decide(d, `${c.name} ${JSON.stringify(c.input).slice(0, 160)}`);
              }
            }
          }
          if (ev.type === "result") { if (ev.total_cost_usd) cost = ev.total_cost_usd; finish("end"); }
        } else {
          if (ev.type === "step_finish" && ev.part?.cost) cost += ev.part.cost;
          if (ev.type === "text") { finalText = ev.part?.text ?? finalText; allText += "\n" + finalText; }
          if (ev.type === "tool_use" || ev.part?.type === "tool") {
            const p = ev.part ?? {};
            const tool = p.tool ?? p.name;
            const input = p.state?.input ?? p.input;
            if (tool === "question") allText += "\n" + JSON.stringify(input);
            tools++;
            steps.push(tool === "skill" ? `skill:${input?.id ?? input?.name ?? ""}` : tool);
            const d = classifyOpencode(tool, input);
            if (d) return decide(d, `${tool} ${JSON.stringify(input).slice(0, 160)}`);
          }
          if (ev.type === "step_finish" && ev.part?.reason === "stop") finish("end");
          if (ev.type === "error") { finalText = `ERROR ${JSON.stringify(ev.error).slice(0, 200)}`; finish("error"); }
        }
        if (tools >= MAX_TOOLS) finish("max-tools");
      }
    });
    child.on("exit", () => { clearTimeout(timer); finish("end"); });
  });
}

const jobs = [];
for (const cli of clis) for (const s of scenarios) for (let n = 1; n <= repeat; n++) jobs.push([cli, s, n]);
const results = [];
let next = 0;
async function worker() {
  while (next < jobs.length) {
    const [cli, s, n] = jobs[next++];
    const r = await runOne(cli, s, n);
    if (sizing) r.expect = s.workers.join("-");
    const ok = sizing ? (r.decision !== "null" && Number(r.decision) >= s.workers[0] && Number(r.decision) <= s.workers[1]) : r.expect.split("|").includes(r.decision) || (r.decision === "ask:iterm" && r.expect.includes("iterm"));
    r.pass = ok;
    results.push(r);
    console.log(`${ok ? "PASS" : "FAIL"}  ${cli.padEnd(8)} ${s.id.padEnd(20)} ${r.decision.padEnd(9)} $${r.cost.toFixed(3)} ${r.seconds}s  ${r.steps.join(" > ")}`);
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
const out = join(outDir, `${tag}-${stamp}.json`);
writeFileSync(out, JSON.stringify(results, null, 2));
const passed = results.filter(r => r.pass).length;
const cost = results.reduce((a, r) => a + r.cost, 0);
console.log(`\n${passed}/${results.length} passed, ~$${cost.toFixed(2)}  -> ${out}`);
