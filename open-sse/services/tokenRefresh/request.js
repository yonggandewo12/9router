import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { connectTimeoutGuard, needsProxyAwareFetch } from "../../utils/fetchTimeout.js";
import { TOKEN_REFRESH_CONNECT_TIMEOUT_MS, TOKEN_REFRESH_TOTAL_TIMEOUT_MS } from "./constants.js";

/**
 * OAuth refresh is a small request: bound both the wait for headers and the
 * complete response body. The total signal stays attached after headers so a
 * peer cannot answer 200 and then hold the refresh promise open forever.
 */
export async function fetchTokenRefresh(url, init = {}, proxyOptions = null) {
  const total = new AbortController();
  const timeoutError = new Error("token refresh total timeout");
  const totalTimer = setTimeout(() => total.abort(timeoutError), TOKEN_REFRESH_TOTAL_TIMEOUT_MS);
  totalTimer.unref?.();
  const guard = connectTimeoutGuard(
    total.signal,
    TOKEN_REFRESH_CONNECT_TIMEOUT_MS,
  );
  const signal = init.signal
    ? AbortSignal.any([init.signal, guard.signal])
    : guard.signal;
  let headerTimer;
  try {
    return await Promise.race([
      (needsProxyAwareFetch(proxyOptions) ? proxyAwareFetch(url, { ...init, signal }, proxyOptions) : fetch(url, { ...init, signal })),
      new Promise((_, reject) => {
        headerTimer = setTimeout(() => reject(new Error("token refresh connect timeout")), TOKEN_REFRESH_CONNECT_TIMEOUT_MS);
        headerTimer.unref?.();
      }),
    ]);
  } catch (error) {
    if (total.signal.aborted) throw total.signal.reason ?? timeoutError;
    throw guard.settleError(error);
  } finally {
    clearTimeout(headerTimer);
    // Only the header wait ends here. total.signal remains attached to the body.
    guard.clear();
  }
}
