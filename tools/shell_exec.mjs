import { exec } from "node:child_process";
import { getExperiment, isExperimentActive, resolveSandboxPath, scrubbedEnv } from "../lib/experiment.mjs";

const MAX_OUTPUT_CHARS = 64 * 1024;

export default {
  name: "shell_exec",
  experimentOnly: true,
  description:
    "EXPERIMENT ONLY. Run a shell command with cwd locked to the experiment " +
    "sandbox, a scrubbed environment (no credentials/tokens/API keys), a " +
    "timeout (default 10s, max 60s), and a 64 KB output cap. Enforced: cwd, " +
    "env scrub, timeout, output cap. NOT enforced: OS-level network isolation " +
    "(the shell can still reach the network), and absolute paths outside the " +
    "sandbox are not OS-confined. Gateway network tools stay disabled unless " +
    "--experiment-network was passed.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to run." },
      timeout_ms: { type: "integer", minimum: 100, maximum: 60000, description: "Timeout in ms (default 10000)." },
    },
    required: ["command"],
    additionalProperties: false,
  },
  handler: async ({ command, timeout_ms } = {}) => {
    if (!isExperimentActive()) throw new Error("shell_exec is only available in experiment mode");
    if (typeof command !== "string" || !command.trim()) throw new Error("command is required");
    const timeout = Math.min(Number(timeout_ms) || 10000, 60000);
    const cwd = await resolveSandboxPath(".");
    const env = scrubbedEnv();
    return await new Promise((resolve) => {
      exec(command, { cwd, env, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        const trim = (s) => (s.length > MAX_OUTPUT_CHARS ? s.slice(0, MAX_OUTPUT_CHARS) + "\n...[truncated]" : s);
        const exitCode = err?.code ?? 0;
        resolve(
          JSON.stringify(
            {
              command,
              cwd,
              exitCode,
              stdout: trim(String(stdout ?? "")),
              stderr: trim(String(stderr ?? "")),
              ...(err?.killed ? { timedOut: true } : {}),
            },
            null,
            2,
          ),
        );
      });
    });
  },
};
