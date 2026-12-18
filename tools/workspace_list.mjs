import { listWorkspace } from "../lib/workspace-sandbox.mjs";

export default {
  name: "workspace_list",
  description:
    "List the files in your persistent private workspace: relative paths, sizes, " +
    "and modified times. This workspace survives session restarts, so anything " +
    "you have written there is still there. Optionally pass a subdirectory to " +
    "list only that part. Only .md and .txt files exist in the workspace; " +
    "hidden files and anything outside the workspace are not accessible.",
  inputSchema: {
    type: "object",
    properties: {
      subdirectory: {
        type: "string",
        description:
          "Optional relative subdirectory to list, e.g. \"notes\". Omit to list the whole workspace.",
      },
    },
    additionalProperties: false,
  },
  handler: async ({ subdirectory } = {}) => listWorkspace(subdirectory),
};
