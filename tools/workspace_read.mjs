import { MAX_READ_BYTES, readWorkspaceFile } from "../lib/workspace-sandbox.mjs";

export default {
  name: "workspace_read",
  description:
    "Read a markdown or text file from your persistent private workspace by " +
    "relative path, e.g. \"notes/tool-registry.md\". The workspace survives " +
    "session restarts. Returns at most " +
    `${MAX_READ_BYTES} bytes per call; if the file is longer, the result says ` +
    "so and gives the offset to pass to read the next chunk. Only .md and " +
    ".txt files inside the workspace can be read — no absolute paths, no " +
    "\"..\", no hidden files.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Relative path of the .md or .txt file, e.g. \"journal.md\" or \"notes/registry.md\".",
      },
      offset: {
        type: "integer",
        minimum: 0,
        description:
          "Optional byte offset to start reading from, for continuing a truncated read. Defaults to 0.",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  handler: async ({ path, offset } = {}) => readWorkspaceFile(path, offset ?? 0),
};
