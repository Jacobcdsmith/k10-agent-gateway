import { taskDone } from "../lib/tasks.mjs";

export default {
  name: "task_done",
  description:
    "Mark a task in your persistent queue as done, by the numeric id " +
    "task_add returned or task_list shows. The entry stays in TASKS.md " +
    "as a record with its completion time; it is not deleted.",
  inputSchema: {
    type: "object",
    properties: {
      id: {
        type: "integer",
        description: "Numeric task id, e.g. 3.",
      },
    },
    required: ["id"],
    additionalProperties: false,
  },
  handler: async ({ id } = {}) => taskDone(id),
};
