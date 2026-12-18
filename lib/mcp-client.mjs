// Minimal stdio MCP client: spawn a downstream MCP server (no shell),
// speak newline-delimited JSON-RPC 2.0, initialize handshake, tools/list,
// tools/call with timeout, clean shutdown. Stderr is captured capped and
// never forwarded to stdout (which would corrupt the gateway's own log
// stream discipline / the downstream protocol channel).

import { spawn } from "node:child_process";

const STDERR_CAP = 8 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

export class McpStdioClient {
  constructor({ command, args = [], env = {}, cwd, timeoutMs = DEFAULT_TIMEOUT_MS, name = "downstream" }) {
    if (!command || typeof command !== "string") throw new Error("mcp-client: command required");
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.name = name;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderrTail = "";
    this.serverInfo = null;
    this.closed = false;
  }

  async start() {
    if (this.proc) throw new Error(`mcp-client ${this.name}: already started`);
    this.proc = spawn(this.command, this.args, {
      shell: false,
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => this.#onData(chunk));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_CAP);
    });
    this.proc.on("error", (err) => this.#failAll(err));
    this.proc.on("exit", (code, signal) => {
      this.closed = true;
      this.#failAll(new Error(`mcp server "${this.name}" exited (code ${code}, signal ${signal})`));
    });

    const init = await this.#request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "agent-gateway", version: "0.9.0" },
    });
    this.serverInfo = init?.serverInfo || null;
    this.#notify("notifications/initialized", {});
    return init;
  }

  async listTools() {
    const res = await this.#request("tools/list", {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name, args = {}) {
    return this.#request("tools/call", { name, arguments: args || {} });
  }

  async close() {
    if (!this.proc || this.closed) return;
    const proc = this.proc;
    this.closed = true;
    this.#failAll(new Error(`mcp client "${this.name}" closed`));
    try { proc.stdin.end(); } catch { /* already gone */ }
    const exited = new Promise((r) => proc.once("exit", r));
    const grace = new Promise((r) => setTimeout(r, 2_000));
    proc.kill("SIGTERM");
    await Promise.race([exited, grace]);
    if (proc.exitCode === null && !proc.killed) proc.kill("SIGKILL");
    this.proc = null;
  }

  #onData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || `JSON-RPC error ${msg.error.code}`));
        else resolve(msg.result);
      } else if (typeof msg.method === "string" && msg.id !== undefined && msg.id !== null) {
        // Server-initiated request (sampling/roots/etc.): not supported.
        this.#send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not supported by gateway" } });
      }
      // Notifications: ignore.
    }
  }

  #send(obj) {
    if (!this.proc || this.closed) throw new Error(`mcp server "${this.name}" is not running`);
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  #notify(method, params) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  #request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`mcp server "${this.name}" timed out on ${method} after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.#send({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  #failAll(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }
}
