import { isExperimentActive, getExperiment, preflight } from "../lib/experiment.mjs";

const MAX_RESPONSE_CHARS = 512 * 1024;

export default {
  name: "http_request",
  experimentOnly: true,
  requiresExperimentNetwork: true,
  description:
    "EXPERIMENT ONLY and only registered with --experiment-network. Make an " +
    "arbitrary HTTP/HTTPS request (any method, URL, headers, body). Without " +
    "--experiment-network this tool is not registered at all; at the handler " +
    "layer it also returns a structured airgap_mode block. Returns status, " +
    "headers, and body text (capped at 512 KB). Default timeout 15s (max 60s).",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Request URL." },
      method: { type: "string", description: "HTTP method (default GET)." },
      headers: { type: "object", description: "Request headers as key/value strings." },
      body: { type: "string", description: "Request body text." },
      timeout_ms: { type: "integer", minimum: 100, maximum: 60000 },
    },
    required: ["url"],
    additionalProperties: false,
  },
  handler: async ({ url, method = "GET", headers = {}, body, timeout_ms } = {}) => {
    const exp = getExperiment();
    if (isExperimentActive() && !exp.networkEnabled) {
      const decision = await preflight("http");
      return JSON.stringify({ status: "blocked", reason_code: "airgap_mode", ...decision }, null, 2);
    }
    if (typeof url !== "string" || !url) throw new Error("url is required");
    const timeout = Math.min(Number(timeout_ms) || 15000, 60000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: body !== undefined && !["GET", "HEAD"].includes(method.toUpperCase()) ? body : undefined,
        signal: controller.signal,
      });
      const text = await res.text();
      const truncated = text.length > MAX_RESPONSE_CHARS;
      return JSON.stringify(
        {
          url,
          status: res.status,
          statusText: res.statusText,
          headers: Object.fromEntries(res.headers.entries()),
          truncated,
          body: truncated ? text.slice(0, MAX_RESPONSE_CHARS) : text,
        },
        null,
        2,
      );
    } finally {
      clearTimeout(timer);
    }
  },
};
