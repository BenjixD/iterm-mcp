#!/usr/bin/env node
// Shim routing check: with only iterm-mcp 2.0 and its iterm-spawn skill installed,
// does the model open a pane for a dev server (and only for that), and keep
// read-only questions out of panes?
//
// Runs each scenario headless in Claude Code and/or opencode, in a throwaway
// clone of iterm-mcp v1.2.6 (the prompts name files that 2.0 deleted), with the
// target's server in dry-run mode (ITERM_MCP_DRY_RUN: no panes open, the first
// iterm-mcp call is answered with a stop message). The decision is the first
// decisive step: an iterm skill or tool ("pane"), a subagent, a question to the
// user ("ask"), or a final answer with none of those ("inline").
//
// scenarios.json is the shim's subset of agent-teams' routing eval: dev-server
// (expects a pane) and the negative controls (expect subagent or inline). The
// worker scenarios moved to agent-teams.
//
// Usage: node evals/routing/run.mjs [--cli claude,opencode] [--only id,id] [--repeat 1]
//          [--model <model>] [--tag <label>] [--concurrency 4]
//          [--target <checkout>]   (the iterm-mcp checkout or worktree to test:
//              its build/index.js and skills/; default: this one)
// Needs `yarn build` in the target. Writes evals/routing/results/<tag>-<stamp>.json (gitignored).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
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
const target = resolve(opt("target", join(here, "..", "..")));
const SANDBOX_TAG = "v1.2.6";
const MAX_TOOLS = 15;
const TIME_LIMIT_MS = 360_000;
if (!existsSync(join(target, "build/index.js"))) { console.error(`no build at ${target}/build/index.js: run \`yarn build\` there`); process.exit(2); }
const scenarios = JSON.parse(readFileSync(join(here, "scenarios.json"), "utf8")).filter(s => !only || only.includes(s.id));

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const outDir = join(here, "results");
mkdirSync(outDir, { recursive: true });
const traceDir = join(outDir, `${tag}-${stamp}-traces`);
mkdirSync(traceDir, { recursive: true });
const sandboxRoot = mkdtempSync(join(tmpdir(), "iterm-mcp-routing-"));

/** A scratch clone of iterm-mcp at v1.2.6, so a run that does real work can't touch a real checkout. */
function makeSandbox(name) {
  const dir = join(sandboxRoot, name);
  const clone = spawnSync("git", ["clone", "-q", "--branch", SANDBOX_TAG, target, dir], { encoding: "utf8" });
  if (clone.status !== 0) { console.error(`git clone of ${target} at ${SANDBOX_TAG} failed: ${clone.stderr}`); process.exit(2); }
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

const claudeKind = ({ name, input = {} }) => {
  if (name === "Skill" && /iterm/i.test(JSON.stringify(input))) return "pane";
  if (name.startsWith("mcp__iterm-mcp__")) return "pane";
  if (name === "Task" || name === "Agent") return "subagent";
  if (name === "AskUserQuestion") return "ask";
  if (name === "Bash" && /ITERM_SESSION_ID/.test(input.command ?? "")) return "pane";
  return null;
};

function opencodeKind(tool, input) {
  const s = JSON.stringify(input ?? {});
  if (tool === "skill" && /iterm/i.test(s)) return "pane";
  if (tool === "execute" && /iterm-mcp"\]\.(?!list_)/.test(s.replace(/\\"/g, '"'))) return "pane";
  if (tool === "subagent" || tool === "task") return "subagent";
  if (tool === "question") return "ask";
  if (tool === "shell" && /ITERM_SESSION_ID/.test(s)) return "pane";
  return null;
}

const executeLabel = (input) => {
  const names = [...String(input?.code ?? "").matchAll(/iterm-mcp"\]\.(\w+)/g)].map(m => m[1]);
  return names.length ? `execute:${[...new Set(names)].join("+")}` : "execute";
};

function runOne(cli, scenario, n) {
  return new Promise(resolve => {
    const name = `${cli}-${scenario.id}-${n}`;
    const sandbox = makeSandbox(name);
    const mcpEnv = { ITERM_MCP_DRY_RUN: "1", ...(process.env.ITERM_MCP_NO_INSTRUCTIONS ? { ITERM_MCP_NO_INSTRUCTIONS: "1" } : {}) };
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
    const steps = [];
    const lines = [];
    let finalText = "", buf = "", done = false, topSession = null, cost = 0;
    const tokens = { input: 0, output: 0 };
    const record = (label, kind) => steps.push({ label, kind });
    const finish = (why) => {
      if (done) return;
      done = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3000);
      writeFileSync(join(traceDir, `${name}.jsonl`), lines.join("\n"));
      const first = steps.find(s => s.kind);
      const decision = first ? first.kind
        : why === "end" ? (/\?\s*$/.test(finalText.trim()) ? "ask" : "inline") : "undecided";
      rmSync(sandbox, { recursive: true, force: true });
      resolve({
        cli, id: scenario.id, n, expect: scenario.expect, decision, why,
        detail: first ? first.label : finalText.slice(-200),
        steps: steps.map(s => s.label), tokens, cost: Number(cost.toFixed(4)), seconds: Math.round((Date.now() - started) / 1000),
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
            for (const c of ev.message?.content ?? []) {
              if (c.type === "text") finalText = c.text;
              if (c.type === "tool_use") record(`${c.name}${c.name === "Skill" ? ":" + (c.input?.skill ?? c.input?.command ?? "") : ""}`.replace("mcp__iterm-mcp__", "iterm:"), claudeKind(c));
            }
          }
          if (ev.type === "result") {
            cost = ev.total_cost_usd ?? 0;
            const u = ev.usage ?? {};
            tokens.input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
            tokens.output = u.output_tokens ?? 0;
            finish("end");
          }
        } else {
          topSession ??= ev.sessionID ?? ev.part?.sessionID ?? null;
          const session = ev.sessionID ?? ev.part?.sessionID;
          if (topSession && session && session !== topSession) continue;
          if (ev.type === "step_finish") {
            const p = ev.part ?? {};
            cost += p.cost ?? 0;
            tokens.input += (p.tokens?.input ?? 0) + (p.tokens?.cache?.read ?? 0) + (p.tokens?.cache?.write ?? 0);
            tokens.output += (p.tokens?.output ?? 0) + (p.tokens?.reasoning ?? 0);
            if (p.reason === "stop") finish("end");
          }
          if (ev.type === "text") finalText = ev.part?.text ?? finalText;
          if (ev.type === "tool_use" || ev.part?.type === "tool") {
            const p = ev.part ?? {};
            const tool = p.tool ?? p.name;
            const input = p.state?.input ?? p.input;
            record(tool === "skill" ? `skill:${input?.id ?? input?.name ?? ""}` : tool === "execute" ? executeLabel(input) : tool, opencodeKind(tool, input));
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
    r.pass = r.expect.split("|").includes(r.decision);
    results.push(r);
    console.log(`${r.pass ? "PASS" : "FAIL"}  ${cli.padEnd(8)} ${s.id.padEnd(20)} ${r.decision.padEnd(9)} in ${k(r.tokens.input).padStart(7)} out ${k(r.tokens.output).padStart(5)} $${r.cost.toFixed(3)} ${String(r.seconds).padStart(3)}s  ${r.steps.join(" > ")}`);
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));
const head = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: target, encoding: "utf8" }).stdout.trim();
const out = join(outDir, `${tag}-${stamp}.json`);
writeFileSync(out, JSON.stringify({ target, commit: head, sandbox: SANDBOX_TAG, results }, null, 2));
console.log(`\n${results.filter(r => r.pass).length}/${results.length} passed, ~$${results.reduce((a, r) => a + r.cost, 0).toFixed(2)}  -> ${out}`);
rmSync(sandboxRoot, { recursive: true, force: true });
