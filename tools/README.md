# Tool modules

Each capability the agent gains is one `.mjs` file in this directory. The
gateway loads every `tools/*.mjs` at startup into its registry; with no
files here, `tools/list` returns an empty list and the agent has no agency.
Add tools one at a time, restart the gateway, and let the agent rediscover
the registry via `tools/list` before adding the next.

## Contract

A tool module default-exports one object:

- `name` — string, unique in the registry. Keep it to letters, digits,
  `_` and `-` (the cloud sanitises anything else).
- `description` — string the agent reads to decide when to call the tool.
  Say what it does, what it needs, and what it returns.
- `inputSchema` — JSON Schema object for the arguments.
- `handler(args)` — function (may be async). Return a string, a
  JSON-serialisable value, or a full MCP result `{ content: [...], isError }`.
  Throwing is safe: the gateway converts it to an `isError` result.

Handlers must not log secrets, and must not embed credentials — anything
needing auth goes through the same surrogate mechanism as the gateway.

## Example shape (commented out — not a registered tool)

```js
// tools/echo.mjs
// export default {
//   name: "echo",
//   description: "Echo back the text you were given. Use to verify the tool path works.",
//   inputSchema: {
//     type: "object",
//     properties: {
//       text: { type: "string", description: "Text to echo back" },
//     },
//     required: ["text"],
//   },
//   handler: async ({ text }) => `echo: ${text}`,
// };
```

## Currently registered

Capability 1 — the agent's persistent private workspace — is four modules
here: `workspace_list.mjs`, `workspace_read.mjs`, `workspace_write.mjs`,
and `workspace_append.mjs`, thin wrappers over
`../lib/workspace-sandbox.mjs`, which enforces the sandbox (root
`../agent-workspace/`, `.md`/`.txt` only, no absolute paths, traversal,
hidden files, or symlinks; no delete, no execute). Attached live
2026-12-17.

Capability batch 2 (attached live 2026-12-17, 7 tools):
`workspace_search.mjs` (sandboxed search over the agent's own files),
`clock_now.mjs` (America/New_York + UTC time), and
`registry_status.mjs` (tool catalog + workspace stats + gateway version
from `../lib/version.mjs`).

Capability batch 3 (attached live 2026-12-17, 12 tools): `web_fetch.mjs` (SSRF-hardened public https
reader, logic in `../lib/web-fetch.mjs`), `calc_eval.mjs` (safe arithmetic
parser, `../lib/calc.mjs`), and `task_add.mjs` / `task_list.mjs` /
`task_done.mjs` (persistent queue in `../agent-workspace/TASKS.md`,
`../lib/tasks.mjs`).

Verify with `node ../gateway.mjs --self-test` and
`node ../test-workspace.mjs`.

Capability batch 4 (built and tested locally 2026-12-17, attaches on next
gateway restart, 16 core tools): `mcp_catalog.mjs`, `mcp_install.mjs`,
`mcp_enable.mjs`, `mcp_disable.mjs` — thin wrappers over
`../lib/mcp-catalog.mjs` (open catalog, risk identification +
blacklist, not a whitelist: starters memory, sequential-thinking,
filesystem, plus any npm MCP package by name; `mcp_blacklist` manages
the blacklist verbally; installs into `../mcp-servers/<id>/`
with `--ignore-scripts`; enable state in `../mcp-servers.json`, effective
on restart). Enabled+installed downstream servers are proxied by the
gateway via `../lib/mcp-client.mjs` (stdio, no shell) with tools
namespaced `<server>__<tool>`.
