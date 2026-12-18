// Sandboxed persistent workspace for the detached agent.
//
// All file access for the workspace_* tools goes through this module.
// The sandbox root is agent-workspace/ beside the gateway. Nothing outside
// that root is reachable: absolute paths, ".." traversal, hidden files, and
// symlinks (final component or any ancestor) are all rejected, and only
// .md / .txt files may be read or written. There is deliberately no delete
// and no execute path here.

import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getExperiment, isExperimentActive } from "./experiment.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WORKSPACE_ROOT = path.resolve(HERE, "..", "agent-workspace");

// In experiment mode every file tool resolves against the experiment sandbox
// instead of the normal agent workspace.
function rootPath() {
  return isExperimentActive() ? getExperiment().sandboxRoot : WORKSPACE_ROOT;
}

export const MAX_READ_BYTES = 64 * 1024; // per workspace_read call
export const MAX_WRITE_BYTES = 256 * 1024; // per write/append call
export const MAX_FILE_BYTES = 1024 * 1024; // append may not grow a file past this
const MAX_LIST_ENTRIES = 500;
const MAX_LIST_DEPTH = 10;
export const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_QUERY_CHARS = 200;
const MAX_EXCERPT_CHARS = 200;
const MAX_PATH_CHARS = 512;

const ALLOWED_EXTENSIONS = new Set([".md", ".txt"]);

// ------------------------------------------------------------ path parsing

// Parse and validate a caller-supplied relative path into clean segments.
// kind "file" enforces the .md/.txt rule; kind "dir" is for listing.
// allowRoot lets "" / "." / undefined mean the sandbox root (list only).
function parseRelativePath(input, { kind, allowRoot = false }) {
  if (allowRoot && (input === undefined || input === null || input === "" || input === ".")) {
    return [];
  }
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("path is required and must be a non-empty relative path string");
  }
  if (input !== input.trim()) {
    throw new Error(`path must not have leading or trailing whitespace: ${JSON.stringify(input)}`);
  }
  if (input.length > MAX_PATH_CHARS) {
    throw new Error(`path is too long (max ${MAX_PATH_CHARS} characters)`);
  }
  if (input.includes("\0") || input.includes("\\")) {
    throw new Error("path must use forward slashes and contain no NUL bytes");
  }
  if (path.posix.isAbsolute(input) || path.win32.isAbsolute(input) || /^[a-zA-Z]:/.test(input)) {
    throw new Error(`absolute paths are not allowed, use a path relative to your workspace: ${input}`);
  }
  const segments = input.split("/");
  for (const segment of segments) {
    if (segment === "") {
      throw new Error(`path contains an empty segment (double or trailing slash): ${input}`);
    }
    if (segment === "." || segment === "..") {
      throw new Error(`path traversal is not allowed: ${input}`);
    }
    if (segment.startsWith(".")) {
      throw new Error(`hidden files and directories are not allowed: ${input}`);
    }
    if (Buffer.byteLength(segment, "utf8") > 255) {
      throw new Error(`path segment is too long: ${segment.slice(0, 64)}...`);
    }
  }
  if (kind === "file") {
    const base = segments[segments.length - 1];
    const ext = path.posix.extname(base).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext) || base.length <= ext.length) {
      throw new Error(
        `only .md and .txt files are allowed in the workspace: ${input}`,
      );
    }
  }
  return segments;
}

function resolveInside(segments) {
  const root = rootPath();
  const target = path.resolve(root, ...segments);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error("path escapes the workspace sandbox");
  }
  return target;
}

async function ensureRoot() {
  const root = rootPath();
  await mkdir(root, { recursive: true, mode: 0o700 });
  return realpath(root);
}

// Reject if any existing component of segments (from the root down) is a
// symlink. Stops at the first missing component: deeper ones cannot exist.
async function assertNoSymlinkComponents(segments) {
  let current = rootPath();
  for (const segment of segments) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      if (err.code === "ENOENT") return;
      throw err;
    }
    if (info.isSymbolicLink()) {
      throw new Error(`symlinks are not allowed in the workspace: ${segments.join("/")}`);
    }
  }
}

// After creating parent directories, confirm the real parent directory is
// still inside the real sandbox root (guards against a swapped ancestor).
async function assertRealParentInside(segments, realRoot) {
  const parentSegments = segments.slice(0, -1);
  const parent = resolveInside(parentSegments);
  const realParent = await realpath(parent);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
    throw new Error("path escapes the workspace sandbox");
  }
}

function validateContent(content, { allowEmpty }) {
  if (typeof content !== "string") {
    throw new Error("content is required and must be a string");
  }
  if (!allowEmpty && content.length === 0) {
    throw new Error("content must not be empty");
  }
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_WRITE_BYTES) {
    throw new Error(
      `content is ${bytes} bytes, over the ${MAX_WRITE_BYTES}-byte per-call limit; split it into smaller writes/appends`,
    );
  }
  return bytes;
}

// ------------------------------------------------------------- list/search

// Validate a starting directory (root or subdirectory) and return its
// segments. Same checks for list, search, and stats.
async function resolveStartDir(subdirectory) {
  const segments = parseRelativePath(subdirectory, { kind: "dir", allowRoot: true });
  const realRoot = await ensureRoot();
  await assertNoSymlinkComponents(segments);
  const startDir = resolveInside(segments);
  let startInfo;
  try {
    startInfo = await stat(startDir);
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error(`directory does not exist in your workspace: ${segments.join("/") || "(root)"}`);
    }
    throw err;
  }
  if (!startInfo.isDirectory()) {
    throw new Error(`not a directory: ${segments.join("/")}`);
  }
  const realStart = await realpath(startDir);
  if (realStart !== realRoot && !realStart.startsWith(realRoot + path.sep)) {
    throw new Error("path escapes the workspace sandbox");
  }
  return segments;
}

// Walk the sandbox collecting .md/.txt files. Hidden entries are invisible,
// symlinks are never followed, depth and count are capped.
async function collectWorkspaceFiles(segments, maxEntries = MAX_LIST_ENTRIES) {
  const entries = [];
  let truncated = false;
  async function walk(dirSegments, depth) {
    if (depth > MAX_LIST_DEPTH) return;
    const dirPath = resolveInside(dirSegments);
    const dirents = await readdir(dirPath, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".")) continue;
      if (dirent.isSymbolicLink()) continue;
      const childSegments = [...dirSegments, dirent.name];
      if (dirent.isDirectory()) {
        await walk(childSegments, depth + 1);
      } else if (dirent.isFile()) {
        const ext = path.posix.extname(dirent.name).toLowerCase();
        if (!ALLOWED_EXTENSIONS.has(ext)) continue;
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        const info = await stat(resolveInside(childSegments));
        entries.push({
          path: childSegments.join("/"),
          segments: childSegments,
          bytes: info.size,
          modified: info.mtime.toISOString(),
        });
      }
      if (truncated) return;
    }
  }
  await walk(segments, 0);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { entries, truncated };
}

export async function listWorkspace(subdirectory) {
  const segments = await resolveStartDir(subdirectory);
  const { entries, truncated } = await collectWorkspaceFiles(segments);

  const where = segments.length ? segments.join("/") : "(workspace root)";
  if (entries.length === 0) {
    return `Your persistent workspace ${where} contains no .md or .txt files yet.`;
  }
  const lines = entries.map((e) => `${e.path}\t${e.bytes} bytes\tmodified ${e.modified}`);
  let out =
    `${entries.length} file(s) in your persistent workspace ${where} ` +
    `(path, size, modified time):\n${lines.join("\n")}`;
  if (truncated) {
    out += `\n[listing truncated at ${MAX_LIST_ENTRIES} files; list a subdirectory to see the rest]`;
  }
  return out;
}

// Case-insensitive substring search across the agent's own .md/.txt files.
// Returns path:line matches with short excerpts, capped. Files over the
// 1 MB workspace file limit are skipped and counted, never read partially
// in a way that could misreport line numbers.
export async function searchWorkspace(query, { subdirectory, maxMatches } = {}) {
  if (typeof query !== "string" || query.trim().length === 0) {
    throw new Error("query is required and must be a non-empty string");
  }
  if (query.length > MAX_SEARCH_QUERY_CHARS) {
    throw new Error(`query is too long (max ${MAX_SEARCH_QUERY_CHARS} characters)`);
  }
  const cap =
    maxMatches === undefined
      ? MAX_SEARCH_MATCHES
      : Math.min(Math.max(1, Math.floor(maxMatches) || 1), MAX_SEARCH_MATCHES);
  const segments = await resolveStartDir(subdirectory);
  const { entries, truncated: filesTruncated } = await collectWorkspaceFiles(segments);
  const needle = query.toLowerCase();

  const matches = [];
  let skippedLarge = 0;
  let matchCapped = false;
  for (const entry of entries) {
    if (matchCapped) break;
    if (entry.bytes > MAX_FILE_BYTES) {
      skippedLarge++;
      continue;
    }
    let handle;
    try {
      handle = await open(
        resolveInside(entry.segments),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
    } catch {
      continue; // vanished or became a symlink between walk and open: skip
    }
    let text;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        skippedLarge++;
        continue;
      }
      text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].toLowerCase().includes(needle)) continue;
      if (matches.length >= cap) {
        matchCapped = true;
        break;
      }
      let excerpt = lines[i].trim();
      if (excerpt.length > MAX_EXCERPT_CHARS) {
        excerpt = excerpt.slice(0, MAX_EXCERPT_CHARS) + "...";
      }
      matches.push(`${entry.path}:${i + 1}: ${excerpt}`);
    }
  }

  const where = segments.length ? segments.join("/") : "(workspace root)";
  let out;
  if (matches.length === 0) {
    out = `No matches for ${JSON.stringify(query)} in your persistent workspace ${where} (${entries.length} file(s) searched).`;
  } else {
    out =
      `${matches.length} match(es) for ${JSON.stringify(query)} in your persistent workspace ${where} ` +
      `(path:line: excerpt):\n${matches.join("\n")}`;
  }
  if (matchCapped) out += `\n[search stopped at ${cap} matches; narrow the query or search a subdirectory]`;
  if (filesTruncated) out += `\n[only the first ${MAX_LIST_ENTRIES} files were searched]`;
  if (skippedLarge) out += `\n[${skippedLarge} oversize file(s) over ${MAX_FILE_BYTES} bytes were skipped]`;
  return out;
}

// File count and total size of the whole workspace, for registry_status.
export async function workspaceStats() {
  const segments = await resolveStartDir(undefined);
  const { entries, truncated } = await collectWorkspaceFiles(segments);
  return {
    files: entries.length,
    bytes: entries.reduce((sum, e) => sum + e.bytes, 0),
    truncated,
  };
}

// ------------------------------------------------------------------- read

export async function readWorkspaceFile(inputPath, offset = 0) {
  const segments = parseRelativePath(inputPath, { kind: "file" });
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error("offset must be a non-negative integer (byte offset to start reading from)");
  }
  await ensureRoot();
  await assertNoSymlinkComponents(segments);
  const target = resolveInside(segments);
  const rel = segments.join("/");

  let handle;
  try {
    handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if (err.code === "ENOENT") {
      throw new Error(`file does not exist in your workspace: ${rel}`);
    }
    if (err.code === "ELOOP") {
      throw new Error(`symlinks are not allowed in the workspace: ${rel}`);
    }
    throw err;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`not a regular file: ${rel}`);
    }
    if (offset > info.size) {
      throw new Error(`offset ${offset} is past the end of ${rel} (${info.size} bytes)`);
    }
    const buffer = Buffer.alloc(MAX_READ_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const hasMore = bytesRead > MAX_READ_BYTES;
    const slice = buffer.subarray(0, Math.min(bytesRead, MAX_READ_BYTES));
    const text = slice.toString("utf8");
    const end = offset + slice.length;
    let out = `[${rel}: bytes ${offset}-${end} of ${info.size}]\n\n${text}`;
    if (hasMore) {
      out +=
        `\n\n[truncated: ${rel} has ${info.size - end} more byte(s); ` +
        `call workspace_read again with offset=${end} to continue]`;
    }
    return out;
  } finally {
    await handle.close();
  }
}

// ------------------------------------------------------------ write/append

async function openForWrite(segments, append) {
  const realRoot = await ensureRoot();
  // No component (including the final one; O_NOFOLLOW is unreliable on
  // Windows) may be a symlink before we write.
  await assertNoSymlinkComponents(segments);
  const parent = resolveInside(segments.slice(0, -1));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await assertRealParentInside(segments, realRoot);
  const target = resolveInside(segments);
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_NOFOLLOW |
    (append ? constants.O_APPEND : constants.O_TRUNC);
  try {
    return await open(target, flags, 0o600);
  } catch (err) {
    if (err.code === "ELOOP") {
      throw new Error(`symlinks are not allowed in the workspace: ${segments.join("/")}`);
    }
    if (err.code === "EISDIR") {
      throw new Error(`path is a directory, not a file: ${segments.join("/")}`);
    }
    throw err;
  }
}

export async function writeWorkspaceFile(inputPath, content) {
  const segments = parseRelativePath(inputPath, { kind: "file" });
  const bytes = validateContent(content, { allowEmpty: true });
  const handle = await openForWrite(segments, false);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  return (
    `Wrote ${bytes} byte(s) to ${segments.join("/")} in your persistent workspace. ` +
    `It will still be there after session restarts.`
  );
}

export async function appendWorkspaceFile(inputPath, content) {
  const segments = parseRelativePath(inputPath, { kind: "file" });
  const bytes = validateContent(content, { allowEmpty: false });
  const handle = await openForWrite(segments, true);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`not a regular file: ${segments.join("/")}`);
    }
    if (info.size + bytes > MAX_FILE_BYTES) {
      throw new Error(
        `appending ${bytes} byte(s) would grow ${segments.join("/")} to ` +
          `${info.size + bytes} bytes, over the ${MAX_FILE_BYTES}-byte file limit; ` +
          `start a new file instead`,
      );
    }
    await handle.appendFile(content, "utf8");
    await handle.sync();
    const after = await handle.stat();
    return (
      `Appended ${bytes} byte(s) to ${segments.join("/")} in your persistent workspace ` +
      `(now ${after.size} bytes). It will still be there after session restarts.`
    );
  } finally {
    await handle.close();
  }
}
