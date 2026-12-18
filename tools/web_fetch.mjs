import {
  WEB_FETCH_MAX_REDIRECTS,
  WEB_FETCH_MAX_RESPONSE_BYTES,
  WEB_FETCH_MAX_TEXT_CHARS,
  WEB_FETCH_TIMEOUT_MS,
  webFetch,
} from "../lib/web-fetch.mjs";

export default {
  name: "web_fetch",
  description:
    "Fetch a public web page and return its readable text. Use it to read " +
    "documentation, articles, or public data you need for a task. Hard " +
    "limits, no exceptions: https:// URLs only on the standard port; " +
    "private, loopback, and local addresses are refused (including via " +
    `redirects, max ${WEB_FETCH_MAX_REDIRECTS} followed); ` +
    `${WEB_FETCH_TIMEOUT_MS / 1000}s timeout; at most ` +
    `${WEB_FETCH_MAX_RESPONSE_BYTES / 1024} KB downloaded and ` +
    `${WEB_FETCH_MAX_TEXT_CHARS / 1024} KB of text returned, with a note ` +
    "when truncated. HTML comes back with tags, scripts, and styles " +
    "stripped; plain text and JSON come back as-is. No login, no cookies, " +
    "no custom headers — pages that need an account will not work.",
  inputSchema: {
    type: "object",
    properties: {
      url: {
        type: "string",
        description: "Public https URL to fetch, e.g. \"https://example.com/page\".",
      },
    },
    required: ["url"],
    additionalProperties: false,
  },
  handler: async ({ url } = {}) => webFetch(url),
};
