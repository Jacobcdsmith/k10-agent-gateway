import { readFile, stat } from "node:fs/promises";
import { resolveSandboxPath } from "../lib/experiment.mjs";

const DEFAULT_MAX_BYTES = 64 * 1024;
const HARD_MAX_BYTES = 1024 * 1024;

export default {
  name: "fs_read",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. Read a file inside the verified experiment sandbox. " +
    "Relative paths resolve against the sandbox root; absolute paths outside " +
    "it, traversal, and symlink/junction escapes are rejected. Returns UTF-8 " +
    "text, at most 1 MB per call; use offset to continue.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path inside the experiment sandbox." },
      offset: { type: "integer", minimum: 0, description: "Byte offset to start reading from (default 0)." },
      max_bytes: { type: "integer", minimum: 1, maximum: HARD_MAX_BYTES, description: "Max bytes to return." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  handler: async ({ path: p, offset = 0, max_bytes } = {}) => {
    const target = await resolveSandboxPath(p);
    const info = await stat(target);
    if (!info.isFile()) throw new Error(`not a regular file: ${p}`);
    const limit = Math.min(Number(max_bytes) || DEFAULT_MAX_BYTES, HARD_MAX_BYTES);
    const start = Math.max(0, Number(offset) || 0);
    const buf = await readFile(target);
    const slice = buf.subarray(start, start + limit);
    const truncated = start + slice.length < buf.length;
    return JSON.stringify(
      {
        path: target,
        size: buf.length,
        offset: start,
        truncated,
        ...(truncated ? { next_offset: start + slice.length } : {}),
        content: slice.toString("utf8"),
      },
      null,
      2,
    );
  },
};
