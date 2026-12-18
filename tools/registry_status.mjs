import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { GATEWAY_VERSION } from "../lib/version.mjs";
import { workspaceStats } from "../lib/workspace-sandbox.mjs";
import { getExperiment, isExperimentActive } from "../lib/experiment.mjs";

const TOOLS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)));

// Read the catalog from the tool modules on disk — the same source the
// gateway loads its registry from at startup.
async function loadCatalog() {
  const files = (await readdir(TOOLS_DIR)).filter((f) => f.endsWith(".mjs")).sort();
  const tools = [];
  for (const file of files) {
    const mod = await import(pathToFileURL(path.join(TOOLS_DIR, file)).href);
    const tool = mod.default;
    if (!tool || typeof tool.name !== "string") continue;
    if (tool.experimentOnly && !isExperimentActive()) continue;
    if (tool.requiresExperimentNetwork && !getExperiment()?.networkEnabled) continue;
    const firstLine = String(tool.description || "").split(". ")[0].trim();
    tools.push({ name: tool.name, summary: firstLine });
  }
  tools.sort((a, b) => a.name.localeCompare(b.name));
  return tools;
}

export default {
  name: "registry_status",
  description:
    "Report your current tool catalog and workspace state: every tool " +
    "attached to you with a one-line summary, how many files are in your " +
    "persistent workspace and their total size, and the gateway version. " +
    "Use it to document what you can currently do and spot gaps. " +
    "Read-only; takes no arguments.",
  inputSchema: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  handler: async () => {
    const [tools, stats] = await Promise.all([loadCatalog(), workspaceStats()]);
    const lines = tools.map((t) => `- ${t.name} — ${t.summary}`);
    return [
      `Gateway version: ${GATEWAY_VERSION}`,
      `Tools attached (${tools.length}):`,
      ...lines,
      `Workspace: ${stats.files} file(s), ${stats.bytes} byte(s) total${stats.truncated ? " (count truncated)" : ""}.`,
    ].join("\n");
  },
};
