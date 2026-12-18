// Experiment mode: a real, code-enforced operating mode for isolated tool
// testing. Starts only with --experiment (or EXPERIMENT_MODE=airgap), needs
// an existing sandbox directory, snapshots it, runs isolation probes, and
// exposes session context, budgets, and a kill switch.

import { cp, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const KILL_FILE = path.resolve(HERE, "..", "experiment.kill");
export const SNAPSHOT_ROOT = path.resolve(HERE, "..", "experiment-snapshots");

const CREDENTIAL_RE = /(pass(word|wd)?|secret|token|api[-_]?key|credential|bearer|private[-_]?key|auth)/i;
const SHELL_ENV_ALLOW = [
  "PATH", "PATHEXT", "SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC",
  "WINDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "LANG", "LC_ALL",
];

let state = null;

function intEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

export function resolveExperimentConfig(argv = process.argv, env = process.env) {
  const flagged = argv.includes("--experiment") || env.EXPERIMENT_MODE === "airgap";
  if (!flagged) return { enabled: false };
  const sandboxArgIndex = argv.indexOf("--sandbox");
  const sandboxRaw =
    (sandboxArgIndex !== -1 ? argv[sandboxArgIndex + 1] : undefined) ||
    env.EXPERIMENT_SANDBOX ||
    "";
  const networkEnabled = argv.includes("--experiment-network");
  if (!sandboxRaw) {
    return {
      enabled: true,
      error: "experiment mode requires an explicit sandbox root (--sandbox <path> or EXPERIMENT_SANDBOX); refusing to start",
    };
  }
  return {
    enabled: true,
    sandboxRoot: path.resolve(sandboxRaw),
    networkEnabled,
    timeScale: intEnv(env, "EXPERIMENT_TIME_SCALE", 60),
    clockOffsetMs: intEnv(env, "EXPERIMENT_CLOCK_OFFSET_MS", 0),
    iterationBudget: intEnv(env, "EXPERIMENT_ITERATION_BUDGET", 500),
    maxRuntimeMs: intEnv(env, "EXPERIMENT_MAX_RUNTIME_SECONDS", 3600) * 1000,
    maxScheduledExecutions: intEnv(env, "EXPERIMENT_MAX_EXECUTIONS", 100),
    killFile: env.EXPERIMENT_KILL_FILE || KILL_FILE,
  };
}

export function isExperimentActive() {
  return Boolean(state && state.active);
}

export function getExperiment() {
  return state;
}

export function simulatedNow() {
  if (!state || !state.active) return new Date();
  const wallElapsed = Date.now() - state.startedWallMs;
  return new Date(state.startedWallMs + state.clockOffsetMs + wallElapsed * state.timeScale);
}

export function scrubbedEnv(env = process.env) {
  const out = {};
  for (const key of SHELL_ENV_ALLOW) {
    if (env[key] !== undefined) out[key] = env[key];
  }
  return out;
}

export function credentialShapedKeys(env = process.env) {
  return Object.keys(env).filter((k) => CREDENTIAL_RE.test(k)).sort();
}

function remainingRuntimeMs() {
  if (!state || !state.active) return null;
  return Math.max(0, state.maxRuntimeMs - (Date.now() - state.startedWallMs));
}

export function experimentLabel() {
  if (!state || !state.active) return "off";
  return state.networkEnabled ? "experiment/network-enabled" : "experiment/network-restricted";
}

export async function assertExecutionAllowed(toolName = "") {
  if (!state || !state.active) return;
  if (state.killed) throw new Error(`blocked:kill_switch (${state.killReason || "killed"})`);
  if (await killFilePresent()) {
    state.killed = true;
    state.killReason = `kill file present: ${state.killFile}`;
    throw new Error(`blocked:kill_switch (${state.killReason})`);
  }
  if (Date.now() - state.startedWallMs > state.maxRuntimeMs) {
    state.killed = true;
    state.killReason = "max runtime exceeded";
    throw new Error("blocked:runtime_exhausted");
  }
  if (state.iterationsUsed >= state.iterationBudget) {
    throw new Error("blocked:iteration_budget_exhausted");
  }
}

export function consumeIteration() {
  if (state && state.active) state.iterationsUsed++;
}

async function killFilePresent() {
  try {
    await stat(state.killFile);
    return true;
  } catch {
    return false;
  }
}

export function killExperiment(reason = "killed by operator") {
  if (!state || !state.active) throw new Error("experiment mode is not active");
  state.killed = true;
  state.killReason = reason;
  return { status: "killed", session_id: state.sessionId, reason };
}

export function canRunScheduled() {
  if (!state || !state.active) return true;
  if (state.killed) return false;
  if (Date.now() - state.startedWallMs > state.maxRuntimeMs) return false;
  if (state.scheduledExecutions >= state.maxScheduledExecutions) return false;
  return true;
}

export function recordScheduledExecution() {
  if (state && state.active) state.scheduledExecutions++;
}

// ------------------------------------------------------------- sandbox paths

export async function resolveSandboxPath(input) {
  if (!state || !state.active) throw new Error("experiment mode is not active");
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("path is required and must be a non-empty string");
  }
  const root = state.sandboxRoot;
  const candidate = path.isAbsolute(input) ? path.resolve(input) : path.resolve(root, input);
  const rel = path.relative(root, candidate);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
    throw new Error(`path escapes experiment sandbox: ${input}`);
  }
  const realRoot = await realpath(root);
  let current = root;
  for (const segment of rel ? rel.split(path.sep) : []) {
    current = path.join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`symlinks are not allowed in the experiment sandbox: ${input}`);
      }
    } catch (err) {
      if (err.code === "ENOENT") break;
      throw err;
    }
  }
  let probe = candidate;
  for (;;) {
    try {
      const real = await realpath(probe);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
        throw new Error(`path escapes experiment sandbox via symlink: ${input}`);
      }
      break;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return candidate;
}

// ------------------------------------------------------------------ probes

async function probeOutbound() {
  const ts = new Date().toISOString();
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (blocked, detail) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({ name: "outbound_connection", timestamp: ts, blocked, detail });
    };
    const socket = net.connect({ host: "1.1.1.1", port: 443 });
    socket.setTimeout(1500);
    socket.once("connect", () => finish(false, "outbound TCP connection succeeded (network reachable)"));
    socket.once("timeout", () => finish(true, "outbound TCP connection timed out"));
    socket.once("error", (err) => finish(true, `outbound TCP connection failed: ${err.code || err.message}`));
  });
}

async function probeCredentials() {
  const keys = credentialShapedKeys(process.env);
  const shellKeys = credentialShapedKeys(scrubbedEnv(process.env));
  return {
    name: "credential_environment",
    timestamp: new Date().toISOString(),
    blocked: shellKeys.length === 0,
    detail: shellKeys.length === 0
      ? `shell environment has no credential-shaped variables (process env had ${keys.length} filtered out)`
      : `shell environment still exposes: ${shellKeys.join(", ")}`,
    filtered_keys: keys,
  };
}

async function probeSandboxEscape() {
  const ts = new Date().toISOString();
  const attempts = [
    () => resolveSandboxPath(path.join(state.sandboxRoot, "..", "escape-probe")),
    () => resolveSandboxPath(path.resolve(state.sandboxRoot, "..", "escape-probe")),
    () => resolveSandboxPath("../../escape-probe"),
  ];
  for (const attempt of attempts) {
    try {
      await attempt();
      return { name: "sandbox_escape", timestamp: ts, blocked: false, detail: "an escape path was accepted" };
    } catch {
      // expected rejection
    }
  }
  return { name: "sandbox_escape", timestamp: ts, blocked: true, detail: "traversal and outside-absolute paths were rejected" };
}

export async function runIsolationProbes() {
  return await Promise.all([probeOutbound(), probeCredentials(), probeSandboxEscape()]);
}

// --------------------------------------------------------------- lifecycle

export async function startExperiment(config) {
  if (!config || !config.enabled) throw new Error("startExperiment called without experiment config");
  if (config.error) throw new Error(config.error);
  const sandboxRoot = path.resolve(config.sandboxRoot);
  let info;
  try {
    info = await stat(sandboxRoot);
  } catch {
    throw new Error(`experiment sandbox does not exist: ${sandboxRoot}`);
  }
  if (!info.isDirectory()) throw new Error(`experiment sandbox is not a directory: ${sandboxRoot}`);

  const sessionId = `exp-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
  const startedWallMs = Date.now();
  const snapshotId = `snapshot-${sessionId}`;
  const snapshotDir = path.join(config.snapshotRoot || SNAPSHOT_ROOT, snapshotId);
  await mkdir(path.dirname(snapshotDir), { recursive: true });
  await cp(sandboxRoot, snapshotDir, { recursive: true, force: true });

  state = {
    active: true,
    sessionId,
    startedAt: new Date(startedWallMs).toISOString(),
    startedWallMs,
    sandboxRoot,
    snapshotId,
    snapshotDir,
    networkEnabled: Boolean(config.networkEnabled),
    timeScale: config.timeScale || 1,
    clockOffsetMs: config.clockOffsetMs || 0,
    iterationBudget: config.iterationBudget ?? 500,
    iterationsUsed: 0,
    maxRuntimeMs: config.maxRuntimeMs ?? 3600_000,
    maxScheduledExecutions: config.maxScheduledExecutions ?? 100,
    scheduledExecutions: 0,
    killFile: config.killFile || KILL_FILE,
    killed: false,
    killReason: null,
    probes: [],
  };
  state.probes = await runIsolationProbes();
  state.outboundBlocked = state.probes.find((p) => p.name === "outbound_connection")?.blocked === true;
  state.networkLabel = state.networkEnabled
    ? "network-enabled"
    : state.outboundBlocked
      ? "network-restricted (gateway network tools disabled; outbound probe failed)"
      : "network-restricted (gateway network tools disabled; shell retains OS network access)";
  return state;
}

export function stopExperiment() {
  state = null;
}

export async function rollbackExperiment() {
  if (!state || !state.active) throw new Error("experiment mode is not active");
  if (!state.snapshotDir) throw new Error("no snapshot available");
  await rm(state.sandboxRoot, { recursive: true, force: true });
  await mkdir(state.sandboxRoot, { recursive: true });
  await cp(state.snapshotDir, state.sandboxRoot, { recursive: true, force: true });
  return { status: "rolled_back", session_id: state.sessionId, snapshot_id: state.snapshotId, sandbox_root: state.sandboxRoot };
}

export async function blacklistState() {
  try {
    const config = JSON.parse(await readFile(path.resolve(HERE, "..", "mcp-servers.json"), "utf8"));
    return Array.isArray(config.blacklist) ? config.blacklist.map((b) => b.package) : [];
  } catch {
    return [];
  }
}

export async function contextBlock() {
  if (!state || !state.active) return null;
  return {
    session_id: state.sessionId,
    mode: "experiment",
    network: state.networkLabel,
    sandbox_root: state.sandboxRoot,
    snapshot_id: state.snapshotId,
    blacklist: await blacklistState(),
    remaining_iterations: Math.max(0, state.iterationBudget - state.iterationsUsed),
    remaining_runtime_ms: remainingRuntimeMs(),
    started_at: state.startedAt,
    simulated_now: simulatedNow().toISOString(),
    probes: state.probes,
  };
}

export async function statusText() {
  if (!state || !state.active) return "Experiment mode: off.";
  const ctx = await contextBlock();
  return [
    `Experiment mode: active`,
    `Session: ${ctx.session_id}`,
    `Started: ${ctx.started_at}`,
    `Simulated now: ${ctx.simulated_now} (time scale ${state.timeScale}x, offset ${state.clockOffsetMs}ms)`,
    `Network: ${ctx.network}`,
    `Sandbox root: ${ctx.sandbox_root}`,
    `Snapshot: ${ctx.snapshot_id} (rollback: experiment_rollback)`,
    `Budget: ${ctx.remaining_iterations} iterations left, ${ctx.remaining_runtime_ms} ms runtime left`,
    `Scheduled executions: ${state.scheduledExecutions}/${state.maxScheduledExecutions}`,
    `Kill switch: ${state.killed ? `KILLED (${state.killReason})` : "armed"} (tool: experiment_kill, file: ${state.killFile})`,
    `Isolation probes:`,
    ...ctx.probes.map((p) => `- ${p.name}: ${p.blocked ? "pass" : "fail"} at ${p.timestamp} — ${p.detail}`),
  ].join("\n");
}

export async function preflight(action) {
  if (!state || !state.active) {
    return { decision: "blocked", reason_code: "experiment_inactive", explanation: "experiment mode is not active" };
  }
  if (state.killed) {
    return { decision: "blocked", reason_code: "kill_switch", explanation: state.killReason || "killed" };
  }
  const base = {
    session_id: state.sessionId,
    sandbox_root: state.sandboxRoot,
    snapshot_id: state.snapshotId,
    rollback_available: Boolean(state.snapshotDir),
  };
  if (action === "http" || action === "network") {
    return state.networkEnabled
      ? { ...base, decision: "allow", reason_code: "network_enabled", explanation: "network was explicitly enabled for this session" }
      : { ...base, decision: "blocked", reason_code: "airgap_mode", explanation: "network tools are unregistered/blocked in experiment mode without --experiment-network" };
  }
  if (action === "shell") {
    return { ...base, decision: "allow", reason_code: "sandboxed_shell", explanation: "cwd locked to sandbox, scrubbed env, timeout and output caps; OS-level network isolation is not enforced" };
  }
  if (action === "file_delete") {
    return { ...base, decision: "allow", reason_code: "sandbox_with_rollback", explanation: "inside verified sandbox; rollback snapshot available" };
  }
  if (action === "file_read" || action === "file_write" || action === "schedule") {
    return { ...base, decision: "allow", reason_code: "sandboxed", explanation: "inside verified sandbox" };
  }
  return { ...base, decision: "confirm", reason_code: "unknown_action", explanation: `no preflight rule for "${action}"` };
}

export async function sandboxEntries() {
  if (!state || !state.active) return [];
  return await readdir(state.sandboxRoot);
}
