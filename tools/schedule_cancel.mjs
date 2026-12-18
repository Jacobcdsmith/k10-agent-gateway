import { cancelJob } from "../lib/scheduler.mjs";

export default {
  name: "schedule_cancel",
  experimentOnly: true,
  description: "EXPERIMENT ONLY. Cancel a scheduled proactive job by id.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "integer", description: "Scheduled job id." } },
    required: ["id"],
    additionalProperties: false,
  },
  handler: async ({ id } = {}) => cancelJob(id),
};
