import { catalogText } from "../lib/mcp-catalog.mjs";
export default {
  name: "mcp_catalog",
  description: "List downstream MCP servers: curated starters (memory, sequential-thinking, filesystem) plus anything already acquired, with installed/enabled state. The catalog is open — any npm MCP package can be installed by name. Risk identification + blacklist, not a whitelist. Read-only.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => catalogText(),
};
