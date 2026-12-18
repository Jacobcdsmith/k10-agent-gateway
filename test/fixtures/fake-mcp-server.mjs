#!/usr/bin/env node
// Fake downstream MCP server used by test-workspace.mjs to prove the stdio
// proxy path without installing any real npm package. Newline JSON-RPC.

import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp", version: "0.0.0" },
      },
    });
  } else if (method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo text back prefixed with echo:",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
            },
          },
        ],
      },
    });
  } else if (method === "tools/call") {
    const name = params?.name;
    if (name === "echo") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `echo:${params?.arguments?.text ?? ""}` }],
          isError: false,
        },
      });
    } else {
      send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } });
    }
  } else if (method && method.startsWith("notifications/")) {
    // ignore
  } else if (id !== undefined && id !== null) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
