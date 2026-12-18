#!/usr/bin/env node
// Independent local coding agent. MCP stdout is protocol-only; logs go to stderr.
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, lstat, realpath, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const ROOT = await realpath(process.env.K10_FILESYSTEM_ROOT || "");
const STATE = path.join(ROOT, ".k10-agent");
const JOBS_DIR = path.join(STATE, "jobs");
const RUNS_DIR = path.join(STATE, "runs");
const MODEL = process.env.K10_LOCAL_MODEL || "qwen2.5-coder:3b";
const OLLAMA = new URL(process.env.K10_OLLAMA_URL || "http://127.0.0.1:11434");
if (!["127.0.0.1", "::1", "localhost"].includes(OLLAMA.hostname)) throw new Error("Inference endpoint must be loopback");
await mkdir(JOBS_DIR, { recursive: true });
await mkdir(RUNS_DIR, { recursive: true });

const jobs = new Map();
let activeJob = null;
const MAX_STEPS = 28;
const OUTPUT_LIMIT = 14000;
const text = (v, n = 4000) => String(v ?? "").slice(0, n);
const rel = p => path.relative(ROOT, p).split(path.sep).join("/") || ".";
const log = (event, data = {}) => process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + "\n");

function inside(p) {
  const r = path.relative(ROOT, p);
  return r === "" || (r !== ".." && !r.startsWith(".." + path.sep) && !path.isAbsolute(r));
}
async function projectPath(value, allowMissing = false) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Project-relative path required");
  if (path.isAbsolute(value) || /^[a-z]:/i.test(value) || value.startsWith("\\\\")) throw new Error("Absolute paths are blocked");
  const target = path.resolve(ROOT, value);
  if (!inside(target)) throw new Error("Path escapes project root");
  let cursor = ROOT;
  for (const part of path.relative(ROOT, target).split(path.sep).filter(Boolean)) {
    if (part === ".." || [".git", ".k10-agent"].includes(part.toLowerCase())) throw new Error("Traversal and internal agent/git data are blocked");
    cursor = path.join(cursor, part);
    try {
      const s = await lstat(cursor);
      if (s.isSymbolicLink()) throw new Error("Symlinks and junctions are blocked");
    } catch (e) {
      if (e.code === "ENOENT" && allowMissing) break;
      throw e;
    }
  }
  return target;
}
async function regularFile(p, limit = 2 * 1024 * 1024) {
  const s = await lstat(p);
  if (!s.isFile() || s.isSymbolicLink()) throw new Error("Expected a regular file");
  if (s.size > limit) throw new Error("File exceeds the " + limit + " byte limit");
  return s;
}
async function listFiles({ path: p = ".", depth = 3 } = {}) {
  const base = await projectPath(p);
  const s = await lstat(base);
  if (!s.isDirectory() || s.isSymbolicLink()) throw new Error("Expected a project directory");
  const out = [];
  const skip = new Set([".git", ".cache", "node_modules", ".k10-agent", "models"]);
  async function walk(dir, level) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) { out.push("[LINK BLOCKED] " + rel(full)); continue; }
      out.push((st.isDirectory() ? "[DIR] " : "[FILE] ") + rel(full) + (st.isFile() ? " (" + st.size + " bytes)" : ""));
      if (st.isDirectory() && level < Math.max(1, Math.min(Number(depth) || 3, 5)) && out.length < 150) await walk(full, level + 1);
      if (out.length >= 150) return;
    }
  }
  await walk(base, 0);
  return out.join("\n") || "(empty directory)";
}
async function readFileTool({ path: p, max_chars = 30000 } = {}) {
  const file = await projectPath(p);
  await regularFile(file);
  const buf = await readFile(file);
  if (buf.includes(0)) throw new Error("Binary files are blocked");
  const value = buf.toString("utf8");
  const cap = Math.max(1000, Math.min(Number(max_chars) || 30000, 50000));
  return value.length > cap ? value.slice(0, cap) + "\n[truncated at " + cap + " chars; total " + value.length + "]" : value;
}
async function writeFileTool({ path: p, content } = {}) {
  if (typeof content !== "string") throw new Error("content must be text");
  if (Buffer.byteLength(content) > 300 * 1024) throw new Error("Write limit is 300 KiB");
  const file = await projectPath(p, true);
  await mkdir(path.dirname(file), { recursive: true });
  await projectPath(p, true);
  const tmp = file + ".k10-tmp-" + randomUUID();
  await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
  await rename(tmp, file);
  return "Wrote " + Buffer.byteLength(content) + " bytes to " + rel(file);
}
async function appendFileTool({ path: p, content } = {}) {
  if (typeof content !== "string") throw new Error("content must be text");
  const file = await projectPath(p, true);
  let before = "";
  try {
    await regularFile(file);
    const buf = await readFile(file);
    if (buf.includes(0)) throw new Error("Binary files are blocked");
    before = buf.toString("utf8");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const combined = before + content;
  if (Buffer.byteLength(combined) > 300 * 1024) throw new Error("Combined file limit is 300 KiB");
  return writeFileTool({ path: p, content: combined });
}
async function replaceText({ path: p, old_text, new_text, expected_count = 1 } = {}) {
  if (typeof old_text !== "string" || !old_text) throw new Error("old_text must be non-empty");
  if (typeof new_text !== "string") throw new Error("new_text must be text");
  const file = await projectPath(p);
  await regularFile(file);
  const before = await readFile(file, "utf8");
  const count = before.split(old_text).length - 1;
  const expected = Math.max(1, Math.min(Number(expected_count) || 1, 20));
  if (count !== expected) throw new Error("Expected " + expected + " matches; found " + count + ". No edit made.");
  await writeFileTool({ path: p, content: before.split(old_text).join(new_text) });
  return "Replaced " + count + " occurrence(s) in " + p;
}
async function searchFiles({ query, path: p = ".", max_matches = 30 } = {}) {
  if (typeof query !== "string" || query.trim().length < 2) throw new Error("Search query must be at least 2 characters");
  const base = await projectPath(p);
  const needle = query.toLowerCase();
  const out = [];
  const allowed = /\.(md|txt|json|jsonl|ya?ml|toml|ini|py|mjs|cjs|js|ts|tsx|jsx|c|cc|cpp|h|hpp|cmake|sh|sql|html|css|xml)$/i;
  const skip = new Set([".git", ".cache", "node_modules", ".k10-agent", "models", "build"]);
  let scanned = 0;
  async function walk(dir) {
    if (out.length >= max_matches || scanned >= 1000) return;
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (skip.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) await walk(full);
      else if (st.isFile() && st.size <= 1024 * 1024 && allowed.test(e.name)) {
        scanned++;
        const data = await readFile(full, "utf8").catch(() => "");
        const lines = data.split(/\r?\n/);
        for (let i = 0; i < lines.length && out.length < max_matches; i++) {
          if (lines[i].toLowerCase().includes(needle)) out.push(rel(full) + ":" + (i + 1) + ": " + lines[i].slice(0, 280));
        }
      }
      if (out.length >= max_matches || scanned >= 1000) return;
    }
  }
  const st = await lstat(base);
  if (st.isDirectory()) await walk(base);
  else if (st.isFile()) {
    const data = await readFile(base, "utf8");
    data.split(/\r?\n/).forEach((line, i) => { if (line.toLowerCase().includes(needle) && out.length < max_matches) out.push(rel(base) + ":" + (i + 1) + ": " + line.slice(0, 280)); });
  } else throw new Error("Search target is not a file or directory");
  return "Scanned " + scanned + " file(s); matches:\n" + (out.join("\n") || "(none)");
}
async function validateCommand(program, args) {
  if (!Array.isArray(args) || args.some(a => typeof a !== "string" || a.length > 1000)) throw new Error("args must be an array of strings");
  const joined = args.join(" ").toLowerCase();
  if (/[;&|<>]/.test(joined) || /\b(powershell|pwsh|cmd\.exe|curl|wget|ssh|scp|ftp|nc|ncat|socat|telnet|certutil|bitsadmin|invoke-webrequest|invoke-restmethod)\b/i.test(joined)) {
    throw new Error("Shell composition and network/remote commands are blocked");
  }
  const first = (args[0] || "").toLowerCase();
  if (["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "-c", "--command", "--encodedcommand"].includes(first)) throw new Error("Inline code and shell execution flags are blocked");
  if (program === "node") {
    if (!(first === "--test" || first === "--check" || /\.(js|mjs|cjs)$/i.test(first))) throw new Error("Node is restricted to project scripts, --test, or --check");
    if (/\.(js|mjs|cjs)$/i.test(first)) await projectPath(args[0]);
    for (const a of args.slice(1).filter(x => /\.(js|mjs|cjs)$/i.test(x))) await projectPath(a);
  } else if (program === "python") {
    if (!((args[0] === "-m" && ["pytest", "unittest"].includes(args[1])) || /\.py$/i.test(first))) throw new Error("Python is restricted to project scripts, pytest, or unittest");
    if (/\.py$/i.test(first)) await projectPath(args[0]);
    if (args[0] === "-m") for (const a of args.slice(2).filter(x => !x.startsWith("-"))) await projectPath(a);
  } else if (program === "git") {
    if (!new Set(["status", "diff", "log", "branch", "show"]).has(first)) throw new Error("Git is read-only; staging, commits, restore, and network commands are blocked");
  } else if (program === "cmake") {
    if (first !== "--build" || !args[1]) throw new Error("CMake is restricted to building an existing project directory");
    await projectPath(args[1]);
  } else if (program === "ctest") {
    const index = args.indexOf("--test-dir");
    if (index < 0 || !args[index + 1]) throw new Error("CTest requires --test-dir inside the project");
    await projectPath(args[index + 1]);
  } else throw new Error("Allowed programs: node, python, git, cmake, ctest");
}
function cleanEnv() {
  const allowed = new Set(["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ComSpec"]);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (allowed.has(k) && !/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL|AUTH)/i.test(k)) env[k] = v;
  return env;
}
async function runCommand({ program, args = [], timeout_ms = 120000 }, signal) {
  await validateCommand(program, args);
  const exe = { node: process.execPath, python: "python", git: "git", cmake: "cmake", ctest: "ctest" }[program];
  const argv = args;
  const timeout = Math.max(1000, Math.min(Number(timeout_ms) || 120000, 300000));
  return await new Promise((resolve, reject) => {
    const child = spawn(exe, argv, { cwd: ROOT, env: cleanEnv(), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", done = false;
    const append = (s, c) => (s + c.toString("utf8")).slice(-OUTPUT_LIMIT);
    const finish = (fn, val) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); fn(val); };
    const abort = () => { child.kill(); finish(reject, new Error("Command cancelled")); };
    const timer = setTimeout(() => { child.kill(); finish(resolve, { exit_code: null, timed_out: true, stdout, stderr }); }, timeout);
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", c => { stdout = append(stdout, c); });
    child.stderr.on("data", c => { stderr = append(stderr, c); });
    child.on("error", e => finish(reject, e));
    child.on("close", code => finish(resolve, { exit_code: code, timed_out: false, stdout, stderr }));
  });
}
const AGENT_TOOLS = [
  { type: "function", function: { name: "project_list", description: "List project files. Omits model weights, cache, dependencies, git internals, and agent reports.", parameters: { type: "object", properties: { path: { type: "string" }, depth: { type: "integer", minimum: 1, maximum: 5 } }, additionalProperties: false } } },
  { type: "function", function: { name: "project_read", description: "Read a UTF-8 text file inside the project. Files over 2 MiB and binary files are refused.", parameters: { type: "object", properties: { path: { type: "string" }, max_chars: { type: "integer", minimum: 1000, maximum: 50000 } }, required: ["path"], additionalProperties: false } } },
  { type: "function", function: { name: "project_write", description: "Create or replace a UTF-8 project file. Maximum 300 KiB.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false } } },
  { type: "function", function: { name: "project_append", description: "Append a text chunk to a project file, or create it if missing. Use this for subsequent chunks of a larger generated file.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false } } },
  { type: "function", function: { name: "project_replace", description: "Replace exact text after verifying the expected match count.", parameters: { type: "object", properties: { path: { type: "string" }, old_text: { type: "string" }, new_text: { type: "string" }, expected_count: { type: "integer", minimum: 1, maximum: 20 } }, required: ["path", "old_text", "new_text"], additionalProperties: false } } },
  { type: "function", function: { name: "project_search", description: "Search text files within the project. Skips binary, build, cache, dependency, and model folders.", parameters: { type: "object", properties: { query: { type: "string" }, path: { type: "string" }, max_matches: { type: "integer", minimum: 1, maximum: 60 } }, required: ["query"], additionalProperties: false } } },
  { type: "function", function: { name: "project_run", description: "Run local project tests/builds without a shell. Allowed programs: node project scripts/tests, python project scripts/pytest/unittest, read-only local git inspection, cmake --build, ctest. Network commands, shell composition, package installation, and Git writes are blocked.", parameters: { type: "object", properties: { program: { type: "string", enum: ["node", "python", "git", "cmake", "ctest"] }, args: { type: "array", items: { type: "string" } }, timeout_ms: { type: "integer", minimum: 1000, maximum: 300000 } }, required: ["program"], additionalProperties: false } } },
];
async function runTool(name, args, signal) {
  if (name === "project_list") return listFiles(args);
  if (name === "project_read") return readFileTool(args);
  if (name === "project_write") return writeFileTool(args);
  if (name === "project_append") return appendFileTool(args);
  if (name === "project_replace") return replaceText(args);
  if (name === "project_search") return searchFiles(args);
  if (name === "project_run") return runCommand(args, signal);
  throw new Error("Unknown local tool: " + name);
}
async function save(job) {
  job.updated_at = new Date().toISOString();
  const file = path.join(JOBS_DIR, job.id + ".json");
  const tmp = file + ".tmp";
  const { controller, ...stored } = job;
  await writeFile(tmp, JSON.stringify(stored, null, 2), "utf8");
  await rename(tmp, file);
}
function publicJob(job) {
  return { job_id: job.id, status: job.status, phase: job.phase, steps: job.steps, created_at: job.created_at, updated_at: job.updated_at, artifact: job.artifact || null, note: "Source files and model output remain local; inspect the report on the host." };
}
async function modelChat(messages, signal) {
  const response = await fetch(new URL("/api/chat", OLLAMA), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages, tools: AGENT_TOOLS, stream: false, options: { temperature: 0.0, num_ctx: 4096, num_predict: 256 } }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(300000)]),
  });
  if (!response.ok) throw new Error("Local Ollama HTTP " + response.status + ": " + (await response.text()).slice(0, 400));
  const data = await response.json();
  if (!data.message) throw new Error("Local model returned no message");
  return data.message;
}
function extractToolCalls(message) {
  if (Array.isArray(message.tool_calls) && message.tool_calls.length) return message.tool_calls;
  const content = String(message.content || "");
  const fenced = content.match(/\x60\x60\x60(?:json)?\s*([\s\S]*?)\x60\x60\x60/i);
  const raw = fenced ? fenced[1] : (content.match(/\{[\s\S]*\}/) || [])[0];
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(x => x.function ? x : ({ type: "function", function: { name: x.name || x.tool, arguments: x.arguments || x.args || {} } }));
    if (Array.isArray(parsed.tool_calls)) return parsed.tool_calls;
    const name = parsed.name || parsed.tool || parsed.function;
    const args = parsed.arguments || parsed.args || parsed.parameters || {};
    return name ? [{ type: "function", function: { name, arguments: args } }] : [];
  } catch {
    return [];
  }
}

async function executeJob(job) {
  const controller = new AbortController();
  job.controller = controller;
  activeJob = job.id;
  job.status = "running";
  job.phase = "Inspecting project";
  await save(job);
  const messages = [
    { role: "system", content:
      "You are K10 Local Agent, a software implementation agent running entirely on Jacob's Windows host. Project root: " + ROOT + ". " +
      "Inference is local through Ollama loopback. Never send project content to remote services, browse, or use network tools. " +
      "Inspect, implement, and test only within the project root using the provided tools. Do not access .git internals or .k10-agent. " +
      "When a tool is needed, call it. If structured tool_calls are unavailable, emit one JSON object with keys name and arguments naming one provided tool; do not describe the call in prose. " +
      "For long source files, write the first chunk with project_write and continue with project_append chunks. " +
      "Never invent tool results. Do not use shell composition, remote commands, package installation, or network commands. " +
      "Do not execute attacks against third-party systems, deploy payloads, steal credentials, establish persistence, or run exploits against real targets. Keep security work local, defensive, and lab-scoped. " +
      "Avoid loading large datasets or model weights into context. Prefer source, documentation, and tests. " +
      "Make the requested changes, run appropriate local verification, and clearly distinguish verified results from assumptions. Finish with a concise report."
    },
    { role: "user", content: job.task },
  ];
  try {
    for (let step = 1; step <= MAX_STEPS; step++) {
      if (controller.signal.aborted) throw new Error("Cancelled");
      job.phase = "Local model cycle " + step;
      job.steps = step;
      await save(job);
      log("model_request", { job_id: job.id, step, model: MODEL });
      const message = await modelChat(messages, controller.signal);
      const calls = extractToolCalls(message);
      log("model_response", { job_id: job.id, step, structured_calls: Array.isArray(message.tool_calls) ? message.tool_calls.length : 0, parsed_calls: calls.length, content_chars: String(message.content || "").length });
      if (!calls.length) {
        messages.push(message);
        const summary = text(message.content || "No final summary returned.", 20000);

        const dir = path.join(RUNS_DIR, job.id);
        await mkdir(dir, { recursive: true });
        const reportPath = path.join(dir, "report.md");
        await writeFile(reportPath, [
          "# Local Agent Run " + job.id, "",
          "- Created: " + job.created_at,
          "- Finished: " + new Date().toISOString(),
          "- Model: " + MODEL,
          "- Project root: " + ROOT,
          "- Tool cycles: " + step, "",
          "## Task", "", job.task, "",
          "## Result", "", summary, "",
        ].join("\n"), "utf8");
        job.status = "completed";
        job.phase = "Completed";
        job.artifact = rel(reportPath);
        await save(job);
        log("job_completed", { job_id: job.id, steps: step });
        return;
      } else {
        messages.push(Array.isArray(message.tool_calls) && message.tool_calls.length ? message : { role: "assistant", content: "", tool_calls: calls });
      }
      for (const call of calls) {
        if (controller.signal.aborted) throw new Error("Cancelled");
        const name = call.function?.name;
        let args = call.function?.arguments || {};
        if (typeof args === "string") { try { args = JSON.parse(args); } catch { args = {}; } }
        job.phase = "Running " + String(name || "unknown tool");
        await save(job);
        let result;
        try { result = await runTool(name, args, controller.signal); }
        catch (e) { result = { error: text(e.message, 2000) }; }
        messages.push({ role: "tool", tool_name: name, content: text(typeof result === "string" ? result : JSON.stringify(result), OUTPUT_LIMIT) });
      }
    }
    throw new Error("Stopped after " + MAX_STEPS + " tool cycles; submit a continuation task");
  } catch (e) {
    job.status = controller.signal.aborted ? "cancelled" : "failed";
    job.phase = job.status === "cancelled" ? "Cancelled" : "Failed";
    job.error = text(e.message, 2000);
    const dir = path.join(RUNS_DIR, job.id);
    await mkdir(dir, { recursive: true });
    const reportPath = path.join(dir, "report.md");
    await writeFile(reportPath, "# Local Agent Run " + job.id + "\n\nStatus: " + job.status + "\n\nTask: " + job.task + "\n\nError: " + job.error + "\n", "utf8");
    job.artifact = rel(reportPath);
    await save(job);
    log("job_failed", { job_id: job.id, status: job.status });
  } finally {
    job.controller = null;
    if (activeJob === job.id) activeJob = null;
  }
}
async function restoreJobs() {
  const files = (await readdir(JOBS_DIR)).filter(f => f.endsWith(".json")).sort().slice(-30);
  for (const f of files) {
    try {
      const j = JSON.parse(await readFile(path.join(JOBS_DIR, f), "utf8"));
      if (j.status === "running" || j.status === "queued") {
        j.status = "interrupted";
        j.phase = "Runtime restarted";
        j.error = "Local runtime restarted; resubmit to continue.";
        await save(j);
      }
      jobs.set(j.id, j);
    } catch {}
  }
}
await restoreJobs();

const MCP_TOOLS = [
  { name: "local_agent_submit", description: "Submit a software task to the independent LOCAL Windows agent. It uses the local Qwen model and can inspect, implement, and test the protected project. K10 receives only a job ID and status; source files and model output are never returned. One job at a time.", inputSchema: { type: "object", properties: { task: { type: "string", minLength: 8, maxLength: 4000 } }, required: ["task"], additionalProperties: false } },
  { name: "local_agent_status", description: "Check a local job. Returns metadata and a host-local report path only; never source contents or model output.", inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"], additionalProperties: false } },
  { name: "local_agent_list", description: "List recent local jobs using metadata only. Does not reveal prompts, source code, or model output.", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "local_agent_cancel", description: "Cancel a currently running local job by ID.", inputSchema: { type: "object", properties: { job_id: { type: "string" } }, required: ["job_id"], additionalProperties: false } },
];
async function handleTool(name, args) {
  if (name === "local_agent_submit") {
    const task = text(args?.task, 4000).trim();
    if (task.length < 8) throw new Error("Task must be at least 8 characters");
    if (activeJob) throw new Error("Local agent is busy with job " + activeJob);
    const id = randomUUID().slice(0, 8);
    const job = { id, task, status: "queued", phase: "Queued", steps: 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    jobs.set(id, job);
    await save(job);
    void executeJob(job);
    return { job_id: id, status: "queued", execution: "local-only", source_visibility: "not returned to K10" };
  }
  if (name === "local_agent_status") {
    const j = jobs.get(String(args?.job_id || ""));
    if (!j) throw new Error("Unknown job ID");
    return publicJob(j);
  }
  if (name === "local_agent_list") {
    return [...jobs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 12).map(publicJob);
  }
  if (name === "local_agent_cancel") {
    const j = jobs.get(String(args?.job_id || ""));
    if (!j) throw new Error("Unknown job ID");
    if (!j.controller) return { job_id: j.id, status: j.status, note: "Job is not running" };
    j.controller.abort();
    return { job_id: j.id, status: "cancelling" };
  }
  throw new Error("Unknown tool " + name);
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  const id = msg.id;
  const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  const fail = (code, message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
  try {
    if (msg.method === "initialize") {
      reply({ protocolVersion: msg.params?.protocolVersion || "2024-11-05", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "k10-local-agent", version: "1.0.0" } });
    } else if (msg.method === "ping") reply({});
    else if (msg.method === "tools/list") {
      const health = await fetch(new URL("/api/tags", OLLAMA), { signal: AbortSignal.timeout(3000) });
      if (!health.ok) throw new Error("Local Ollama health check failed: HTTP " + health.status);
      reply({ tools: MCP_TOOLS });
    } else if (msg.method === "tools/call") {
      log("tool_call", { tool: msg.params?.name });
      const data = await handleTool(msg.params?.name, msg.params?.arguments || {});
      reply({ content: [{ type: "text", text: JSON.stringify(data) }], isError: false });
    } else if (msg.method?.startsWith("notifications/")) {
      // No response for notifications.
    } else fail(-32601, "Method not found: " + msg.method);
  } catch (e) {
    if (id !== undefined && id !== null) fail(-32000, text(e.message, 1000));
    else log("protocol_error", { message: text(e.message, 500) });
  }
}
