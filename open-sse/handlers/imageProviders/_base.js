// Shared helpers for image provider adapters
import { FETCH_CONNECT_TIMEOUT_MS, MEDIA_DOWNLOAD_MAX_BYTES } from "../../config/runtimeConfig.js";
import { fetchPublic } from "../../../src/shared/utils/ssrfGuard.js";
import { needsProxyAwareFetch } from "../../utils/fetchTimeout.js";
import { tlsPolicyFromProxyOptions } from "../../utils/tlsTrust.js";

export const POLL_INTERVAL_MS = 1500;
export const POLL_TIMEOUT_MS = 120000;

export const sleep = (ms, signal = null) => new Promise((resolve, reject) => {
  if (signal?.aborted) {
    reject(signal.reason);
    return;
  }
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener?.("abort", onAbort);
    resolve();
  }, ms);
  signal?.addEventListener("abort", onAbort, { once: true });
});

// Map OpenAI size to provider-specific aspect ratio
export function sizeToAspectRatio(size) {
  if (!size || typeof size !== "string") return "1:1";
  const map = {
    "1024x1024": "1:1",
    "1024x1792": "9:16",
    "1792x1024": "16:9",
    "1024x1536": "2:3",
    "1536x1024": "3:2",
  };
  return map[size] || "1:1";
}

async function cancelBody(body) {
  try { await body?.cancel?.(); } catch { /* best effort */ }
}

export async function readMediaLimited(res) {
  const contentLength = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MEDIA_DOWNLOAD_MAX_BYTES) {
    await cancelBody(res.body);
    throw new Error("Media download too large");
  }

  // A normal fetch Response always exposes a reader. Read incrementally so an
  // absent/lying Content-Length cannot grow memory without bound.
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    let exceeded = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > MEDIA_DOWNLOAD_MAX_BYTES) {
          exceeded = true;
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* already released */ }
    }
    if (exceeded) throw new Error("Media download too large");
    return Buffer.concat(chunks, received);
  }

  // Compatibility for minimal Response polyfills without a streaming body.
  const buf = await res.arrayBuffer();
  if (buf.byteLength > MEDIA_DOWNLOAD_MAX_BYTES) {
    await cancelBody(res.body);
    throw new Error("Media download too large");
  }
  return Buffer.from(buf);
}

// Fetch a provider-returned URL → base64. Every redirect hop is revalidated by
// fetchPublic; the proxy implementation is injected so validation still applies
// when the connection is configured to leave through a proxy.
export async function urlToBase64(url, proxyOptions = null, signal = null) {
  // Not a streaming job, so the whole download is bounded — headers and body alike.
  // A CDN that accepts and then stalls would otherwise hold the client request open.
  const downloadSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS)])
    : AbortSignal.timeout(FETCH_CONNECT_TIMEOUT_MS);
  let fetchImpl;
  if (needsProxyAwareFetch(proxyOptions)) {
    const { proxyAwareFetch } = await import("../../utils/proxyFetch.js");
    fetchImpl = (target, init) => proxyAwareFetch(target, init, proxyOptions);
  }
  // fetchPublic builds the DNS-pinned transport, and that dispatcher outranks
  // proxyAwareFetch's TLS handling — so the node's CA rides on this call, not only
  // on proxyOptions.
  const res = await fetchPublic(url, { signal: downloadSignal }, {
    fetchImpl,
    tls: tlsPolicyFromProxyOptions(proxyOptions),
  });
  if (!res.ok) {
    await cancelBody(res.body);
    throw new Error(`Failed to fetch image: ${res.status}`);
  }
  const buf = await readMediaLimited(res);
  if (downloadSignal.aborted) throw downloadSignal.reason;
  return buf.toString("base64");
}

const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

// Keep the original payload for API responses, but persist only verified counters.
export function readImageUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokenCount;
  const output = raw.output_tokens ?? raw.completion_tokens ?? raw.candidatesTokenCount;
  if (!isTokenCount(input) || !isTokenCount(output)) return null;

  const tokens = { prompt_tokens: input, completion_tokens: output };
  const total = raw.total_tokens ?? raw.totalTokenCount ?? (input + output);
  const cached = raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cachedContentTokenCount;
  const reasoning = raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? raw.thoughtsTokenCount;
  if (isTokenCount(total)) tokens.total_tokens = total;
  if (isTokenCount(cached)) tokens.cached_tokens = cached;
  if (isTokenCount(reasoning)) tokens.reasoning_tokens = reasoning;
  return { reported: raw, tokens };
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}
