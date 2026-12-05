import { FETCH_CONNECT_TIMEOUT_MS, UPSTREAM_ERROR_BODY_MAX_BYTES } from "../config/runtimeConfig.js";

/**
 * Abort guard for the wait on response HEADERS.
 *
 * An upstream that completes the handshake and then goes silent holds the client
 * request, its socket and its account concurrency slot open until the OS gives up.
 * Every lane that calls fetch itself needs this; three of them hand-rolled their own
 * copy, which is why it lives here.
 *
 * The bound ends at headers — a legitimately slow job (image generation, a long
 * non-streaming completion) must not be cut off mid-body, so `clear()` runs as soon
 * as the response object exists.
 *
 * A caller-supplied signal is merged, never replaced: dropping it would unhook the
 * lane from client disconnects.
 */
export function connectTimeoutGuard(signal = null, timeoutMs = FETCH_CONNECT_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timeoutError = new Error("fetch connect timeout");
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(timeoutError);
  }, timeoutMs);

  return {
    signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal,
    get timedOut() { return timedOut; },
    clear() { clearTimeout(timer); },
    // Our own ceiling must not be reported as a client cancellation — chatCore maps
    // AbortError to 499 and skips the provider-error path, which would hide a dead
    // upstream instead of cooling the account down.
    settleError(error) { return timedOut ? timeoutError : error; },
  };
}

export function hasConfiguredProxy(proxyOptions) {
  if (!proxyOptions) return false;
  if (proxyOptions.source) {
    return !["none", "error"].includes(proxyOptions.source) || proxyOptions.strictProxy === true;
  }
  return Boolean(
    proxyOptions.vercelRelayUrl
    || proxyOptions.proxyPoolId
    || proxyOptions.enabled === true
    || proxyOptions.connectionProxyEnabled === true
    || proxyOptions.url
    || proxyOptions.connectionProxyUrl
    || proxyOptions.strictProxy === true
  );
}

// True when the request cannot go through the bare global fetch: either a proxy
// is configured, or the connection carries a per-endpoint TLS policy (a CA or
// skip-verification). Both are applied only by proxyAwareFetch.
export function needsProxyAwareFetch(proxyOptions) {
  return hasConfiguredProxy(proxyOptions)
    || Boolean(proxyOptions?.tlsCa)
    || proxyOptions?.tlsInsecure === true;
}

export async function readResponseTextLimited(response, maxBytes = UPSTREAM_ERROR_BODY_MAX_BYTES) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    return String((await response?.text?.()) || "");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let received = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      const previous = received - value.byteLength;
      if (received > maxBytes) {
        const remaining = Math.max(0, maxBytes - previous);
        if (remaining) text += decoder.decode(value.subarray(0, remaining), { stream: true });
        truncated = true;
        try { await reader.cancel(); } catch { /* noop */ }
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    if (!truncated) text += decoder.decode();
  } catch {
    // Error-body inspection is best-effort; preserve the prefix already read.
  } finally {
    try { reader.releaseLock(); } catch { /* noop */ }
  }
  return truncated ? `${text}\n[upstream error body truncated]` : text;
}

/**
 * fetch() bounded to the wait for response headers. See connectTimeoutGuard.
 */
export async function fetchWithConnectTimeout(url, init = {}, timeoutMs = FETCH_CONNECT_TIMEOUT_MS, proxyOptions = null) {
  const guard = connectTimeoutGuard(init.signal, timeoutMs);
  const requestInit = { ...init, signal: guard.signal };
  try {
    if (needsProxyAwareFetch(proxyOptions)) {
      const { proxyAwareFetch } = await import("../utils/proxyFetch.js");
      return await proxyAwareFetch(url, requestInit, proxyOptions);
    }
    return await fetch(url, requestInit);
  } catch (error) {
    throw guard.settleError(error);
  } finally {
    guard.clear();
  }
}
