import { rollbackExperiment } from "../lib/experiment.mjs";

export default {
  name: "experiment_rollback",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. One-command rollback: restore the experiment sandbox to " +
    "the snapshot taken before the session started, reversing writes and deletes.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => JSON.stringify(await rollbackExperiment(), null, 2),
};
