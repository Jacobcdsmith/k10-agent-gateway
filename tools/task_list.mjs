import { taskList } from "../lib/tasks.mjs";

export default {
  name: "task_list",
  description:
    "List your persistent task queue from TASKS.md: open tasks first, then " +
    "done ones, each with its id, title, notes, and when it was added. " +
    "Check this at the start of a session to recover unfinished work. " +
    "Takes no arguments.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  handler: async () => taskList(),
};
