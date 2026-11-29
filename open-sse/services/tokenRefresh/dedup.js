import { TOKEN_REFRESH_TOTAL_TIMEOUT_MS } from "./constants.js";

const REFRESH_RESULT_TTL_MS = 10_000;
const refreshDedupCache = new Map();

export async function dedupRefresh(provider, oldToken, fn, log) {
  if (!oldToken) return fn();
  const key = `${provider}:${oldToken}`;
  const hit = refreshDedupCache.get(key);
  if (hit) {
    if (hit.promise) {
      log?.info?.("TOKEN_REFRESH", `Reusing in-flight refresh for ${provider}`);
      return hit.promise;
    }
    if (hit.expiresAt > Date.now()) {
      log?.info?.("TOKEN_REFRESH", `Reusing recent refresh result for ${provider}`);
      return hit.result;
    }
    refreshDedupCache.delete(key);
  }
  const entry = { promise: null };
  const controller = new AbortController();
  let timer;
  const promise = (async () => {
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => fn({ signal: controller.signal })),
        new Promise((resolve) => {
          // Abort first so a transport that honors signals cannot finish a
          // rotation after this key has already been abandoned. A transport
          // that ignores abort still cannot publish into the dedup cache.
          timer = setTimeout(() => {
            controller.abort(new Error("token refresh total timeout"));
            resolve(null);
          }, TOKEN_REFRESH_TOTAL_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
      // null/false are soft failures, not reusable refresh results.
      if (result) {
        const cached = { result, expiresAt: Date.now() + REFRESH_RESULT_TTL_MS };
        refreshDedupCache.set(key, cached);
        const sweep = setTimeout(() => {
          if (refreshDedupCache.get(key) === cached) refreshDedupCache.delete(key);
        }, REFRESH_RESULT_TTL_MS);
        sweep.unref?.();
      }
      return result;
    } finally {
      clearTimeout(timer);
      if (refreshDedupCache.get(key) === entry) refreshDedupCache.delete(key);
    }
  })();
  entry.promise = promise;
  refreshDedupCache.set(key, entry);
  return promise;
}
