import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { resolveSandboxPath } from "../lib/experiment.mjs";

const MAX_ENTRIES = 1000;

export default {
  name: "fs_list",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. List a directory inside the verified experiment sandbox. " +
    "Relative paths resolve against the sandbox root; absolute paths outside " +
    "it, traversal, and symlink/junction escapes are rejected. Optional " +
    "recursion depth (max 10), capped at 1000 entries.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory inside the sandbox (default sandbox root)." },
      depth: { type: "integer", minimum: 0, maximum: 10, description: "Recursion depth (default 1)." },
    },
    required: [],
    additionalProperties: false,
  },
  handler: async ({ path: p = ".", depth = 1 } = {}) => {
    const root = await resolveSandboxPath(p);
    const maxDepth = Math.min(Math.max(Number(depth) || 0, 0), 10);
    const entries = [];
    async function walk(dir, level) {
      if (entries.length >= MAX_ENTRIES) return;
      let items;
      try { items = await readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const item of items) {
        if (entries.length >= MAX_ENTRIES) return;
        const full = path.join(dir, item.name);
        let size = 0;
        try { size = (await stat(full)).size; } catch { /* unreadable */ }
        entries.push({ path: full, name: item.name, type: item.isDirectory() ? "dir" : "file", size });
        if (item.isDirectory() && level < maxDepth) await walk(full, level + 1);
      }
    }
    await walk(root, 0);
    return JSON.stringify({ path: root, count: entries.length, truncated: entries.length >= MAX_ENTRIES, entries }, null, 2);
  },
};
