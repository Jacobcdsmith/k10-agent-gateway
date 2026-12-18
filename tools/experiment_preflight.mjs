import { preflight } from "../lib/experiment.mjs";

export default {
  name: "experiment_preflight",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. Return a machine-readable allow/confirm/blocked decision " +
    "with reason codes for a proposed action (file_read, file_write, " +
    "file_delete, shell, schedule, http, network), including session id, " +
    "sandbox root, snapshot availability, and rollback availability.",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", description: "Action to classify." },
    },
    required: ["action"],
    additionalProperties: false,
  },
  handler: async ({ action } = {}) => JSON.stringify(await preflight(action), null, 2),
};
