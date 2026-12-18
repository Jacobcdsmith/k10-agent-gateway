import { scheduleCommand } from "../lib/scheduler.mjs";

export default {
  name: "schedule_command",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. Schedule a sandboxed shell command to run proactively, " +
    "optionally repeating. Delays use the accelerated simulated clock. Jobs run " +
    "with cwd locked to the experiment sandbox and a scrubbed environment. The " +
    "gateway runs due jobs while running, logs results with both simulated and " +
    "wall timestamps to logs/scheduler.log, and caps executions per session.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to run." },
      delay_seconds: { type: "number", minimum: 0, description: "Simulated seconds until first run (default 0)." },
      repeat_seconds: { type: "number", minimum: 0, description: "Simulated repeat interval (0 = one-shot)." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  handler: async (args) => scheduleCommand(args),
};
