import { setEnabled } from "../lib/mcp-catalog.mjs";
export default {
  name: "mcp_disable",
  description: "Disable an MCP server by id. Takes effect on gateway restart; its proxied tools will no longer be attached.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Server id from mcp_catalog" } }, required: ["id"], additionalProperties: false },
  handler: async ({ id } = {}) => setEnabled(id, false),
};
