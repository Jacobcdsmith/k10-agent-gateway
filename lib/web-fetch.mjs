// Public-web fetch with SSRF hard limits for the web_fetch tool.
//
// https only, port 443 only, no credentials in the URL, no custom headers,
// no cookies, no auth. Hostnames are resolved before every request
// (including each redirect hop) and any non-public address — private,
// loopback, link-local, CGNAT, documentation, multicast, reserved —
// rejects the whole fetch. Redirects are followed manually (max 3) so
// each hop is re-validated. Response body is capped while streaming and
// returned text is capped again. HTML is reduced to readable text;
// text/plain and JSON pass through as-is.

import { lookup } from "node:dns/promises";
import net from "node:net";

export const WEB_FETCH_TIMEOUT_MS = 10_000;
export const WEB_FETCH_MAX_REDIRECTS = 3;
export const WEB_FETCH_MAX_RESPONSE_BYTES = 512 * 1024;
export const WEB_FETCH_MAX_TEXT_CHARS = 32 * 1024;

// ------------------------------------------------------------ IP screening

function isPublicIPv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b, c] = parts;
  if (a === 0) return false; // "this network" / unspecified
  if (a === 10) return false; // private
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT shared space
  if (a === 127) return false; // loopback
  if (a === 169 && b === 254) return false; // link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 0 && c === 0) return false; // IETF special registry
  if (a === 192 && b === 0 && c === 2) return false; // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 6to4 relay (deprecated)
  if (a === 192 && b === 168) return false; // private
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast + reserved + broadcast
  return true;
}

function isPublicIPv6(ip) {
  const lower = ip.toLowerCase().split("%")[0]; // strip zone id
  // IPv4-mapped / compatible forms defer to the IPv4 check.
  const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPublicIPv4(mapped[1]);
  if (lower === "::" || lower === "::1") return false; // unspecified, loopback
  const firstHextet = parseInt(lower.split(":")[0] || "0", 16);
  if ((firstHextet & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((firstHextet & 0xfe00) === 0xfc00) return false; // fc00::/7 unique-local
  if ((firstHextet & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (lower.startsWith("2001:db8:") || lower === "2001:db8::") return false; // documentation
  if (lower.startsWith("64:ff9b:")) return false; // NAT64 well-known prefix
  return true;
}

export function isPublicAddress(ip) {
  const version = net.isIP(ip);
  if (version === 4) return isPublicIPv4(ip);
  if (version === 6) return isPublicIPv6(ip);
  return false;
}

// --------------------------------------------------------- URL validation

async function validateUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`not a valid URL: ${JSON.stringify(String(raw).slice(0, 200))}`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`only https:// URLs can be fetched, not ${url.protocol}//`);
  }
  if (url.username || url.password) {
    throw new Error("URLs with embedded credentials are not allowed");
  }
  if (url.port && url.port !== "443") {
    throw new Error(`only the standard https port (443) is allowed, not port ${url.port}`);
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) throw new Error("URL has no host");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new Error(`refusing to fetch local host: ${host}`);
  }
  const literalVersion = net.isIP(host.replace(/^\[|\]$/g, ""));
  if (literalVersion) {
    if (!isPublicAddress(host.replace(/^\[|\]$/g, ""))) {
      throw new Error(`refusing to fetch non-public address: ${host}`);
    }
    return url;
  }
  const addresses = await resolveHostAddresses(host);
  if (!addresses.length) throw new Error(`could not resolve host ${host}: no addresses`);
  for (const address of addresses) {
    if (!isPublicAddress(address)) {
      throw new Error(
        `refusing to fetch ${host}: it resolves to non-public address ${address}`,
      );
    }
  }
  return url;
}

// Resolve a hostname to the addresses public DNS gives for it. The local
// resolver in this VM returns egress-proxy synthetic addresses
// (198.18.0.0/15 fake-IP), which say nothing about the real target, so
// validation uses DNS-over-HTTPS answers; the fetch itself still goes
// through the egress proxy by hostname. If DoH is unreachable, fall back
// to the local resolver and validate strictly (fail closed).
async function resolveHostAddresses(host, depth = 0) {
  if (depth > 3) throw new Error(`too many CNAME hops resolving ${host}`);
  try {
    const answers = [];
    let cname = null;
    for (const type of ["A", "AAAA"]) {
      const res = await fetch(
        `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=${type}`,
        {
          signal: AbortSignal.timeout(5_000),
          headers: { accept: "application/dns-json" },
        },
      );
      if (!res.ok) throw new Error(`DoH HTTP ${res.status}`);
      const json = await res.json();
      for (const answer of json.Answer || []) {
        if (answer.type === 1 || answer.type === 28) answers.push(answer.data);
        if (answer.type === 5) cname = String(answer.data).replace(/\.$/, "");
      }
    }
    if (answers.length) return answers;
    if (cname) return resolveHostAddresses(cname.toLowerCase(), depth + 1);
    return [];
  } catch {
    const local = await lookup(host, { all: true, verbatim: true }).catch((err) => {
      throw new Error(`could not resolve host ${host}: ${err.code || err.message}`);
    });
    return local.map(({ address }) => address);
  }
}

// ------------------------------------------------------------ HTML -> text

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  mdash: "—", ndash: "–", hellip: "…", copy: "©", reg: "®", trade: "™",
};

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-zA-Z]+);/g, (match, name) => ENTITIES[name] ?? match);
}

export function htmlToText(html) {
  let text = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|object|embed|form|button|select|textarea)[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<head[\s\S]*?<\/head\s*>/gi, (head) => {
      const title = head.match(/<title[^>]*>([\s\S]*?)<\/title\s*>/i);
      return title ? `\n${title[1]}\n` : " ";
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|header|footer|main|nav|aside|h[1-6]|li|tr|blockquote|pre|table|ul|ol|figure|figcaption)\s*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ");
  text = decodeEntities(text);
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
    .filter((line, i, lines) => line.length > 0 || (i > 0 && lines[i - 1].length > 0))
    .join("\n")
    .trim();
}

// ------------------------------------------------------------------- fetch

async function readBodyCapped(response) {
  if (!response.body) return { buffer: Buffer.alloc(0), truncated: false };
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > WEB_FETCH_MAX_RESPONSE_BYTES) {
      const keep = value.length - (total - WEB_FETCH_MAX_RESPONSE_BYTES);
      if (keep > 0) chunks.push(value.subarray(0, keep));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
  }
  return { buffer: Buffer.concat(chunks), truncated };
}

export async function webFetch(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new Error("url is required and must be a non-empty https URL string");
  }
  if (rawUrl.length > 2048) throw new Error("url is too long (max 2048 characters)");

  let url = await validateUrl(rawUrl.trim());
  let response;
  for (let hop = 0; ; hop++) {
    try {
      response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(WEB_FETCH_TIMEOUT_MS),
        headers: {
          "user-agent": "agent-gateway/0.5 web_fetch (public page reader)",
          accept: "text/html, text/plain, application/json;q=0.9, */*;q=0.1",
        },
      });
    } catch (err) {
      const reason =
        err?.name === "TimeoutError" || err?.name === "AbortError"
          ? `timed out after ${WEB_FETCH_TIMEOUT_MS / 1000}s`
          : err?.cause?.code || err?.message || "network error";
      throw new Error(`fetch failed for ${url.hostname}: ${reason}`);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`fetch failed: ${response.status} redirect with no Location header`);
      }
      if (hop >= WEB_FETCH_MAX_REDIRECTS) {
        throw new Error(`fetch failed: more than ${WEB_FETCH_MAX_REDIRECTS} redirects`);
      }
      // Re-validate the redirect target from scratch, private hosts included.
      url = await validateUrl(new URL(location, url).href);
      continue;
    }
    break;
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const { buffer, truncated: bodyTruncated } = await readBodyCapped(response);
  const rawText = buffer.toString("utf8");

  let text;
  let kind;
  if (contentType.includes("text/html") || contentType.includes("application/xhtml")) {
    text = htmlToText(rawText);
    kind = "html, tags/scripts/styles stripped";
  } else if (
    contentType.includes("text/plain") ||
    contentType.includes("application/json") ||
    contentType.includes("+json")
  ) {
    text = rawText.trim();
    kind = contentType.split(";")[0] || "text";
  } else if (contentType.startsWith("text/")) {
    text = rawText.trim();
    kind = contentType.split(";")[0];
  } else {
    throw new Error(
      `unsupported content type ${JSON.stringify(contentType || "(none)")} at ${url.hostname}; ` +
        "web_fetch only returns HTML, plain text, or JSON",
    );
  }

  let textTruncated = false;
  if (text.length > WEB_FETCH_MAX_TEXT_CHARS) {
    text = text.slice(0, WEB_FETCH_MAX_TEXT_CHARS);
    textTruncated = true;
  }

  const lines = [
    `[fetched ${url.href} — HTTP ${response.status}, ${kind}, ${buffer.length} byte(s) read]`,
    "",
    text || "(page contained no readable text)",
  ];
  if (bodyTruncated) {
    lines.push(
      "",
      `[response body truncated at ${WEB_FETCH_MAX_RESPONSE_BYTES} bytes; the rest was not read]`,
    );
  }
  if (textTruncated) {
    lines.push("", `[returned text truncated at ${WEB_FETCH_MAX_TEXT_CHARS} characters]`);
  }
  return lines.join("\n");
}
