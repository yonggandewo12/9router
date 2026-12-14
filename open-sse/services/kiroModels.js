/**
 * Kiro model catalog fetcher.
 *
 * Calls AWS CodeWhisperer's `ListAvailableModels` endpoint to get the live
 * catalog for an authenticated Kiro account, then expands each upstream model
 * into 9router-shaped variants:
 *
 *   {upstream}                          - base model
 *   {upstream}-thinking                 - same model, thinking on at request time
 *   {upstream}-agentic                  - same model, chunked-write prompt prepended
 *   {upstream}-thinking-agentic         - both
 *
 * The `-thinking` and `-agentic` suffixes do not exist on the Kiro upstream
 * API. They are 9router fictions and the `openai-to-kiro` translator strips
 * them before the request leaves this process.
 *
 * The runtime UA is built to match what Kiro IDE itself sends, because the
 * upstream rejects requests with malformed `User-Agent` headers (returns 400
 * "format of value 'os/win/10 lang/js ...' is invalid").
 */

import { v4 as uuidv4 } from "uuid";
import { createHash } from "crypto";
import { refreshKiroToken } from "./tokenRefresh.js";
import { buildKiroIdentityHeaders } from "../shared/kiroIdentity.js";
import { AWS_REGION_PATTERN } from "../config/awsConstants.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { readResponseTextLimited } from "../utils/fetchTimeout.js";

const DEFAULT_REGION = "us-east-1";
const FETCH_TIMEOUT_MS = 30_000;
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes per credential
const CACHE_MAX_ENTRIES = 64;
const NEGATIVE_TTL_MS = 30_000;
const NEGATIVE_MAX_ENTRIES = 64;
/** @type {Map<string, { expiresAt: number, models: any[] }>} */
const catalogCache = new Map();
const catalogInflight = new Map();
const catalogNegative = new Map();

/**
 * Strip the `-agentic` and/or `-thinking` suffixes from a synthetic id, if
 * any. Used only for display naming when a Kiro upstream id happens to look
 * synthetic (defensive).
 */
function stripSyntheticSuffixes(id) {
  let out = id;
  if (out.endsWith("-agentic")) out = out.slice(0, -"-agentic".length);
  if (out.endsWith("-thinking")) out = out.slice(0, -"-thinking".length);
  return out;
}

/**
 * Extract region from a profileArn like
 *   arn:aws:codewhisperer:us-east-1:123456789012:profile/ABC
 */
function regionFromProfileArn(profileArn) {
  if (!profileArn || typeof profileArn !== "string") return DEFAULT_REGION;
  const parts = profileArn.split(":");
  const region = parts.length >= 4 ? parts[3] : "";
  // The region is spliced into the hostname that receives the bearer token, and
  // profileArn is unschema'd providerSpecificData: a segment carrying "/" or "#"
  // would move the host (q.x.attacker.tld/#.amazonaws.com resolves to
  // x.attacker.tld) and ship the token there. Only a real region shape passes.
  return AWS_REGION_PATTERN.test(region) ? region : DEFAULT_REGION;
}

/**
 * Build the per-account fingerprint headers Kiro upstream validates.
 * Keyed off whatever stable identifier we have for this credential, so the
 * same account always presents the same machineId.
 */
function buildKiroFingerprintHeaders(credentials) {
  return {
    ...buildKiroIdentityHeaders(credentials, "runtime"),
    "x-amzn-kiro-agent-mode": "vibe",
    "x-amzn-codewhisperer-optout": "true",
    "amz-sdk-request": "attempt=1; max=1",
    "amz-sdk-invocation-id": uuidv4(),
    "Accept": "application/json"
  };
}

/**
 * Build the synthetic 9router variant set for a single upstream Kiro model.
 *
 * Returns objects shaped for `PROVIDER_MODELS` (`{ id, name }`) so they can
 * be slotted directly into the existing model registry.
 *
 * The `auto` model is special: Kiro picks the underlying model server-side,
 * so the chunked-write `-agentic` prompt is not meaningful (the prompt
 * targets coding-agent file writes). Match CLIProxyAPIPlus and skip
 * `-agentic` / `-thinking-agentic` for `auto`.
 */
function buildVariants(upstream, displayName) {
  const safeUpstream = stripSyntheticSuffixes(upstream);
  const display = displayName || `Kiro ${safeUpstream}`;
  const isAuto = safeUpstream === "auto";

  const variants = [
    {
      id: safeUpstream,
      name: display,
      capabilities: { thinking: false, agentic: false }
    },
    {
      id: `${safeUpstream}-thinking`,
      name: `${display} (Thinking)`,
      capabilities: { thinking: true, agentic: false }
    }
  ];

  if (!isAuto) {
    variants.push({
      id: `${safeUpstream}-agentic`,
      name: `${display} (Agentic)`,
      capabilities: { thinking: false, agentic: true }
    });
    variants.push({
      id: `${safeUpstream}-thinking-agentic`,
      name: `${display} (Thinking + Agentic)`,
      capabilities: { thinking: true, agentic: true }
    });
  }

  return variants;
}

/**
 * Format the human-friendly display name for a Kiro model, including the
 * rate multiplier when it is something other than 1.0x.
 */
function formatDisplayName(modelName, modelId, rateMultiplier) {
  const base = (modelName || modelId || "Kiro").trim();
  const rate = Number(rateMultiplier);
  if (!Number.isFinite(rate) || Math.abs(rate - 1.0) < 1e-9 || rate <= 0) {
    return `Kiro ${base}`;
  }
  // Locale-independent decimal formatting.
  const rateStr = rate.toFixed(1).replace(",", ".");
  return `Kiro ${base} (${rateStr}x credit)`;
}

/**
 * Fetch the raw model catalog from Kiro. Returns the array under `.models`
 * from the API response, or throws on network/HTTP error.
 */
async function fetchKiroCatalogRaw(credentials, signal, proxyOptions = null) {
  const profileArn = credentials?.providerSpecificData?.profileArn || "";
  const region = regionFromProfileArn(profileArn);
  // Mirror the TokenType decision used by the executor, CreateResponse and
  // usage call sites: API-key credentials are account-bound with a null
  // profileArn by design, so the request must identify as API_KEY (and omit
  // profileArn, like KiroService.validateApiKey) — without it upstream reads
  // the call as an OAuth request and answers 400 "Invalid profileArn" (#6000).
  // External-IdP tokens likewise need EXTERNAL_IDP to bind to their profile.
  const authMethod = credentials?.providerSpecificData?.authMethod;
  const isApiKey = authMethod === "api_key";
  const isExternalIdp = authMethod === "external_idp";
  const params = new URLSearchParams();
  params.set("origin", "AI_EDITOR");
  if (profileArn && !isApiKey) params.set("profileArn", profileArn);
  const url = `https://q.${region}.amazonaws.com/ListAvailableModels?${params.toString()}`;

  const headers = {
    ...buildKiroFingerprintHeaders(credentials),
    "Authorization": `Bearer ${credentials?.accessToken || ""}`,
    ...(isApiKey
      ? { "TokenType": "API_KEY" }
      : isExternalIdp
        ? { "TokenType": "EXTERNAL_IDP" }
        : {})
  };

  const controller = new AbortController();
  if (signal?.aborted) controller.abort(signal.reason);
  const timer = setTimeout(() => controller.abort("timeout"), FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort(signal.reason);
  if (signal && !signal.aborted && typeof signal.addEventListener === "function") {
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const response = await proxyAwareFetch(url, {
      method: "GET",
      headers,
      signal: controller.signal
    }, proxyOptions);

    if (!response.ok) {
      const text = await readResponseTextLimited(response);
      const err = new Error(`Kiro ListAvailableModels ${response.status}: ${text || response.statusText}`);
      err.status = response.status;
      err.body = text;
      throw err;
    }

    const data = await response.json();
    const models = Array.isArray(data?.models) ? data.models : [];
    return models;
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === "function") {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * Build a stable cache key for a Kiro credential. Uses the most stable id we
 * have available so different login sessions for the same account share a
 * cache entry.
 */
function cacheKey(credentials) {
  const psd = credentials?.providerSpecificData || {};
  const seed =
    psd.profileArn
    || psd.clientId
    || credentials?.refreshToken
    || credentials?.accessToken
    || "anonymous";
  return createHash("sha256").update(`kiro:${seed}`).digest("hex");
}

/**
 * Resolve the live Kiro model catalog for a credential and expand each entry
 * into 9router variants (`-thinking`, `-agentic`, `-thinking-agentic`).
 *
 * On any error (network, 4xx, 5xx), returns `null` so callers can fall back
 * to the static catalog without taking down the dashboard or `/v1/models`.
 *
 * @param {object} credentials Connection record (accessToken, refreshToken,
 *   providerSpecificData {profileArn, authMethod, clientId, clientSecret, region})
 * @param {object} [options]
 * @param {boolean} [options.forceRefresh] Bypass the per-credential cache.
 * @param {object}  [options.log] Logger.
 * @param {function} [options.onCredentialsRefreshed] Persist refreshed token
 *   back to your credential store. Called with `{ accessToken, refreshToken,
 *   expiresIn }` whenever a 401 triggers a token refresh.
 * @returns {Promise<{ models: object[], rawModels: object[] } | null>}
 */
async function fetchAndExpandKiroModels(credentials, options = {}) {
  if (!credentials || !credentials.accessToken) {
    options.log?.debug?.("KIRO_MODELS", "No accessToken; skipping live fetch");
    return null;
  }

  let raw;
  try {
    raw = await fetchKiroCatalogRaw(credentials, options.signal, options.proxyOptions);
  } catch (err) {
    if (err && err.status === 401 && credentials.refreshToken) {
      options.log?.info?.("KIRO_MODELS", "Got 401 from Kiro; refreshing token");
      const refreshed = await refreshKiroToken(
        credentials.refreshToken,
        credentials.providerSpecificData,
        options.log,
        options.proxyOptions
      );
      if (refreshed?.accessToken) {
        const next = { ...credentials, ...refreshed };
        if (typeof options.onCredentialsRefreshed === "function") {
          try { await options.onCredentialsRefreshed(refreshed); } catch (e) {
            options.log?.warn?.("KIRO_MODELS", `onCredentialsRefreshed failed: ${e?.message || e}`);
          }
        }
        try {
          raw = await fetchKiroCatalogRaw(next, options.signal, options.proxyOptions);
          // Update the in-memory credential reference too so retry logic uses
          // the fresh token consistently.
          credentials.accessToken = next.accessToken;
          if (next.refreshToken) credentials.refreshToken = next.refreshToken;
        } catch (err2) {
          options.log?.warn?.("KIRO_MODELS", `Retry after refresh failed: ${err2?.message || err2}`);
          return null;
        }
      } else {
        options.log?.warn?.("KIRO_MODELS", "Token refresh did not return accessToken");
        return null;
      }
    } else {
      options.log?.warn?.("KIRO_MODELS", `ListAvailableModels failed: ${err?.message || err}`);
      return null;
    }
  }

  const expanded = [];
  for (const m of raw) {
    if (!m || typeof m !== "object") continue;
    const upstreamId = m.modelId || m.id;
    if (!upstreamId) continue;
    const display = formatDisplayName(m.modelName, upstreamId, m.rateMultiplier);
    const ctx = Number(m?.tokenLimits?.maxInputTokens) || 200_000;
    for (const v of buildVariants(upstreamId, display)) {
      expanded.push({
        ...v,
        // Carry over context window + raw upstream metadata so the caller
        // (e.g. the dashboard models endpoint) can render it.
        contextLength: ctx,
        rateMultiplier: Number.isFinite(Number(m.rateMultiplier)) ? Number(m.rateMultiplier) : 1.0,
        upstreamModelId: upstreamId,
        description: m.description || ""
      });
    }
  }

  const now = Date.now();
  for (const [key, cached] of catalogCache) {
    if (cached.expiresAt <= now) catalogCache.delete(key);
  }
  catalogCache.set(cacheKey(credentials), {
    expiresAt: now + CACHE_TTL_MS,
    models: expanded,
    rawModels: raw
  });
  while (catalogCache.size > CACHE_MAX_ENTRIES) {
    catalogCache.delete(catalogCache.keys().next().value);
  }

  return { models: expanded, rawModels: raw };
}

function raceCaller(task, signal) {
  if (!signal) return task;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function pruneNegativeCache(now = Date.now()) {
  for (const [key, expiresAt] of catalogNegative) {
    if (expiresAt <= now) catalogNegative.delete(key);
  }
  while (catalogNegative.size > NEGATIVE_MAX_ENTRIES) {
    catalogNegative.delete(catalogNegative.keys().next().value);
  }
}

function cacheNegative(key) {
  pruneNegativeCache();
  catalogNegative.delete(key);
  catalogNegative.set(key, Date.now() + NEGATIVE_TTL_MS);
  pruneNegativeCache();
}

export async function resolveKiroModels(credentials, options = {}) {
  if (!credentials?.accessToken) return null;
  const key = cacheKey(credentials);
  const now = Date.now();
  if (!options.forceRefresh) {
    pruneNegativeCache(now);
    const cached = catalogCache.get(key);
    if (cached?.expiresAt > now) return { models: cached.models, rawModels: cached.rawModels };
    if ((catalogNegative.get(key) || 0) > now) return null;
  }
  let task = catalogInflight.get(key);
  if (!task) {
    task = fetchAndExpandKiroModels(credentials, { ...options, signal: null }).then((result) => {
      if (!result) cacheNegative(key);
      else catalogNegative.delete(key);
      return result;
    }).finally(() => {
      if (catalogInflight.get(key) === task) catalogInflight.delete(key);
    });
    catalogInflight.set(key, task);
  }
  try {
    return await raceCaller(task, options.signal);
  } catch (error) {
    if (options.signal?.aborted) return null;
    options.log?.warn?.("KIRO_MODELS", `ListAvailableModels failed: ${error?.message || error}`);
    return null;
  }
}

/**
 * Drop any cached catalog for this credential. Call this after rotating /
 * importing tokens so the next fetch is fresh.
 */
export function invalidateKiroModelCache(credentials) {
  if (!credentials) return;
  const key = cacheKey(credentials);
  catalogCache.delete(key);
  catalogNegative.delete(key);
}

/**
 * Drop the entire in-memory cache. Mostly for tests / manual debug.
 */
export function clearKiroModelCache() {
  catalogCache.clear();
  catalogNegative.clear();
  catalogInflight.clear();
}
