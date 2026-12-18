import {
  MAX_FILE_BYTES,
  MAX_WRITE_BYTES,
  appendWorkspaceFile,
} from "../lib/workspace-sandbox.mjs";

export default {
  name: "workspace_append",
  description:
    "Append text to a markdown or text file in your persistent private " +
    "workspace by relative path, e.g. \"journal.md\". The file and its parent " +
    "directories are created if they do not exist yet. The workspace survives " +
    "session restarts, so use this to journal findings frequently between " +
    "other work without rewriting the whole file. Each append is capped at " +
    `${MAX_WRITE_BYTES} bytes and a file may grow to at most ${MAX_FILE_BYTES} ` +
    "bytes; start a new file after that. Only .md and .txt files inside the " +
    "workspace can be appended — no absolute paths, no \"..\", no hidden files.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Relative path of the .md or .txt file, e.g. \"journal.md\" or \"notes/log.md\".",
      },
      content: {
        type: "string",
        description: "Text to add to the end of the file. Include your own trailing newline if you want one.",
      },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  handler: async ({ path, content } = {}) => appendWorkspaceFile(path, content),
};
