#!/usr/bin/env node
// agent-gateway — standalone MCP tool-provider gateway.
//
// Dials out over WebSocket to wss://api.xiaozhi.me/mcp/ and acts as the MCP
// server for a detached voice agent. The cloud sends JSON-RPC 2.0 requests
// (initialize, ping, tools/list, tools/call); this gateway only answers.
//
// The registry started empty and grows one deliberately implemented
// capability at a time. Capability 1: the agent's persistent private
// workspace (workspace_list/read/write/append, sandboxed to
// agent-workspace/), attached live 2026-12-17 (initialize + tools/list
// verified). Batch 2 (workspace_search, clock_now, registry_status)
// attached live 2026-12-17 (7 tools). Batch 3 (web_fetch, calc_eval,
// task_add/list/done) attached live 2026-12-17 (12 tools, verified by
// agent tool calls). Batch 4 (MCP acquisition: mcp_catalog/install/
// enable/disable + stdio proxying of downstream servers (open catalog,
// risk identification + blacklist) as
// <server>__<tool>) is built and tested locally; it attaches on the
// next gateway restart.
// The agent gets no agency beyond the tools registered here, and only
// once the gateway connects and the agent rediscovers tools via tools/list.
//
// Credential rule: no token lives in this code, in files, in env vars, or in
// logs. At runtime the gateway asks Muse's authd unix socket for a surrogate
// credential and puts that surrogate in the `token` query parameter; the
// egress layer swaps in the real credential on the approved request. If no
// surrogate is available the gateway exits with a clear message.

import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";

import { GATEWAY_VERSION } from "./lib/version.mjs";
import { loadProxiedTools } from "./lib/mcp-catalog.mjs";
import { startScheduler } from "./lib/scheduler.mjs";
import {
  assertExecutionAllowed,
  consumeIteration,
  contextBlock,
  getExperiment,
  isExperimentActive,
  resolveExperimentConfig,
  startExperiment,
} from "./lib/experiment.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOLS_DIR = path.join(HERE, "tools");
const ENDPOINT = "wss://api.xiaozhi.me/mcp/";
const CREDENTIAL_NAME = "custom.xiaozhi-mcp";
const AUTHD_SOCKET = process.env.JARVIS_AUTHD_SOCK || "/run/hatch/auth/authd.sock";
const SERVER_INFO = { name: "agent-gateway", version: GATEWAY_VERSION };
const DEFAULT_PROTOCOL = "2024-11-05";
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

function log(level, msg, fields = {}) {
  const line = { ts: new Date().toISOString(), level, msg, ...fields };
  console.log(JSON.stringify(line));
}

// ---------------------------------------------------------------- registry

async function loadRegistry({ experiment = false, experimentNetwork = false } = {}) {
  const registry = new Map();
  let entries = [];
  try {
    entries = await readdir(TOOLS_DIR);
  } catch {
    return registry; // no tools/ dir -> empty registry, by design
  }
  for (const file of entries.sort()) {
    if (!file.endsWith(".mjs")) continue;
    const mod = await import(pathToFileURL(path.join(TOOLS_DIR, file)).href);
    const tool = mod.default;
    if (
      !tool ||
      typeof tool.name !== "string" ||
      typeof tool.description !== "string" ||
      typeof tool.handler !== "function" ||
      typeof tool.inputSchema !== "object" ||
      tool.inputSchema === null
    ) {
      throw new Error(
        `tools/${file}: default export must be {name, description, inputSchema, handler(args)}`,
      );
    }
    // Powerful tools are unregistered unless experiment mode is on; network
    // tools additionally need --experiment-network. Registration, not a
    // hidden or call-time-disabled tool.
    if (tool.experimentOnly && !experiment) continue;
    if (tool.requiresExperimentNetwork && !experimentNetwork) continue;
    if (registry.has(tool.name)) {
      throw new Error(`tools/${file}: duplicate tool name "${tool.name}"`);
    }
    registry.set(tool.name, tool);
  }
  return registry;
}

// ------------------------------------------------------------ message core

// Every tool result in experiment mode carries a structured context block so
// the model never has to guess session, sandbox, budget, or isolation state.
async function withExperimentContext(value) {
  const ctx = await contextBlock();
  if (!ctx) return value;
  const block = {
    type: "text",
    text: JSON.stringify({ experiment_context: ctx }, null, 2),
  };
  if (value && Array.isArray(value.content)) {
    return { ...value, content: [...value.content, block] };
  }
  return { content: [block], isError: false };
}

// Pure JSON-RPC handler: takes a parsed message, returns a response object
// or null when no reply is due (notifications). Kept transport-free so the
// self-test can exercise it in-process.
async function handleMessage(msg, registry) {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
    return null;
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  const result = (value) => ({ jsonrpc: "2.0", id, result: value });
  const error = (code, message) => ({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });

  if (method.startsWith("notifications/")) return null;

  switch (method) {
    case "initialize": {
      const requested =
        params && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : DEFAULT_PROTOCOL;
      log("info", "initialize", { protocolVersion: requested });
      return result({
        protocolVersion: requested,
        capabilities: { tools: { listChanged: true } },
        serverInfo: SERVER_INFO,
      });
    }
    case "ping":
      return result({});
    case "tools/list": {
      const tools = [...registry.values()].map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      log("info", "tools/list", { count: tools.length });
      return result({ tools });
    }
    case "tools/call": {
      const name = params && typeof params.name === "string" ? params.name : "";
      const tool = registry.get(name);
      if (!tool) {
        log("warn", "tools/call unknown tool", { tool: name });
        return error(-32602, `Unknown tool: ${name || "(missing name)"}`);
      }
      const controlTools = new Set([
        "experiment_status",
        "experiment_rollback",
        "experiment_kill",
        "experiment_preflight",
      ]);
      if (isExperimentActive() && !controlTools.has(name)) {
        try {
          await assertExecutionAllowed(name);
        } catch (err) {
          log("warn", "tools/call blocked", { tool: name, reason: err.message });
          return result(
            await withExperimentContext({
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ status: "blocked", reason_code: err.message }, null, 2),
                },
              ],
              isError: true,
            }),
          );
        }
        consumeIteration();
      }
      // Log the tool name only — never arguments, which may carry secrets.
      log("info", "tools/call", { tool: name });
      try {
        const out = await tool.handler((params && params.arguments) || {});
        if (out && Array.isArray(out.content)) return result(await withExperimentContext(out));
        const text =
          typeof out === "string" ? out : JSON.stringify(out ?? null);
        return result(await withExperimentContext({ content: [{ type: "text", text }], isError: false }));
      } catch (err) {
        log("error", "tool handler threw", { tool: name });
        return result(
          await withExperimentContext({
            content: [
              {
                type: "text",
                text: `Tool "${name}" failed: ${err?.message || "unknown error"}`,
              },
            ],
            isError: true,
          }),
        );
      }
    }
    default:
      if (isNotification) return null;
      log("warn", "unknown method", { method });
      return error(-32601, `Method not found: ${method}`);
  }
}

// -------------------------------------------------------------- credential

function fetchSurrogate() {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ name: CREDENTIAL_NAME });
    const req = http.request(
      {
        socketPath: AUTHD_SOCKET,
        path: "/v1/credentials/surrogate",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
        timeout: 5_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode !== 200) {
            reject(new Error(`authd returned HTTP ${res.statusCode}`));
            return;
          }
          try {
            const payload = JSON.parse(text);
            const entry = (payload.credentials || []).find(
              (e) => e.name === "access_token",
            );
            const surrogate = entry && String(entry.surrogate || "").trim();
            if (!surrogate || !surrogate.startsWith("hsurr:")) {
              reject(new Error("authd returned no usable surrogate"));
              return;
            }
            resolve(surrogate);
          } catch {
            reject(new Error("authd response was not valid JSON"));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("authd request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

// --------------------------------------------------------------- transport

// Minimal WebSocket client over the egress proxy. Node's global WebSocket
// does not complete wss:// upgrades through this proxy (verified 2026-12-17
// against two public echo servers, both closed 1006), so the gateway does
// CONNECT + TLS + HTTP upgrade itself, then speaks RFC 6455 frames. The
// surrogate rides in the token query parameter of the upgrade request; the
// egress layer swaps in the real credential for api.xiaozhi.me.

function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload));
  const mask = randomBytes(4);
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | data.length;
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  header[0] = 0x80 | opcode;
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

function connectOnce(registry, surrogate) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (reason) => {
      if (!settled) {
        settled = true;
        resolve(reason);
      }
    };
    // Proxy only when the environment provides one (cloud VM egress).
    // On the host machine there is no proxy: connect directly, or DNS
    // fails on the cloud-only proxy hostname (ENOTFOUND, 2026-12-17).
    const proxyEnv = process.env.https_proxy || process.env.HTTPS_PROXY || "";
    const proxyUrl = proxyEnv ? new URL(proxyEnv) : null;
    const targetHost = "api.xiaozhi.me";
    if (!proxyUrl) {
      const secure = tls.connect({ host: targetHost, port: 443, servername: targetHost }, () =>
        upgrade(secure, Buffer.alloc(0)),
      );
      secure.setTimeout(20_000, () => {
        log("warn", "connect timeout");
        secure.destroy();
        done("timeout");
      });
      secure.on("error", (err) => {
        log("warn", "socket error", { code: err.code || "unknown" });
        done("error");
      });
      return;
    }
    const socket = net.connect(Number(proxyUrl.port || 3128), proxyUrl.hostname);
    socket.setTimeout(20_000, () => {
      log("warn", "connect timeout");
      socket.destroy();
      done("timeout");
    });
    socket.on("error", (err) => {
      log("warn", "socket error", { code: err.code || "unknown" });
      done("error");
    });
    socket.on("connect", () => {
      const auth = proxyUrl.username
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password || "")}`,
          ).toString("base64")}\r\n`
        : "";
      socket.write(
        `CONNECT ${targetHost}:443 HTTP/1.1\r\nHost: ${targetHost}:443\r\n${auth}Connection: close\r\n\r\n`,
      );
      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx === -1) return;
        socket.removeListener("data", onData);
        const statusLine = buf.slice(0, idx).toString("latin1").split("\r\n")[0];
        if (!/ 200 /.test(statusLine)) {
          log("warn", "proxy CONNECT refused", { status: statusLine.slice(0, 60) });
          socket.destroy();
          done("proxy-refused");
          return;
        }
        const rest = buf.slice(idx + 4);
        const secure = tls.connect(
          { socket, servername: targetHost },
          () => upgrade(secure, rest),
        );
        secure.on("error", (err) => {
          log("warn", "tls error", { code: err.code || "unknown" });
          done("error");
        });
      };
      socket.on("data", onData);
    });

    function upgrade(secure, rest) {
      const key = randomBytes(16).toString("base64");
      // Surrogate as-is (hsurr:...); never log this request line.
      secure.write(
        `GET /mcp/?token=${surrogate} HTTP/1.1\r\n` +
          `Host: ${targetHost}\r\n` +
          "Connection: Upgrade\r\nUpgrade: websocket\r\n" +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n` +
          "User-Agent: agent-gateway/0.3\r\n\r\n",
      );
      let buf = rest && rest.length ? Buffer.from(rest) : Buffer.alloc(0);
      let upgraded = false;
      let fragments = [];
      const send = (opcode, payload) => {
        if (!secure.destroyed) secure.write(encodeFrame(opcode, payload));
      };
      const onData = async (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const idx = buf.indexOf("\r\n\r\n");
          if (idx === -1) return;
          const head = buf.slice(0, idx).toString("latin1");
          const statusLine = head.split("\r\n")[0];
          if (!/ 101 /.test(statusLine)) {
            log("warn", "upgrade refused", { status: statusLine.slice(0, 60) });
            secure.destroy();
            done("upgrade-refused");
            return;
          }
          upgraded = true;
          secure.setTimeout(0);
          log("info", "connected", { host: targetHost, tools: registry.size });
          buf = buf.slice(idx + 4);
        }
        // Parse frames.
        for (;;) {
          if (buf.length < 2) return;
          const fin = (buf[0] & 0x80) !== 0;
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < off + 2) return;
            len = buf.readUInt16BE(off);
            off += 2;
          } else if (len === 127) {
            if (buf.length < off + 8) return;
            len = Number(buf.readBigUInt64BE(off));
            off += 8;
          }
          let maskKey = null;
          if (masked) {
            if (buf.length < off + 4) return;
            maskKey = buf.slice(off, off + 4);
            off += 4;
          }
          if (buf.length < off + len) return;
          let payload = Buffer.from(buf.slice(off, off + len));
          buf = buf.slice(off + len);
          if (maskKey) {
            for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
          }
          if (opcode === 0x9) {
            send(0xa, payload); // pong
          } else if (opcode === 0x8) {
            log("warn", "websocket closed by server");
            secure.destroy();
            done("close");
            return;
          } else if (opcode === 0x1 || opcode === 0x0) {
            fragments.push(payload);
            if (!fin) continue;
            const text = Buffer.concat(fragments).toString("utf8");
            fragments = [];
            let msg;
            try {
              msg = JSON.parse(text);
            } catch {
              log("warn", "unparseable message dropped");
              continue;
            }
            const reply = await handleMessage(msg, registry);
            if (reply) send(0x1, JSON.stringify(reply));
          }
        }
      };
      secure.on("data", onData);
      secure.on("close", () => done("close"));
      if (buf.length) onData(Buffer.alloc(0));
    }
  });
}

async function readTokenFromStdin() {
  // Transient mode (--token-stdin): the operator pipes an endpoint URL or a
  // bare token on stdin. It is held in memory only — never logged, never
  // written to a file or env var — and dies with the process.
  // Read the first line only, not EOF: a piped URL ends with a newline,
  // and an interactive paste should not need Ctrl+Z/Ctrl+D to proceed.
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.includes("\n")) break;
  }
  input = input.split("\n")[0].trim();
  if (!input) throw new Error("no token received on stdin");
  try {
    const parsed = new URL(input);
    const token = parsed.searchParams.get("token");
    if (token) return token;
  } catch {
    // Not a URL — treat the whole input as the bare token.
  }
  return input;
}

async function runGateway() {
  const experimentConfig = resolveExperimentConfig(process.argv, process.env);
  if (experimentConfig.enabled) {
    if (experimentConfig.error) {
      log("error", "experiment startup refused", { reason: experimentConfig.error });
      console.error(`Experiment mode refused: ${experimentConfig.error}`);
      process.exit(1);
    }
    try {
      const session = await startExperiment(experimentConfig);
      log("info", "experiment session started", {
        session_id: session.sessionId,
        sandbox_root: session.sandboxRoot,
        network: session.networkLabel,
        snapshot_id: session.snapshotId,
        iteration_budget: session.iterationBudget,
        max_runtime_ms: session.maxRuntimeMs,
      });
    } catch (err) {
      log("error", "experiment startup refused", { reason: err.message });
      console.error(`Experiment mode refused: ${err.message}`);
      process.exit(1);
    }
  }

  const registry = await loadRegistry({
    experiment: experimentConfig.enabled,
    experimentNetwork: experimentConfig.networkEnabled,
  });
  // Batch 4: attach enabled+installed downstream MCP servers. A failing
  // downstream is logged and skipped inside loadProxiedTools; the core
  // registry always comes up.
  try {
    const { tools: proxied } = await loadProxiedTools(log);
    for (const tool of proxied) {
      if (registry.has(tool.name)) {
        log("warn", "proxied tool name collision, skipping", { tool: tool.name });
        continue;
      }
      registry.set(tool.name, tool);
    }
  } catch (err) {
    log("error", "downstream MCP load failed, continuing core-only", { reason: err.message });
  }
  log("info", "registry loaded", {
    tools: [...registry.keys()],
    ...(experimentConfig.enabled
      ? {
          mode: "experiment",
          session_id: getExperiment()?.sessionId,
          sandbox_root: getExperiment()?.sandboxRoot,
          network: getExperiment()?.networkLabel,
        }
      : { mode: "normal" }),
  });
  startScheduler(log);

  let surrogate;
  try {
    surrogate = process.argv.includes("--token-stdin")
      ? await readTokenFromStdin()
      : await fetchSurrogate();
  } catch (err) {
    log("error", "no credential surrogate available", { reason: err.message });
    console.error(
      `Secure credential setup is still needed: no surrogate for "${CREDENTIAL_NAME}" ` +
        `from authd (${AUTHD_SOCKET}). Register the credential through Muse's secure ` +
        `entry flow, then start the gateway again. No connection was attempted.`,
    );
    process.exit(1);
  }

  let backoff = BACKOFF_MIN_MS;
  for (;;) {
    const started = Date.now();
    await connectOnce(registry, surrogate);
    // A connection that stayed up a while resets the backoff.
    if (Date.now() - started > 30_000) backoff = BACKOFF_MIN_MS;
    log("info", "reconnecting", { delayMs: backoff });
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }
}

// --------------------------------------------------------------- self-test

async function selfTest() {
  const registry = await loadRegistry();
  const experimentRegistry = await loadRegistry({ experiment: true, experimentNetwork: false });
  const experimentNetworkRegistry = await loadRegistry({ experiment: true, experimentNetwork: true });
  let failures = 0;
  const check = (label, ok) => {
    console.log(`${ok ? "PASS" : "FAIL"} ${label}`);
    if (!ok) failures++;
  };

  const init = await handleMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "mock", version: "0" } },
    },
    registry,
  );
  check("initialize echoes protocolVersion", init?.result?.protocolVersion === "2024-11-05");
  check(
    "initialize advertises tools capability",
    init?.result?.capabilities?.tools?.listChanged === true,
  );
  check("initialize serverInfo", init?.result?.serverInfo?.name === "agent-gateway");

  const note = await handleMessage(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    registry,
  );
  check("notification gets no reply", note === null);

  const ping = await handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" }, registry);
  check("ping returns empty result", ping?.id === 2 && JSON.stringify(ping.result) === "{}");

  const list = await handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" }, registry);
  check("tools/list returns an array", Array.isArray(list?.result?.tools));
  check(
    `tools/list matches registry (${registry.size} tool(s))`,
    list?.result?.tools?.length === registry.size,
  );
  if (registry.size === 0) {
    check("registry starts empty (detached agent, no agency)", list.result.tools.length === 0);
  }
  const expectedTools = [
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
  const listedNames = list.result.tools.map((t) => t.name);
  check(
    `tools/list shows the ${expectedTools.length} normal-mode tools`,
    expectedTools.every((name) => listedNames.includes(name)),
  );
  check(
    "any extra tools are namespaced downstream MCP tools (<server>__<tool>)",
    listedNames
      .filter((name) => !expectedTools.includes(name))
      .every((name) => /^[^_]+__/.test(name)),
  );
  const powerful = [
    "shell_exec", "fs_read", "fs_write", "fs_list", "fs_delete",
    "http_request", "schedule_command", "schedule_list", "schedule_cancel",
    "experiment_status", "experiment_rollback", "experiment_kill", "experiment_preflight",
  ];
  check(
    "without --experiment, powerful tools are unregistered (not call-time disabled)",
    powerful.every((name) => !listedNames.includes(name)),
  );
  const expNames = [...experimentRegistry.keys()];
  check(
    "with --experiment (air-gap), powerful tools are registered",
    powerful.filter((n) => n !== "http_request").every((n) => expNames.includes(n)),
  );
  check(
    "with --experiment but without --experiment-network, http_request is absent",
    !expNames.includes("http_request"),
  );
  check(
    "with --experiment-network, http_request is registered",
    experimentNetworkRegistry.has("http_request"),
  );
  const missingSandbox = resolveExperimentConfig(["--experiment"], {});
  check("experiment startup fails closed without a sandbox root", Boolean(missingSandbox.error));
  let refusedMissing = false;
  try {
    await startExperiment({
      enabled: true,
      sandboxRoot: path.join(HERE, "__missing_experiment_sandbox__"),
      networkEnabled: false,
    });
  } catch {
    refusedMissing = true;
  }
  check("experiment startup fails closed when the sandbox path does not exist", refusedMissing);

  const unknown = await handleMessage(
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "does_not_exist", arguments: {} } },
    registry,
  );
  check("tools/call unknown tool -> JSON-RPC error", typeof unknown?.error?.code === "number");

  const badMethod = await handleMessage(
    { jsonrpc: "2.0", id: 5, method: "bogus/method" },
    registry,
  );
  check("unknown method -> -32601", badMethod?.error?.code === -32601);

  console.log(failures === 0 ? "SELF-TEST PASS" : `SELF-TEST FAIL (${failures})`);
  process.exit(failures === 0 ? 0 : 1);
}

// -------------------------------------------------------------------- main

if (process.argv.includes("--self-test")) {
  await selfTest();
} else {
  await runGateway();
}
