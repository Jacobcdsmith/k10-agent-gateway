// Persistent task queue for the task_* tools, stored as TASKS.md in the
// agent workspace so it survives session restarts and stays readable and
// editable through the workspace_* tools too.
//
// Format (one entry per task, notes indented under it):
//   - [ ] #1 2026-12-17T19:30:00.000Z Title text
//     optional notes lines
//   - [x] #2 2026-12-17T19:31:00.000Z Done title (done 2026-12-17T20:00:00.000Z)
//
// IDs are incrementing integers (max existing + 1) and never reused while
// the entry exists. All writes go through the workspace sandbox helpers;
// reads use O_NOFOLLOW on the fixed TASKS.md path. A simple in-process
// mutex serialises add/done so concurrent calls cannot race the file.

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

import {
  WORKSPACE_ROOT,
  appendWorkspaceFile,
  writeWorkspaceFile,
} from "./workspace-sandbox.mjs";

const TASKS_PATH = "TASKS.md";
const MAX_TITLE_CHARS = 200;
const MAX_NOTES_CHARS = 2000;
const ENTRY_RE = /^- \[( |x)\] #(\d+) (\S+) (.*)$/;

let mutex = Promise.resolve();
function withLock(fn) {
  const run = mutex.then(fn, fn);
  mutex = run.catch(() => {});
  return run;
}

async function readTasksRaw() {
  let handle;
  try {
    handle = await open(
      path.join(WORKSPACE_ROOT, TASKS_PATH),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
  } catch (err) {
    if (err.code === "ENOENT") return null;
    if (err.code === "ELOOP") throw new Error("TASKS.md is a symlink; refusing to use it");
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("TASKS.md is not a regular file");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

function parseTasks(raw) {
  if (!raw) return [];
  const tasks = [];
  for (const line of raw.split("\n")) {
    const match = line.match(ENTRY_RE);
    if (match) {
      tasks.push({
        done: match[1] === "x",
        id: Number(match[2]),
        added: match[3],
        title: match[4].replace(/ \(done \S+\)$/, ""),
        notes: [],
      });
    } else if (tasks.length && /^ {2}\S/.test(line)) {
      tasks[tasks.length - 1].notes.push(line.slice(2));
    }
  }
  return tasks;
}

function cleanLine(text, label, maxChars) {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new Error(`${label} is required and must be a non-empty string`);
  }
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length > maxChars) {
    throw new Error(`${label} is too long (max ${maxChars} characters)`);
  }
  return cleaned;
}

export async function taskAdd(title, notes) {
  const cleanTitle = cleanLine(title, "title", MAX_TITLE_CHARS);
  let notesLines = [];
  if (notes !== undefined && notes !== null && notes !== "") {
    if (typeof notes !== "string") throw new Error("notes must be a string when given");
    if (notes.length > MAX_NOTES_CHARS) {
      throw new Error(`notes are too long (max ${MAX_NOTES_CHARS} characters)`);
    }
    notesLines = notes
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .map((line) => `  ${line}`);
  }
  return withLock(async () => {
    const raw = await readTasksRaw();
    const tasks = parseTasks(raw);
    const id = tasks.reduce((max, t) => Math.max(max, t.id), 0) + 1;
    const added = new Date().toISOString();
    const entry =
      `- [ ] #${id} ${added} ${cleanTitle}\n` +
      (notesLines.length ? `${notesLines.join("\n")}\n` : "");
    if (raw === null) {
      await writeWorkspaceFile(
        TASKS_PATH,
        "# Tasks\n\nYour persistent task queue. Managed by task_add / task_list / task_done; " +
          "safe to read with workspace_read.\n\n" + entry,
      );
    } else {
      await appendWorkspaceFile(TASKS_PATH, entry);
    }
    return `Added task #${id}: ${cleanTitle} (open, added ${added}). It is saved in TASKS.md and survives restarts.`;
  });
}

export async function taskList() {
  const tasks = parseTasks(await readTasksRaw());
  if (tasks.length === 0) {
    return "Your task queue is empty. Use task_add to add the first task.";
  }
  const openTasks = tasks.filter((t) => !t.done);
  const doneTasks = tasks.filter((t) => t.done);
  const render = (t) =>
    `- #${t.id} ${t.title} (added ${t.added})` +
    (t.notes.length ? `\n${t.notes.map((n) => `  ${n}`).join("\n")}` : "");
  const sections = [`Task queue: ${openTasks.length} open, ${doneTasks.length} done.`];
  if (openTasks.length) sections.push(`Open:\n${openTasks.map(render).join("\n")}`);
  if (doneTasks.length) sections.push(`Done:\n${doneTasks.map(render).join("\n")}`);
  return sections.join("\n\n");
}

export async function taskDone(id) {
  if (!Number.isInteger(id) || id < 1) {
    throw new Error("id is required and must be a positive integer task id");
  }
  return withLock(async () => {
    const raw = await readTasksRaw();
    const tasks = parseTasks(raw);
    const task = tasks.find((t) => t.id === id);
    if (!task) {
      throw new Error(
        `no task #${id} exists${tasks.length ? ` (existing ids: ${tasks.map((t) => t.id).join(", ")})` : " — the queue is empty"}`,
      );
    }
    if (task.done) return `Task #${id} is already done: ${task.title}`;
    const doneAt = new Date().toISOString();
    const lines = raw.split("\n");
    let changed = false;
    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(ENTRY_RE);
      if (match && Number(match[2]) === id && match[1] === " ") {
        lines[i] = lines[i].replace("- [ ]", "- [x]") + ` (done ${doneAt})`;
        changed = true;
        break;
      }
    }
    if (!changed) throw new Error(`could not mark task #${id} done; TASKS.md may be malformed`);
    await writeWorkspaceFile(TASKS_PATH, lines.join("\n"));
    return `Marked task #${id} done: ${task.title} (done ${doneAt}).`;
  });
}
