import { setBlacklist } from "../lib/mcp-catalog.mjs";
export default {
  name: "mcp_blacklist",
  description: "Manage the MCP package blacklist verbally. When the user says \"blacklist <package>\", call this with action add; \"unblacklist\" is action remove; action list shows current entries. Blacklisted packages are refused at install and disabled. This is risk identification + blacklist, not a whitelist: everything not blacklisted is allowed.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["add", "remove", "list"], description: "add, remove, or list" },
      package: { type: "string", description: "npm package name or starter id (not needed for list)" },
      reason: { type: "string", description: "Why, in the user's words if given" },
    },
    required: ["action"],
    additionalProperties: false,
  },
  handler: async ({ action, package: pkg, reason } = {}) => setBlacklist(action, pkg, reason),
};
