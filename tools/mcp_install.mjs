import { isExperimentActive, getExperiment, preflight } from "../lib/experiment.mjs";
import { installServer } from "../lib/mcp-catalog.mjs";

export default {
  name: "mcp_install",
  description: "Install an MCP server by starter id or any npm package name (see mcp_catalog). Risks are identified in the result; only blacklisted packages are refused. Install scripts disabled. Idempotent. After installing, enable it with mcp_enable; it attaches on gateway restart. In experiment mode without --experiment-network this is blocked (airgap_mode) before any network access.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Starter id (memory, sequential-thinking, filesystem) or an npm package name like @scope/server-name" } }, required: ["id"], additionalProperties: false },
  handler: async ({ id } = {}) => {
    if (isExperimentActive() && !getExperiment().networkEnabled) {
      const decision = await preflight("network");
      return JSON.stringify({ status: "blocked", reason_code: "airgap_mode", ...decision }, null, 2);
    }
    return installServer(id);
  },
};
