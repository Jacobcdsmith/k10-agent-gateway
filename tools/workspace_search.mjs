import { MAX_SEARCH_MATCHES, searchWorkspace } from "../lib/workspace-sandbox.mjs";

export default {
  name: "workspace_search",
  description:
    "Search your persistent private workspace for a word or phrase. " +
    "Case-insensitive substring search across your .md and .txt files; " +
    "returns matching file paths with line numbers and short excerpts, " +
    `at most ${MAX_SEARCH_MATCHES} matches. Use it to find what you wrote ` +
    "before instead of reading files one by one. Optionally limit the " +
    "search to a subdirectory. Only files inside your workspace are " +
    "searched — nothing outside it is reachable.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description: "Word or phrase to search for, e.g. \"investor demo\".",
      },
      subdirectory: {
        type: "string",
        description:
          "Optional relative subdirectory to search, e.g. \"notes\". Omit to search the whole workspace.",
      },
      max_matches: {
        type: "integer",
        minimum: 1,
        maximum: MAX_SEARCH_MATCHES,
        description: `Optional cap on matches returned (default and maximum ${MAX_SEARCH_MATCHES}).`,
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
  handler: async ({ query, subdirectory, max_matches } = {}) =>
    searchWorkspace(query, { subdirectory, maxMatches: max_matches }),
};
