import { MAX_WRITE_BYTES, writeWorkspaceFile } from "../lib/workspace-sandbox.mjs";

export default {
  name: "workspace_write",
  description:
    "Create or overwrite a markdown or text file in your persistent private " +
    "workspace by relative path, e.g. \"notes/tool-registry.md\". Parent " +
    "directories are created for you. The file survives session restarts, so " +
    "use this for your knowledge base, tool-registry notes, hypotheses, and " +
    "experiment results. Overwriting replaces the whole file — to add to a " +
    "file instead, use workspace_append. Content is capped at " +
    `${MAX_WRITE_BYTES} bytes per call. Only .md and .txt files inside the ` +
    "workspace can be written — no absolute paths, no \"..\", no hidden files. " +
    "There is no delete tool.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Relative path of the .md or .txt file, e.g. \"journal.md\" or \"notes/registry.md\".",
      },
      content: {
        type: "string",
        description: "The full text to write. Replaces any existing content of the file.",
      },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  handler: async ({ path, content } = {}) => writeWorkspaceFile(path, content),
};
