// MCP server acquisition: risk identification + blacklist, not a
// whitelist (Jacob, 2026-12-17). The curated starters below are
// suggestions, not a fence: the agent may install any npm MCP server
// package by name. Each acquisition gets its risks identified in plain
// language (source, local-process execution on restart, install scripts
// disabled), and only blacklisted packages are refused. The blacklist
// starts empty and grows from evidence â€” demonstrated inability to
// manage scope/capacity is what earns a restriction, not speculation.
// Standing hygiene (not scope limits): package-name validation (no
// URLs, git, file:, or shell syntax), npm --ignore-scripts, installs
// land in mcp-servers/<id>/, state in mcp-servers.json, changes take
// effect on gateway restart, tools proxied as <server>__<tool>.

import { spawn } from "node:child_process";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { McpStdioClient } from "./mcp-client.mjs";
import { WORKSPACE_ROOT } from "./workspace-sandbox.mjs";

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_PATH = path.join(HERE, "mcp-servers.json");
export const SERVERS_DIR = path.join(HERE, "mcp-servers");
const INSTALL_TIMEOUT_MS = 180_000;
const FILESYSTEM_ROOT = process.env.K10_FILESYSTEM_ROOT || WORKSPACE_ROOT;

export const STARTERS = Object.freeze([
  Object.freeze({
    id: "memory",
    package: "@modelcontextprotocol/server-memory",
    description: "Persistent knowledge-graph memory (entities, relations, observations) stored in your workspace.",
  }),
  Object.freeze({
    id: "sequential-thinking",
    package: "@modelcontextprotocol/server-sequential-thinking",
    description: "Structured step-by-step reasoning tool for breaking down complex problems.",
  }),
  Object.freeze({
    id: "filesystem",
    package: "@modelcontextprotocol/server-filesystem",
    description: "Filesystem access restricted to K10_FILESYSTEM_ROOT (defaults to agent-workspace).",
  }),
  Object.freeze({
    id: "local-agent",
    package: "@k10/local-agent",
    description: "Independent local coding agent. Runs local Qwen inference and project operations on the host; K10 receives job metadata only.",
  }),
]);

// Refused packages, by exact name or @scope. Empty until evidence says
// otherwise; Jacob or the operator adds entries here or under
// "blacklist" in mcp-servers.json, with the reason recorded.
export const BLACKLIST = Object.freeze([
  // { package: "example-bad-package", reason: "what it did, dated" },
]);

export function riskNotes(entry) {
  if (entry.id === "local-agent") return [
    "source: first-party local runtime maintained in this gateway project",
    "runs as a separate local stdio child process",
    "inference endpoint restricted to loopback; K10 tools return job metadata only",
    "project file operations are confined to K10_FILESYSTEM_ROOT; command execution is allowlisted",
  ];
  const starter = STARTERS.some((e) => e.id === entry.id);
  return [
    starter ? "source: official starter package" : "source: community package, not reviewed here",
    "runs as a local process with the gateway's permissions once enabled and restarted",
    "install scripts disabled (--ignore-scripts)",
  ];
}

async function blacklistHit(entry) {
  const config = await readConfig();
  const bare = entry.package.replace(/@[^@/]+$/, "");
  const scope = bare.startsWith("@") ? bare.split("/")[0] : null;
  const lists = [...BLACKLIST, ...(config.blacklist || [])];
  return lists.find(
    (b) => b && (b.package === bare || (scope && b.package === scope)),
  );
}

// A starter id resolves to its curated package. Anything else is treated
// as an npm package name (optionally @scope/name, optionally @version)
// and gets an id derived from the package name.
const PACKAGE_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9][a-z0-9._-]*)?$/i;

export function entryFor(idOrPackage, knownPackage) {
  const raw = String(idOrPackage || "").trim();
  const starter = STARTERS.find((e) => e.id === raw);
  if (starter) return starter;
  const pkg = knownPackage || raw;
  if (!PACKAGE_RE.test(pkg) || pkg.includes("..")) {
    throw new Error(
      `"${raw}" is not a starter id (${STARTERS.map((e) => e.id).join(", ")}) ` +
        `or a valid npm package name. Package names only â€” no URLs, git, file:, or shell syntax.`,
    );
  }
  const bare = pkg.replace(/@[^@/]+$/, "").split("/").pop();
  const id = bare.replace(/^server-/, "").replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  return { id, package: pkg, description: `Community MCP server ${pkg}.` };
}

const installDir = (id) => path.join(SERVERS_DIR, id);
const packageDir = (entry) => entry.id === "local-agent"
  ? path.join(installDir(entry.id), "src")
  : path.join(installDir(entry.id), "node_modules", ...entry.package.replace(/@[^@/]+$/, "").split("/"));
const packageJsonPath = (entry) => path.join(packageDir(entry), "package.json");

async function entryPointPath(entry) {
  try {
    const pkg = JSON.parse(await readFile(packageJsonPath(entry), "utf8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin && Object.values(pkg.bin)[0];
    const rel = bin || pkg.main || "dist/index.js";
    return path.join(packageDir(entry), rel);
  } catch {
    return path.join(packageDir(entry), "dist", "index.js");
  }
}

async function isInstalled(entry) {
  try {
    await access(packageJsonPath(entry));
    await access(await entryPointPath(entry));
    return true;
  } catch {
    return false;
  }
}

export async function readConfig() {
  const servers = {};
  for (const entry of STARTERS) {
    servers[entry.id] = { enabled: false, package: entry.package };
  }
  try {
    const parsed = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
    for (const [id, v] of Object.entries(parsed?.servers || {})) {
      servers[id] = {
        enabled: v?.enabled === true,
        package: typeof v?.package === "string" ? v.package : servers[id]?.package,
      };
    }
  } catch {}
  let blacklist = [];
  try {
    const parsed = JSON.parse(await readFile(CONFIG_PATH, "utf8"));
    if (Array.isArray(parsed?.blacklist)) blacklist = parsed.blacklist;
  } catch {}
  return { servers, blacklist };
}

async function writeConfig(config) {
  const tmp = CONFIG_PATH + ".tmp";
  await writeFile(tmp, JSON.stringify(config, null, 2) + "\n", "utf8");
  await rename(tmp, CONFIG_PATH);
}

export async function catalog() {
  const config = await readConfig();
  const out = [];
  const seen = new Set();
  for (const [id, v] of Object.entries(config.servers)) {
    const starter = STARTERS.find((e) => e.id === id);
    const entry = starter || entryFor(id, v.package);
    seen.add(id);
    out.push({
      id,
      package: entry.package,
      description: starter ? starter.description : entry.description,
      starter: Boolean(starter),
      installed: await isInstalled(entry),
      enabled: v.enabled,
    });
  }
  return out;
}

export async function catalogText() {
  const rows = await catalog();
  const lines = rows.map(
    (r) =>
      `- ${r.id} (${r.package}) â€” ${r.description}\n` +
      `  installed: ${r.installed ? "yes" : "no"}, enabled: ${r.enabled ? "yes" : "no"}` +
      (r.enabled && r.installed ? " (tools appear as " + r.id + "__<tool> after gateway restart)" : ""),
  );
  return [
    "MCP servers â€” curated starters first, catalog open: install any npm MCP package by name with mcp_install <package>. Risk identification + blacklist, not a whitelist:",
    ...lines,
    "Use mcp_install <starter-id or npm-package-name>, then mcp_enable <id>; changes take effect on gateway restart. Only blacklisted packages are refused, and the blacklist grows from evidence, not speculation.",
  ].join("\n");
}

function runNpmInstall(entry) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", entry.package],
      { shell: false, cwd: installDir(entry.id), stdio: ["ignore", "pipe", "pipe"] },
    );
    let tail = "";
    const keep = (c) => { tail = (tail + c).slice(-4096); };
    proc.stdout.on("data", keep);
    proc.stderr.on("data", keep);
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new Error(`npm install for "${entry.id}" timed out after ${INSTALL_TIMEOUT_MS / 1000}s`));
    }, INSTALL_TIMEOUT_MS);
    proc.on("error", (err) => { clearTimeout(timer); reject(err); });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(tail);
      else reject(new Error(`npm install for "${entry.id}" failed (exit ${code}): ${tail.trim().slice(-500)}`));
    });
  });
}

export async function installServer(id) {
  const entry = entryFor(id);
  const hit = await blacklistHit(entry);
  if (hit) {
    throw new Error(
      `"${entry.package}" is blacklisted${hit.reason ? `: ${hit.reason}` : ""}. ` +
        `Blacklist entries come from evidence; take it up with Jacob if that has changed.`,
    );
  }
  const config = await readConfig();
  config.servers[entry.id] = { enabled: config.servers[entry.id]?.enabled === true, package: entry.package };
  await writeConfig(config);
  if (await isInstalled(entry)) {
    return `"${entry.id}" (${entry.package}) is already installed. Enable it with mcp_enable if needed; enabled servers attach on gateway restart.`;
  }
  await mkdir(installDir(entry.id), { recursive: true });
  await writeFile(
    path.join(installDir(entry.id), "package.json"),
    JSON.stringify({ name: `mcp-server-${entry.id}`, private: true, version: "0.0.0" }, null, 2) + "\n",
    "utf8",
  );
  await runNpmInstall(entry);
  if (!(await isInstalled(entry))) {
    throw new Error(`Install of "${entry.id}" finished but the package entry point is missing.`);
  }
  return `Installed "${entry.id}" (${entry.package}) into mcp-servers/${entry.id}/. Risks identified: ${riskNotes(entry).join("; ")}. Next: mcp_enable ${entry.id}, then it attaches on gateway restart with tools named ${entry.id}__<tool>.`;
}

export async function setEnabled(id, enabled) {
  const config = await readConfig();
  const entry = entryFor(id, config.servers[id]?.package);
  config.servers[entry.id] = { enabled, package: entry.package };
  await writeConfig(config);
  const installed = await isInstalled(entry);
  return (
    `"${entry.id}" is now ${enabled ? "enabled" : "disabled"} in mcp-servers.json` +
    (enabled && !installed ? " (not installed yet â€” run mcp_install first)" : "") +
    `. This takes effect on gateway restart; the currently running gateway is unchanged.`
  );
}

// Launch spec: node + the package entry point (bin/main from its
// package.json). Curated starters keep their scoped args/env; community
// servers launch plain. Nothing agent-supplied beyond the package name.
async function launchSpec(entry) {
  const spec = { command: process.execPath, args: [await entryPointPath(entry)], env: {}, cwd: installDir(entry.id) };
  if (entry.id === "memory") {
    spec.env.MEMORY_FILE_PATH = path.join(WORKSPACE_ROOT, "memory-graph.jsonl");
  }
  if (entry.id === "filesystem") {
    spec.args.push(FILESYSTEM_ROOT);
  }
  return spec;
}

export function makeProxiedTools(client, serverId, downstreamTools) {
  return downstreamTools
    .filter((t) => t && typeof t.name === "string")
    .map((t) => ({
      name: `${serverId}__${t.name}`,
      description: `[${serverId}] ${t.description || t.name}`,
      inputSchema:
        t.inputSchema && typeof t.inputSchema === "object"
          ? t.inputSchema
          : { type: "object", properties: {} },
      handler: async (args) => client.callTool(t.name, args || {}),
    }));
}

// Connect every enabled+installed server and return proxied tools.
// A failing downstream is logged and skipped â€” it never kills the gateway.
export async function loadProxiedTools(log = () => {}) {
  const rows = await catalog();
  const tools = [];
  const clients = [];
  for (const row of rows) {
    if (!row.enabled) continue;
    if (!row.installed) {
      log("warn", "mcp server enabled but not installed, skipping", { server: row.id });
      continue;
    }
    const entry = entryFor(row.id, row.package);
    const client = new McpStdioClient({ ...(await launchSpec(entry)), name: entry.id });
    try {
      await client.start();
      const downstream = await client.listTools();
      const proxied = makeProxiedTools(client, entry.id, downstream);
      tools.push(...proxied);
      clients.push(client);
      log("info", "mcp server attached", { server: entry.id, tools: proxied.length });
    } catch (err) {
      log("error", "mcp server failed to attach, skipping", { server: entry.id, reason: err.message });
      await client.close().catch(() => {});
    }
  }
  return { tools, clients };
}

// Verbal blacklist control (Jacob, 2026-12-17): the user says
// "blacklist <package>" out loud, the agent calls this tool, and the
// entry lands in mcp-servers.json with the reason and date. Adding also
// disables the server if it was enabled. Removal is the same path.
export async function setBlacklist(action, pkg, reason) {
  const config = await readConfig();
  config.blacklist = Array.isArray(config.blacklist) ? config.blacklist : [];
  if (action === "list") {
    if (!config.blacklist.length && !BLACKLIST.length) {
      return "Blacklist is empty. Nothing is refused; risks are identified at install time instead.";
    }
    const rows = [...BLACKLIST, ...config.blacklist].map(
      (b) => `- ${b.package}${b.reason ? `: ${b.reason}` : ""}${b.date ? ` (${b.date})` : ""}`,
    );
    return ["Blacklisted MCP packages:", ...rows].join("\n");
  }
  const entry = entryFor(pkg);
  const bare = entry.package.replace(/@[^@/]+$/, "");
  if (action === "add") {
    if (!config.blacklist.some((b) => b.package === bare)) {
      config.blacklist.push({
        package: bare,
        reason: String(reason || "blacklisted verbally by the user"),
        date: new Date().toISOString().slice(0, 10),
      });
    }
    if (config.servers[entry.id]) config.servers[entry.id].enabled = false;
    await writeConfig(config);
    return `"${bare}" is blacklisted and disabled. It will be refused at install and will not attach on restart. Say "unblacklist ${bare}" to reverse it.`;
  }
  if (action === "remove") {
    const before = config.blacklist.length;
    config.blacklist = config.blacklist.filter((b) => b.package !== bare);
    await writeConfig(config);
    return before === config.blacklist.length
      ? `"${bare}" was not on the blacklist. Nothing changed.`
      : `"${bare}" removed from the blacklist. It can be installed and enabled again.`;
  }
  throw new Error(`Unknown blacklist action "${action}". Use add, remove, or list.`);
}
