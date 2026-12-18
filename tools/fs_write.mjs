import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveSandboxPath } from "../lib/experiment.mjs";

const MAX_CONTENT_CHARS = 2 * 1024 * 1024;

export default {
  name: "fs_write",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. Write or append inside the verified experiment sandbox. " +
    "Relative paths resolve against the sandbox root; absolute paths outside " +
    "it, traversal, and symlink/junction escapes are rejected. Creates parent " +
    "directories. Content capped at 2 MB per call. Snapshot rollback is available.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path inside the experiment sandbox." },
      content: { type: "string", description: "Content to write." },
      append: { type: "boolean", description: "Append instead of overwrite (default false)." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  handler: async ({ path: p, content, append = false } = {}) => {
    if (typeof content !== "string") throw new Error("content must be a string");
    if (content.length > MAX_CONTENT_CHARS) throw new Error("content exceeds 2 MB limit");
    const target = await resolveSandboxPath(p);
    await mkdir(path.dirname(target), { recursive: true });
    if (append) await appendFile(target, content, "utf8");
    else await writeFile(target, content, "utf8");
    return `${append ? "Appended" : "Wrote"} ${Buffer.byteLength(content, "utf8")} bytes to ${target}`;
  },
};
