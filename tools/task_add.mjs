import { taskAdd } from "../lib/tasks.mjs";

export default {
  name: "task_add",
  description:
    "Add a task to your persistent task queue (stored in TASKS.md in your " +
    "workspace, survives session restarts). Returns the task's id — use " +
    "task_list to see the queue and task_done to close a task by id. " +
    "Use this to track unfinished work instead of relying on session memory.",
  inputSchema: {
    type: "object",
    properties: {
      title: {
        type: "string",
        description: "Short task title, e.g. \"Document the tool catalog\".",
      },
      notes: {
        type: "string",
        description: "Optional detail lines stored under the task.",
      },
    },
    required: ["title"],
    additionalProperties: false,
  },
  handler: async ({ title, notes } = {}) => taskAdd(title, notes),
};
