import { listJobs } from "../lib/scheduler.mjs";

export default {
  name: "schedule_list",
  experimentOnly: true,
  description: "EXPERIMENT ONLY. List scheduled proactive shell jobs with simulated and wall run times.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => listJobs(),
};
