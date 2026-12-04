// Shared undici agent for long-lived LM Studio / MCP streams.
// Node's default fetch (undici) uses headersTimeout=300s and bodyTimeout=300s, which kills a
// prompt that thinks for more than 5 minutes or has a long quiet gap mid-stream.
// 0 = no timeout. User Stop still works through the request's AbortController.
// Tests may set LMW_FETCH_HEADERS_TIMEOUT_MS / LMW_FETCH_BODY_TIMEOUT_MS (milliseconds).
import { Agent } from "undici";

function envMs(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export const lmsAgentOptions = {
  headersTimeout: envMs("LMW_FETCH_HEADERS_TIMEOUT_MS", 0),
  bodyTimeout: envMs("LMW_FETCH_BODY_TIMEOUT_MS", 0),
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 10 * 60_000,
  connections: 16,
  connect: { timeout: 30_000 },
};

export const lmsAgent = new Agent(lmsAgentOptions);

export function longFetch(url, opts = {}) {
  const { dispatcher, ...rest } = opts;
  return fetch(url, { ...rest, dispatcher: dispatcher || lmsAgent });
}

// Node's HTTP server also defaults requestTimeout to 300s, which would cut off a long
// SSE attachment or a proxied LM Studio stream.
export function applyServerTimeouts(server) {
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
}

export function describeUpstreamError(e) {
  if (!e) return "Unknown error";
  if (e.name === "AbortError" || e.code === "ABORT_ERR") return null; // caller stopped it
  const msg = String(e.message || e);
  const code = String(e.cause?.code || e.code || e.cause?.name || e.name || "");
  const all = code + " " + msg;
  if (/HEADERS_TIMEOUT|HeadersTimeout/i.test(all)) {
    return "LM Studio took too long to start responding (the connection timed out waiting for headers).";
  }
  if (/BODY_TIMEOUT|BodyTimeout/i.test(all)) {
    return "LM Studio went silent mid-reply (the connection timed out waiting for the next token).";
  }
  if (/ECONNREFUSED/i.test(all)) return `Couldn't reach LM Studio${e.cause?.address ? " at " + e.cause.address : ""}: connection refused. Is the server running?`;
  if (/ECONNRESET|UND_ERR_SOCKET|other side closed|UND_ERR_CONNECT/i.test(all)) {
    return "LM Studio closed the connection before the reply finished.";
  }
  if (/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/i.test(all)) return "Timed out connecting to LM Studio.";
  return msg;
}
