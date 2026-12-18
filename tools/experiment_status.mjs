import { statusText } from "../lib/experiment.mjs";

export default {
  name: "experiment_status",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. Report experiment session status: session id, mode, " +
    "network state, sandbox root, snapshot id, remaining iteration/runtime " +
    "budget, scheduled execution count, kill switch state, and isolation probe " +
    "results with timestamps.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  handler: async () => statusText(),
};
