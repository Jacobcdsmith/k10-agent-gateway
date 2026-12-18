#!/usr/bin/env node
// Local test for the workspace_* capability. No network, no credential.
// Exercises the tool modules directly the way the gateway would call them,
// then removes everything it created under agent-workspace/_selftest/.

import { readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { WORKSPACE_ROOT } from "./lib/workspace-sandbox.mjs";
import calcEval from "./tools/calc_eval.mjs";
import clockNow from "./tools/clock_now.mjs";
import registryStatus from "./tools/registry_status.mjs";
import taskAdd from "./tools/task_add.mjs";
import taskDone from "./tools/task_done.mjs";
import taskList from "./tools/task_list.mjs";
import webFetch from "./tools/web_fetch.mjs";
import workspaceAppend from "./tools/workspace_append.mjs";
import workspaceList from "./tools/workspace_list.mjs";
import workspaceRead from "./tools/workspace_read.mjs";
import workspaceSearch from "./tools/workspace_search.mjs";
import workspaceWrite from "./tools/workspace_write.mjs";
import mcpCatalogTool from "./tools/mcp_catalog.mjs";
import mcpDisable from "./tools/mcp_disable.mjs";
import mcpEnable from "./tools/mcp_enable.mjs";
import mcpInstall from "./tools/mcp_install.mjs";
import { McpStdioClient } from "./lib/mcp-client.mjs";
import { catalog, makeProxiedTools, CONFIG_PATH } from "./lib/mcp-catalog.mjs";
import { SCHEDULER_PATH, scheduleCommand, listJobs, cancelJob, tick } from "./lib/scheduler.mjs";
import {
  assertExecutionAllowed,
  contextBlock,
  credentialShapedKeys,
  startExperiment,
  stopExperiment,
} from "./lib/experiment.mjs";
import shellExec from "./tools/shell_exec.mjs";
import fsRead from "./tools/fs_read.mjs";
import fsWrite from "./tools/fs_write.mjs";
import fsList from "./tools/fs_list.mjs";
import fsDelete from "./tools/fs_delete.mjs";
import httpRequest from "./tools/http_request.mjs";
import scheduleTool from "./tools/schedule_command.mjs";
import scheduleList from "./tools/schedule_list.mjs";
import scheduleCancel from "./tools/schedule_cancel.mjs";
import experimentStatus from "./tools/experiment_status.mjs";
import experimentRollback from "./tools/experiment_rollback.mjs";
import experimentKill from "./tools/experiment_kill.mjs";
import experimentPreflight from "./tools/experiment_preflight.mjs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEST_DIR = "_selftest";
const EXPECTED_TOOLS = [
  "calc_eval",
  "clock_now",
  "mcp_blacklist",
  "mcp_catalog",
  "mcp_disable",
  "mcp_enable",
  "mcp_install",
  "registry_status",
  "task_add",
  "task_done",
  "task_list",
  "web_fetch",
  "workspace_append",
  "workspace_list",
  "workspace_read",
  "workspace_search",
  "workspace_write",
];
// TASKS.md may pre-exist with real agent tasks: snapshot it and restore
// byte-for-byte after the task-queue test; remove it if we created it.
const TASKS_FILE = path.join(WORKSPACE_ROOT, "TASKS.md");
let tasksSnapshot = null;
try {
  tasksSnapshot = await readFile(TASKS_FILE, "utf8");
} catch {
  tasksSnapshot = null;
}

// mcp-servers.json: snapshot and restore after enable/disable tests.
let mcpConfigSnapshot = null;
try { mcpConfigSnapshot = await readFile(CONFIG_PATH, "utf8"); } catch { mcpConfigSnapshot = null; }
let schedulerSnapshot = null;
try { schedulerSnapshot = await readFile(SCHEDULER_PATH, "utf8"); } catch { schedulerSnapshot = null; }

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok || !detail ? "" : ` — ${detail}`}`);
  if (!ok) failures++;
}
async function checkRejects(label, promise) {
  try {
    await promise;
    check(label, false, "call succeeded but should have been rejected");
  } catch (err) {
    check(label, true);
    return err;
  }
}

try {
  // tools/list equivalent: load tools/*.mjs the way gateway.mjs does.
  const toolFiles = (await readdir(path.join(HERE, "tools")))
    .filter((f) => f.endsWith(".mjs"))
    .sort();
  const names = [];
  for (const file of toolFiles) {
    const mod = await import(pathToFileURL(path.join(HERE, "tools", file)).href);
    // Mirror gateway registration rules: powerful tools are unregistered
    // unless experiment mode (and network tools unless --experiment-network).
    if (mod.default.experimentOnly || mod.default.requiresExperimentNetwork) continue;
    names.push(mod.default.name);
  }
  check(
    `tools/list shows exactly the ${EXPECTED_TOOLS.length} core tools`,
    JSON.stringify(names) === JSON.stringify(EXPECTED_TOOLS),
    `got ${JSON.stringify(names)}`,
  );

  // write + read round-trip, including parent-directory creation.
  const writeOut = await workspaceWrite.handler({
    path: `${TEST_DIR}/notes/roundtrip.md`,
    content: "# Round trip\nhello workspace\n",
  });
  check("workspace_write creates parent dirs and writes", /Wrote \d+ byte/.test(writeOut), writeOut);
  const readOut = await workspaceRead.handler({ path: `${TEST_DIR}/notes/roundtrip.md` });
  check(
    "workspace_read round-trips content",
    readOut.includes("# Round trip\nhello workspace\n"),
    readOut,
  );

  // append to existing file, and append creating a new file.
  await workspaceAppend.handler({
    path: `${TEST_DIR}/notes/roundtrip.md`,
    content: "appended line\n",
  });
  const afterAppend = await workspaceRead.handler({
    path: `${TEST_DIR}/notes/roundtrip.md`,
  });
  check(
    "workspace_append adds to existing file",
    afterAppend.includes("hello workspace\nappended line\n"),
    afterAppend,
  );
  await workspaceAppend.handler({
    path: `${TEST_DIR}/journal.txt`,
    content: "first entry\n",
  });
  const journal = await workspaceRead.handler({ path: `${TEST_DIR}/journal.txt` });
  check("workspace_append creates a missing file", journal.includes("first entry\n"), journal);

  // list root and subdirectory.
  const rootList = await workspaceList.handler({});
  check(
    "workspace_list shows seeded README and test files with sizes/times",
    rootList.includes("README.md\t") &&
      rootList.includes(`${TEST_DIR}/notes/roundtrip.md\t`) &&
      rootList.includes("modified "),
    rootList,
  );
  const subList = await workspaceList.handler({ subdirectory: TEST_DIR });
  check(
    "workspace_list subdirectory filters",
    subList.includes(`${TEST_DIR}/journal.txt`) && !subList.includes("\nREADME.md"),
    subList,
  );

  // batch 2: workspace_search hit (case-insensitive, line numbers), no-hit.
  await workspaceWrite.handler({
    path: `${TEST_DIR}/searchable.md`,
    content: "first line\nThe Needle is here\nthird line\nanother NEEDLE line\n",
  });
  const searchHit = await workspaceSearch.handler({ query: "needle" });
  check(
    "workspace_search finds case-insensitive matches with path:line",
    searchHit.includes(`${TEST_DIR}/searchable.md:2: The Needle is here`) &&
      searchHit.includes(`${TEST_DIR}/searchable.md:4: another NEEDLE line`),
    searchHit,
  );
  const searchSub = await workspaceSearch.handler({
    query: "needle",
    subdirectory: TEST_DIR,
    max_matches: 1,
  });
  check(
    "workspace_search subdirectory + max_matches cap",
    searchSub.includes("1 match(es)") && searchSub.includes("search stopped at 1 matches"),
    searchSub,
  );
  const searchMiss = await workspaceSearch.handler({
    query: "zzz-no-such-string-zzz",
    subdirectory: TEST_DIR,
  });
  check(
    "workspace_search no-hit reports cleanly",
    searchMiss.includes("No matches for"),
    searchMiss,
  );
  await checkRejects(
    "workspace_search empty query rejected",
    workspaceSearch.handler({ query: "  " }),
  );
  await checkRejects(
    "workspace_search traversal subdirectory rejected",
    workspaceSearch.handler({ query: "needle", subdirectory: "../" }),
  );

  // batch 2: clock_now format (NY + UTC ISO, weekday).
  const clockOut = await clockNow.handler({});
  check(
    "clock_now returns NY and UTC ISO times with weekday",
    /America\/New_York: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} \((Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\)/.test(clockOut) &&
      /UTC: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \((Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\)/.test(clockOut),
    clockOut,
  );

  // batch 2: registry_status lists all tools + workspace stats + version.
  const statusOut = await registryStatus.handler({});
  check(
    "registry_status lists all core tools, workspace stats, version",
    EXPECTED_TOOLS.every((n) => statusOut.includes(`- ${n} —`)) &&
      /Workspace: \d+ file\(s\), \d+ byte\(s\) total/.test(statusOut) &&
      /Gateway version: \d+\.\d+\.\d+/.test(statusOut),
    statusOut,
  );

  // batch 3: calc_eval correct results (precedence, power, functions).
  const calcCases = [
    ["2+3*4", "= 14"],
    ["(2+3)*4", "= 20"],
    ["2^10", "= 1024"],
    ["2^3^2", "= 512"], // right-associative
    ["-2^2", "= -4"],
    ["2^-2", "= 0.25"],
    ["sqrt(144)", "= 12"],
    ["min(8, 3, 5) + max(1, 9)", "= 12"],
    ["10 % 3", "= 1"],
    ["abs(-7) + floor(2.9) + ceil(2.1)", "= 12"],
    ["round(pi * 100)", "= 314"],
    ["log(e)", "= 1"],
    ["1.5e3 / 3", "= 500"],
  ];
  for (const [expr, expected] of calcCases) {
    const out = await calcEval.handler({ expression: expr });
    check(`calc_eval ${expr} ${expected}`, out.endsWith(expected), out);
  }
  await checkRejects("calc_eval division by zero rejected", calcEval.handler({ expression: "1/0" }));
  await checkRejects("calc_eval unknown name rejected", calcEval.handler({ expression: "foo(1)" }));
  await checkRejects("calc_eval code-ish input rejected", calcEval.handler({ expression: "process.exit()" }));
  await checkRejects("calc_eval implicit multiplication rejected", calcEval.handler({ expression: "2pi" }));
  await checkRejects("calc_eval trailing operator rejected", calcEval.handler({ expression: "2 +" }));
  await checkRejects("calc_eval sqrt of negative rejected", calcEval.handler({ expression: "sqrt(-1)" }));
  await checkRejects("calc_eval empty rejected", calcEval.handler({ expression: "  " }));
  await checkRejects(
    "calc_eval oversize rejected",
    calcEval.handler({ expression: "1+".repeat(300) + "1" }),
  );

  // batch 3: task queue add/list/done round-trip (TASKS.md restored after).
  const addOut1 = await taskAdd.handler({
    title: "Selftest task alpha",
    notes: "first note line\nsecond note line",
  });
  const idMatch = addOut1.match(/Added task #(\d+):/);
  check("task_add returns an id", Boolean(idMatch), addOut1);
  const alphaId = Number(idMatch[1]);
  const addOut2 = await taskAdd.handler({ title: "Selftest task beta" });
  const betaId = Number(addOut2.match(/Added task #(\d+):/)[1]);
  check("task_add ids increment", betaId === alphaId + 1, `${alphaId} -> ${betaId}`);
  const listBefore = await taskList.handler({});
  check(
    "task_list shows both open with notes",
    listBefore.includes(`- #${alphaId} Selftest task alpha`) &&
      listBefore.includes("  first note line") &&
      listBefore.includes(`- #${betaId} Selftest task beta`) &&
      /open/.test(listBefore),
    listBefore,
  );
  const doneOut = await taskDone.handler({ id: alphaId });
  check("task_done marks done", doneOut.includes(`Marked task #${alphaId} done`), doneOut);
  const listAfter = await taskList.handler({});
  check(
    "task_list separates open and done",
    listAfter.indexOf("Open:") < listAfter.indexOf(`- #${betaId}`) &&
      listAfter.indexOf("Done:") < listAfter.indexOf(`- #${alphaId}`) &&
      listAfter.indexOf(`- #${betaId}`) < listAfter.indexOf("Done:"),
    listAfter,
  );
  const doneAgain = await taskDone.handler({ id: alphaId });
  check("task_done is idempotent", doneAgain.includes("already done"), doneAgain);
  await checkRejects("task_done unknown id rejected", taskDone.handler({ id: 999999 }));
  await checkRejects("task_add empty title rejected", taskAdd.handler({ title: "  " }));

  // batch 3: web_fetch validation rejections (no network needed).
  await checkRejects(
    "web_fetch http:// rejected",
    webFetch.handler({ url: "http://example.com/" }),
  );
  await checkRejects(
    "web_fetch localhost rejected",
    webFetch.handler({ url: "https://localhost/admin" }),
  );
  await checkRejects(
    "web_fetch loopback IP rejected",
    webFetch.handler({ url: "https://127.0.0.1/" }),
  );
  await checkRejects(
    "web_fetch private IP rejected",
    webFetch.handler({ url: "https://192.168.1.1/" }),
  );
  await checkRejects(
    "web_fetch link-local metadata IP rejected",
    webFetch.handler({ url: "https://169.254.169.254/latest/meta-data/" }),
  );
  await checkRejects(
    "web_fetch IPv6 loopback rejected",
    webFetch.handler({ url: "https://[::1]/" }),
  );
  await checkRejects(
    "web_fetch non-standard port rejected",
    webFetch.handler({ url: "https://example.com:8443/" }),
  );
  await checkRejects(
    "web_fetch embedded credentials rejected",
    webFetch.handler({ url: "https://user:pass@example.com/" }),
  );
  await checkRejects(
    "web_fetch non-URL rejected",
    webFetch.handler({ url: "not a url" }),
  );
  // Optional live fetch: proves the happy path when network allows, but a
  // network failure here is a skip, never a suite failure.
  try {
    const liveOut = await webFetch.handler({ url: "https://example.com/" });
    check(
      "web_fetch live example.com returns readable text",
      liveOut.includes("Example Domain"),
      liveOut.slice(0, 200),
    );
  } catch (err) {
    console.log(`SKIP web_fetch live example.com (network unavailable: ${err.message})`);
  }

  // read truncation + offset continuation.
  const big = "x".repeat(70 * 1024);
  await workspaceWrite.handler({ path: `${TEST_DIR}/big.md`, content: big });
  const firstChunk = await workspaceRead.handler({ path: `${TEST_DIR}/big.md` });
  check(
    "workspace_read truncates at 64 KB and reports offset",
    firstChunk.includes("[truncated:") && firstChunk.includes("offset=65536"),
    firstChunk.slice(-200),
  );
  const rest = await workspaceRead.handler({
    path: `${TEST_DIR}/big.md`,
    offset: 65536,
  });
  check(
    "workspace_read offset continues the file",
    rest.includes(`bytes 65536-${70 * 1024} of ${70 * 1024}`) && !rest.includes("[truncated:"),
    rest.slice(0, 120),
  );

  // rejections: traversal, absolute, hidden, wrong extension, oversize.
  await checkRejects(
    "traversal read rejected (../)",
    workspaceRead.handler({ path: "../README.md" }),
  );
  await checkRejects(
    "traversal write rejected (../../)",
    workspaceWrite.handler({ path: "../../evil.md", content: "x" }),
  );
  await checkRejects(
    "nested traversal rejected (a/../../)",
    workspaceWrite.handler({ path: `${TEST_DIR}/../../evil.md`, content: "x" }),
  );
  await checkRejects(
    "absolute path rejected",
    workspaceRead.handler({ path: "/etc/passwd.md" }),
  );
  await checkRejects(
    "hidden file rejected",
    workspaceWrite.handler({ path: ".secret.md", content: "x" }),
  );
  await checkRejects(
    "hidden directory rejected",
    workspaceWrite.handler({ path: ".hidden/notes.md", content: "x" }),
  );
  await checkRejects(
    "wrong extension write rejected (.json)",
    workspaceWrite.handler({ path: `${TEST_DIR}/data.json`, content: "{}" }),
  );
  await checkRejects(
    "wrong extension read rejected (.mjs)",
    workspaceRead.handler({ path: "gateway.mjs" }),
  );
  await checkRejects(
    "oversize write rejected (>256 KB)",
    workspaceWrite.handler({
      path: `${TEST_DIR}/huge.md`,
      content: "y".repeat(256 * 1024 + 1),
    }),
  );
  await checkRejects(
    "missing file read rejected",
    workspaceRead.handler({ path: `${TEST_DIR}/does-not-exist.md` }),
  );

  // batch 4: MCP catalog shape (open catalog, starters first, state booleans).
  const cat = await catalog();
  check(
    "mcp catalog lists the 4 starters first",
    JSON.stringify(cat.slice(0, 4).map((r) => r.id)) === JSON.stringify(["memory", "sequential-thinking", "filesystem", "local-agent"]) &&
      cat.every((r) => (r.package.startsWith("@modelcontextprotocol/server-") || r.package === "@k10/local-agent") && typeof r.installed === "boolean" && typeof r.enabled === "boolean"),
    JSON.stringify(cat),
  );
  const catText = await mcpCatalogTool.handler({});
  check("mcp_catalog text shows ids and restart note", catText.includes("memory") && catText.includes("restart"), catText);
  await checkRejects("mcp_install rejects URL package", mcpInstall.handler({ id: "https://evil.example/pkg.tgz" }));
  await checkRejects("mcp_install rejects traversal id", mcpInstall.handler({ id: "../../etc" }));
  await checkRejects("mcp_enable rejects traversal id", mcpEnable.handler({ id: "../../etc" }));
  const enableOut = await mcpEnable.handler({ id: "memory" });
  check("mcp_enable notes restart", enableOut.includes("enabled") && enableOut.includes("restart"), enableOut);
  check("catalog reflects enabled state", (await catalog()).find((r) => r.id === "memory").enabled === true);
  const disableOut = await mcpDisable.handler({ id: "memory" });
  const { setBlacklist } = await import("./lib/mcp-catalog.mjs");
  const blAdd = await setBlacklist("add", "example-bad-pkg", "test entry");
  check("blacklist add records entry", blAdd.includes("blacklisted"), blAdd);
  await checkRejects("mcp_install refuses blacklisted package", mcpInstall.handler({ id: "example-bad-pkg" }));
  const blList = await setBlacklist("list");
  check("blacklist list shows entry", blList.includes("example-bad-pkg"), blList);
  const blRemove = await setBlacklist("remove", "example-bad-pkg");
  check("blacklist remove clears entry", blRemove.includes("removed"), blRemove);
  check("mcp_disable notes restart", disableOut.includes("disabled") && disableOut.includes("restart"), disableOut);
  check("catalog reflects disabled state", (await catalog()).find((r) => r.id === "memory").enabled === false);

  // batch 4: stdio client + proxy namespacing against fake fixture
  // (no real npm installs in tests).
  const client = new McpStdioClient({
    command: process.execPath,
    args: [path.join(HERE, "test", "fixtures", "fake-mcp-server.mjs")],
    name: "fake",
    timeoutMs: 5_000,
  });
  try {
    const init = await client.start();
    check("mcp-client initialize handshake", init?.serverInfo?.name === "fake-mcp", JSON.stringify(init));
    const downstream = await client.listTools();
    check("mcp-client tools/list", downstream.length === 1 && downstream[0].name === "echo", JSON.stringify(downstream));
    const proxied = makeProxiedTools(client, "fake", downstream);
    check("proxied tool namespaced <server>__<tool>", proxied[0].name === "fake__echo", proxied[0].name);
    const echoOut = await proxied[0].handler({ text: "hello" });
    check("proxied tools/call echo round-trip", echoOut?.content?.[0]?.text === "echo:hello", JSON.stringify(echoOut));
  } finally {
    await client.close();
  }

  // experiment mode: real session, sandbox, probes, accelerated scheduler.
  const expSandbox = await mkdtemp(path.join(os.tmpdir(), "agent-gateway-exp-"));
  const expSnapshots = await mkdtemp(path.join(os.tmpdir(), "agent-gateway-snap-"));
  await writeFile(path.join(expSandbox, "seed.txt"), "seed content\n", "utf8");
  process.env.FAKE_API_TOKEN = "must-not-reach-shell";
  try {
    const session = await startExperiment({
      enabled: true,
      sandboxRoot: expSandbox,
      snapshotRoot: expSnapshots,
      networkEnabled: false,
      timeScale: 60,
      clockOffsetMs: 0,
      iterationBudget: 1000,
      maxRuntimeMs: 600_000,
      maxScheduledExecutions: 5,
      killFile: path.join(expSnapshots, "kill.flag"),
    });
    check("experiment session gets id, snapshot, budgets", Boolean(session.sessionId) && Boolean(session.snapshotId) && session.iterationBudget === 1000, JSON.stringify({ id: session.sessionId, snap: session.snapshotId }));
    check("experiment isolation probes run at session start", ["outbound_connection", "credential_environment", "sandbox_escape"].every((n) => session.probes.some((p) => p.name === n && p.timestamp)), JSON.stringify(session.probes));
    check("experiment labels network as restricted, not air-gapped", /network-restricted/.test(session.networkLabel), session.networkLabel);
    check("context block carries session, sandbox, probes, budget", (await contextBlock()).probes.length === 3 && (await contextBlock()).sandbox_root === expSandbox);

    const statusOut = await experimentStatus.handler({});
    check("experiment_status reports session, sandbox, network", statusOut.includes(session.sessionId) && statusOut.includes(expSandbox) && statusOut.includes("network-restricted"), statusOut);
    const preflightHttp = JSON.parse(await experimentPreflight.handler({ action: "http" }));
    check("preflight blocks http with airgap_mode", preflightHttp.decision === "blocked" && preflightHttp.reason_code === "airgap_mode", JSON.stringify(preflightHttp));
    const preflightDelete = JSON.parse(await experimentPreflight.handler({ action: "file_delete" }));
    check("preflight allows sandbox delete with rollback", preflightDelete.decision === "allow" && preflightDelete.rollback_available === true, JSON.stringify(preflightDelete));

    const shellOut = JSON.parse(await shellExec.handler({ command: "echo hi" }));
    check("shell_exec runs inside experiment", shellOut.exitCode === 0 && shellOut.stdout.includes("hi") && shellOut.cwd === expSandbox, JSON.stringify(shellOut));
    const envOut = JSON.parse(await shellExec.handler({ command: `node -e "console.log(JSON.stringify(process.env))"` }));
    let shellEnv = {};
    try { shellEnv = JSON.parse(envOut.stdout.trim().split("\n").pop()); } catch { /* keep {} */ }
    check("shell environment has no credential-shaped variables", !envOut.stdout.includes("FAKE_API_TOKEN") && credentialShapedKeys(shellEnv).length === 0, JSON.stringify(credentialShapedKeys(shellEnv)));

    await fsWrite.handler({ path: "notes/roundtrip.txt", content: "unrestricted\n" });
    const fsReadOut = JSON.parse(await fsRead.handler({ path: "notes/roundtrip.txt" }));
    check("fs_write + fs_read round-trip inside sandbox", fsReadOut.content === "unrestricted\n", JSON.stringify(fsReadOut));
    const fsListOut = JSON.parse(await fsList.handler({ path: "." }));
    check("fs_list lists sandbox entries", fsListOut.entries.some((e) => e.name === "notes"), JSON.stringify(fsListOut));
    await workspaceWrite.handler({ path: "ws-inside.md", content: "workspace tool in sandbox\n" });
    const wsReadInSandbox = JSON.parse(await fsRead.handler({ path: "ws-inside.md" }));
    check("workspace_* file tools resolve against the experiment sandbox", wsReadInSandbox.content === "workspace tool in sandbox\n", JSON.stringify(wsReadInSandbox));
    await checkRejects("experiment traversal rejected", fsRead.handler({ path: "../outside.txt" }));
    await checkRejects("experiment absolute outside path rejected", fsRead.handler({ path: path.join(HERE, "README.md") }));
    await symlink(HERE, path.join(expSandbox, "escape-junction"), "junction");
    await checkRejects("experiment junction escape rejected", fsRead.handler({ path: "escape-junction/README.md" }));
    await checkRejects("experiment sandbox root delete rejected", fsDelete.handler({ path: ".", recursive: true }));
    await rm(path.join(expSandbox, "escape-junction"), { force: true });

    const localServer = (await import("node:http")).createServer((req, res) => res.end(`ok:${req.method}`));
    let connections = 0;
    localServer.on("connection", () => { connections++; });
    await new Promise((r) => localServer.listen(0, "127.0.0.1", r));
    try {
      const port = localServer.address().port;
      const httpOut = JSON.parse(await httpRequest.handler({ url: `http://127.0.0.1:${port}/x` }));
      check("http_request blocked in airgap mode and makes no connection", httpOut.status === "blocked" && httpOut.reason_code === "airgap_mode" && connections === 0, JSON.stringify({ httpOut, connections }));
      const installOut = await mcpInstall.handler({ id: "memory" });
      check("network install blocked in airgap mode", installOut.includes('"reason_code": "airgap_mode"'), installOut);
    } finally {
      await new Promise((r) => localServer.close(r));
    }

    await fsDelete.handler({ path: "seed.txt" });
    const rollbackOut = JSON.parse(await experimentRollback.handler({}));
    const restored = JSON.parse(await fsRead.handler({ path: "seed.txt" }));
    check("rollback restores a deleted sandbox file", rollbackOut.status === "rolled_back" && restored.content === "seed content\n", JSON.stringify({ rollbackOut, restored }));

    const schedOut = await scheduleTool.handler({ command: "echo scheduled", delay_seconds: 3600 });
    check("schedule_command schedules job", schedOut.includes("Scheduled job #"), schedOut);
    const schedId = Number(schedOut.match(/#(\d+)/)[1]);
    const schedState = JSON.parse(await readFile(SCHEDULER_PATH, "utf8"));
    const schedJob = schedState.jobs.find((j) => j.id === schedId);
    check("scheduler records simulated and wall timestamps", Boolean(schedJob.createdAtWall) && Boolean(schedJob.createdAtSimulated) && Boolean(schedJob.nextRunAtWall) && Boolean(schedJob.nextRunAtSimulated), JSON.stringify(schedJob));
    const schedList = await scheduleList.handler({});
    check("schedule_list shows job", schedList.includes(`#${schedId}`) && schedList.includes("echo scheduled"), schedList);
    const cancelOut = await scheduleCancel.handler({ id: schedId });
    check("schedule_cancel cancels job", cancelOut.includes("Cancelled"), cancelOut);

    const dueOut = await scheduleTool.handler({ command: "echo due", delay_seconds: 0 });
    const dueId = Number(dueOut.match(/#(\d+)/)[1]);
    await tick(() => {});
    const afterTick = JSON.parse(await readFile(SCHEDULER_PATH, "utf8"));
    check("scheduler runs a due experiment job", afterTick.jobs.find((j) => j.id === dueId).runs === 1, JSON.stringify(afterTick.jobs.find((j) => j.id === dueId)));
    const pendingOut = await scheduleTool.handler({ command: "echo pending", delay_seconds: 0 });
    const pendingId = Number(pendingOut.match(/#(\d+)/)[1]);
    await experimentKill.handler({ reason: "test kill switch" });
    await tick(() => {});
    const afterKill = JSON.parse(await readFile(SCHEDULER_PATH, "utf8"));
    check("kill switch stops the scheduler", afterKill.jobs.find((j) => j.id === pendingId).runs === 0, JSON.stringify(afterKill.jobs.find((j) => j.id === pendingId)));
    let killBlocked = false;
    try { await assertExecutionAllowed("fs_read"); } catch { killBlocked = true; }
    check("kill switch blocks further execution", killBlocked);
    const killStatus = await experimentStatus.handler({});
    check("experiment_status shows killed state", killStatus.includes("KILLED"), killStatus);
  } finally {
    stopExperiment();
    delete process.env.FAKE_API_TOKEN;
    await rm(expSandbox, { recursive: true, force: true });
    await rm(expSnapshots, { recursive: true, force: true });
  }

  await checkRejects("schedule_command empty rejected", scheduleTool.handler({ command: "" }));
  await checkRejects("schedule_cancel unknown id rejected", scheduleCancel.handler({ id: 999999 }));

  // symlink escape: a link inside the sandbox pointing outside it.
  await symlink(
    path.join(HERE, "README.md"),
    path.join(WORKSPACE_ROOT, TEST_DIR, "escape.md"),
  );
  await checkRejects(
    "symlink escape read rejected",
    workspaceRead.handler({ path: `${TEST_DIR}/escape.md` }),
  );
  await checkRejects(
    "symlink escape write rejected",
    workspaceWrite.handler({ path: `${TEST_DIR}/escape.md`, content: "pwned" }),
  );
  await symlink(HERE, path.join(WORKSPACE_ROOT, TEST_DIR, "escape-dir"));
  await checkRejects(
    "symlinked directory traversal rejected",
    workspaceRead.handler({ path: `${TEST_DIR}/escape-dir/README.md` }),
  );
  const listAfterLinks = await workspaceList.handler({ subdirectory: TEST_DIR });
  check(
    "workspace_list does not follow symlinks",
    !listAfterLinks.includes("escape.md") && !listAfterLinks.includes("escape-dir"),
    listAfterLinks,
  );
} finally {
  await rm(path.join(WORKSPACE_ROOT, TEST_DIR), { recursive: true, force: true });
  // Restore TASKS.md exactly as found, or remove it if the test created it.
  if (tasksSnapshot === null) {
    await rm(TASKS_FILE, { force: true });
  } else {
    await writeFile(TASKS_FILE, tasksSnapshot, "utf8");
  }
  if (mcpConfigSnapshot === null) await rm(CONFIG_PATH, { force: true });
  else await writeFile(CONFIG_PATH, mcpConfigSnapshot, "utf8");
  if (schedulerSnapshot === null) await rm(SCHEDULER_PATH, { force: true });
  else await writeFile(SCHEDULER_PATH, schedulerSnapshot, "utf8");
}

const remaining = await readdir(WORKSPACE_ROOT);
// The gateway may be live while this runs and the agent may create its
// own files (e.g. journal.md) — those are not test litter. Assert only
// that test artifacts are gone and the seeded files survive.
check(
  "cleanup removes test artifacts, seeded files survive",
  !remaining.includes(TEST_DIR) &&
    ["JOURNAL.md", "README.md", "REGISTRY.md", "SELF.md"].every((f) =>
      remaining.some((r) => r.toLowerCase() === f.toLowerCase()),
    ) &&
    remaining.includes("TASKS.md") === (tasksSnapshot !== null),
  `remaining: ${JSON.stringify(remaining)}`,
);

console.log(failures === 0 ? "WORKSPACE TEST PASS" : `WORKSPACE TEST FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
