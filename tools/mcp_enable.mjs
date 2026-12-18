import { setEnabled } from "../lib/mcp-catalog.mjs";
export default {
  name: "mcp_enable",
  description: "Enable an installed MCP server by id. Takes effect on gateway restart, when its tools appear namespaced as <id>__<tool>. Install first with mcp_install.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Server id from mcp_catalog" } }, required: ["id"], additionalProperties: false },
  handler: async ({ id } = {}) => setEnabled(id, true),
};
