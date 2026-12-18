// Proactive scheduler: persists job definitions and runs due commands.
// In experiment mode it uses the accelerated simulated clock, runs jobs with
// cwd locked to the sandbox and a scrubbed environment, and records both
// simulated and wall timestamps for replay/audit.

import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canRunScheduled,
  getExperiment,
  isExperimentActive,
  recordScheduledExecution,
  scrubbedEnv,
  simulatedNow,
} from "./experiment.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCHEDULER_PATH = path.resolve(HERE, "..", "scheduler.json");
export const SCHEDULER_LOG = path.resolve(HERE, "..", "logs", "scheduler.log");

async function load() {
  try {
    return JSON.parse(await readFile(SCHEDULER_PATH, "utf8"));
  } catch {
    return { nextId: 1, jobs: [] };
  }
}

async function save(state) {
  await writeFile(SCHEDULER_PATH, JSON.stringify(state, null, 2) + "\n", "utf8");
}

export async function scheduleCommand({ command, delay_seconds = 0, repeat_seconds = 0 } = {}) {
  if (typeof command !== "string" || !command.trim()) {
    throw new Error("command is required and must be a non-empty string");
  }
  const delay = Number(delay_seconds);
  const repeat = Number(repeat_seconds);
  if (!Number.isFinite(delay) || delay < 0) throw new Error("delay_seconds must be >= 0");
  if (!Number.isFinite(repeat) || repeat < 0) throw new Error("repeat_seconds must be >= 0");
  const state = await load();
  const wallNow = Date.now();
  const simNow = simulatedNow();
  const job = {
    id: state.nextId++,
    command,
    createdAtWall: new Date(wallNow).toISOString(),
    createdAtSimulated: simNow.toISOString(),
    nextRunAtWall: new Date(wallNow + delay * 1000).toISOString(),
    nextRunAtSimulated: new Date(simNow.getTime() + delay * 1000).toISOString(),
    repeatSeconds: repeat,
    runs: 0,
    active: true,
  };
  state.jobs.push(job);
  await save(state);
  return `Scheduled job #${job.id} at simulated ${job.nextRunAtSimulated} (wall ${job.nextRunAtWall})${repeat ? `, repeats every ${repeat}s simulated` : ""}`;
}

export async function listJobs() {
  const state = await load();
  if (state.jobs.length === 0) return "No scheduled jobs.";
  return state.jobs
    .map(
      (j) =>
        `#${j.id} ${j.active ? "active" : "cancelled"} simulated=${j.nextRunAtSimulated} wall=${j.nextRunAtWall} runs=${j.runs} repeat=${j.repeatSeconds}s :: ${j.command}`,
    )
    .join("\n");
}

export async function cancelJob(id) {
  const state = await load();
  const job = state.jobs.find((j) => j.id === Number(id));
  if (!job) throw new Error(`No scheduled job with id ${id}`);
  job.active = false;
  await save(state);
  return `Cancelled job #${job.id}`;
}

function runJob(job, logFn) {
  return new Promise((resolve) => {
    const experiment = isExperimentActive();
    const cwd = experiment ? getExperiment().sandboxRoot : undefined;
    const env = experiment ? scrubbedEnv() : process.env;
    const proc = spawn(job.command, { shell: true, cwd, env, windowsHide: true });
    let out = "";
    let err = "";
    proc.stdout.on("data", (c) => { out = (out + c).slice(-8192); });
    proc.stderr.on("data", (c) => { err = (err + c).slice(-8192); });
    proc.on("error", (e) => resolve({ code: -1, out, err: String(e) }));
    proc.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

async function appendLog(line) {
  try {
    await mkdir(path.dirname(SCHEDULER_LOG), { recursive: true });
    await writeFile(SCHEDULER_LOG, line + "\n", { flag: "a", encoding: "utf8" });
  } catch { /* logging must never crash the gateway */ }
}

export async function tick(logFn) {
  if (!canRunScheduled()) return;
  const state = await load();
  const nowWall = Date.now();
  const nowSim = simulatedNow().getTime();
  let changed = false;
  for (const job of state.jobs) {
    if (!job.active) continue;
    if (!canRunScheduled()) break;
    const due = isExperimentActive()
      ? new Date(job.nextRunAtSimulated).getTime() <= nowSim
      : new Date(job.nextRunAtWall || job.nextRunAt).getTime() <= nowWall;
    if (!due) continue;
    const simBefore = simulatedNow().toISOString();
    const result = await runJob(job, logFn);
    recordScheduledExecution();
    job.runs++;
    const entry = {
      ts: new Date().toISOString(),
      wall_time: new Date().toISOString(),
      simulated_time: simBefore,
      jobId: job.id,
      command: job.command,
      code: result.code,
      stdout: result.out,
      stderr: result.err,
    };
    await appendLog(JSON.stringify(entry));
    if (logFn) logFn("info", "scheduled job ran", { jobId: job.id, code: result.code, simulated_time: simBefore });
    if (job.repeatSeconds > 0) {
      if (isExperimentActive()) {
        job.nextRunAtSimulated = new Date(simulatedNow().getTime() + job.repeatSeconds * 1000).toISOString();
        job.nextRunAtWall = new Date(Date.now() + job.repeatSeconds * 1000).toISOString();
      } else {
        job.nextRunAtWall = new Date(Date.now() + job.repeatSeconds * 1000).toISOString();
      }
    } else {
      job.active = false;
    }
    changed = true;
  }
  if (changed) await save(state);
}

export function startScheduler(logFn) {
  const timer = setInterval(() => {
    tick(logFn).catch((e) => logFn?.("error", "scheduler tick failed", { reason: e.message }));
  }, 1000);
  if (typeof timer.unref === "function") timer.unref();
  return () => clearInterval(timer);
}
