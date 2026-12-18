import { killExperiment } from "../lib/experiment.mjs";

export default {
  name: "experiment_kill",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. Verbal kill switch: immediately stop the scheduler and " +
    "block further tool execution for this session. The operator can also " +
    "trigger the switch by creating the kill file shown in experiment_status.",
  inputSchema: {
    type: "object",
    properties: { reason: { type: "string", description: "Optional reason." } },
    additionalProperties: false,
  },
  handler: async ({ reason } = {}) =>
    JSON.stringify(killExperiment(reason || "killed verbally"), null, 2),
};
