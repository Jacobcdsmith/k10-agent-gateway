import { rm } from "node:fs/promises";
import path from "node:path";
import { resolveSandboxPath } from "../lib/experiment.mjs";

export default {
  name: "fs_delete",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. Delete a file or directory inside the verified experiment " +
    "sandbox. Relative paths resolve against the sandbox root; absolute paths " +
    "outside it, traversal, symlink/junction escapes, and the sandbox root " +
    "itself are rejected. Directories require recursive=true. Deletions are " +
    "reversible via experiment_rollback while the snapshot exists.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path inside the experiment sandbox." },
      recursive: { type: "boolean", description: "Required to delete a directory tree." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  handler: async ({ path: p, recursive = false } = {}) => {
    const target = await resolveSandboxPath(p);
    const root = await resolveSandboxPath(".");
    if (target === root) throw new Error("refusing to delete the experiment sandbox root");
    await rm(target, { recursive: Boolean(recursive), force: false });
    return `Deleted ${target}`;
  },
};
