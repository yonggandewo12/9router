/**
 * Qoder model catalog fetcher.
 *
 * Calls /algo/api/v2/model/list (COSY-signed) on the inference host to get
 * the live catalog for an authenticated Qoder account, then caches the
 * per-model `model_config` blocks by key. Chat requests later look up the
 * exact server-published metadata for the model they want — Qoder's chat
 * endpoint silently downgrades to a different model when the wrong
 * model_config is sent.
 *
 * On any error the live cache stays empty and chatExecuteCall surfaces the
 * problem to the user as "model config not yet fetched, retry shortly".
 *
 * PAT (Personal Access Token, pt-...) connections: a PAT cannot sign COSY
 * requests directly, so we exchange it for a short-lived job token (jt-...)
 * via the region's jobToken/exchange endpoint (plain JSON POST), then use
 * that job token for signing. On intl, job-token traffic must hit api2.qoder.sh —
 * api3 rejects jt- with "Login expired" (403); CN serves it from the same
 * gateway host.
 *
 * The region (intl/cn) is derived from credentials.provider (or an explicit
 * options.region override) so the same catalog logic works for both sites.
 */

import { createHash } from "crypto";

import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { buildCosyHeaders } from "../shared/qoder/cosy.js";
import {
  QODER_IDE_VERSION,
  QODER_CLIENT_TYPE,
  qoderRegionOf,
  qoderJobTokenExchangeUrl,
  qoderUserInfoUrl,
  qoderInferenceBase,
  QODER_STATIC_MODEL_CONFIGS,
} from "../shared/qoder/constants.js";

const FETCH_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1h, same as the Kiro catalog

const PAT_PREFIX = "pt-";

/**
 * The credential itself was rejected (expired login, revoked token). Distinct
 * from a transport/shape failure: callers map this to a 401 so chatCore's
 * refresh-on-401 path and the account lock engage, instead of the request-scoped
 * 400 rule that leaves a dead connection showing "active".
 */
export class QoderAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "QoderAuthError";
  }
}

// PAT → job-token cache: a job token is short-lived (24h), so we keep it per
// PAT and re-exchange once it is within 5 minutes of expiry.
const PAT_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const PAT_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export function isQoderPat(token) {
  return typeof token === "string" && token.startsWith(PAT_PREFIX);
}

/** @type {Map<string, { accessToken: string, userId: string, expiresAt: number }>} */
const patJobCache = new Map();
const patJobInflight = new Map();

/** @type {Map<string, { expiresAt: number, models: any[], rawConfigs: Map<string, object>, fetched: boolean }>} */
const catalogCache = new Map();

/**
 * In-flight fetch promises keyed by cacheKey. Concurrent first-time
 * callers (parallel chat windows) all observe the same Promise so we
 * fan-out exactly one upstream request per credential per miss.
 * @type {Map<string, Promise<{ expiresAt: number, models: any[], rawConfigs: Map<string, object>, fetched: boolean } | null>>}
 */
const inflight = new Map();

// Internal credential/catalog tasks are shared by account. Cancellation belongs
// to the caller: passing one caller's signal into the shared transport lets that
// one disconnect reject the task for every other waiter.
function withCallerSignal(task, signal) {
  if (!signal) return task;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Exchange a Qoder PAT (pt-...) for a short-lived job token (jt-...).
 * This endpoint is plain JSON POST — NOT COSY-signed.
 */
async function exchangeJobToken(pat, proxyOptions = null, signal = null, region = "intl") {
  const res = await proxyAwareFetch(
    qoderJobTokenExchangeUrl(region),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "qodercli/1.0.0",
        "Cosy-Version": QODER_IDE_VERSION,
        "Cosy-ClientType": QODER_CLIENT_TYPE,
      },
      body: JSON.stringify({ personal_token: pat }),
      signal: signal || AbortSignal.timeout(10_000),
    },
    proxyOptions,
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`qoder PAT exchange failed: ${res.status} ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  if (!data.token) throw new Error("qoder PAT exchange returned no job token");

  let expiresAt = Date.now() + PAT_DEFAULT_TTL_MS;
  if (data.expires_at) {
    const parsed = Date.parse(data.expires_at);
    if (!Number.isNaN(parsed)) expiresAt = parsed;
  } else if (typeof data.expires_in === "number" && data.expires_in > 0) {
    expiresAt = Date.now() + data.expires_in;
  }
  return { jobToken: data.token, jobRefreshToken: data.refresh_token || "", expiresAt };
}

/**
 * Resolve the Qoder userId for a job token (needed for COSY signing).
 * Returns "" on any failure — callers fall back to the stored userId.
 */
async function fetchUserIdForJobToken(jobToken, proxyOptions = null, signal = null, region = "intl") {
  try {
    const res = await proxyAwareFetch(
      qoderUserInfoUrl(region),
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${jobToken}`,
          Accept: "application/json",
          "User-Agent": "qodercli/1.0.0",
        },
        signal: signal || AbortSignal.timeout(10_000),
      },
      proxyOptions,
    );
    if (!res.ok) return "";
    const data = await res.json().catch(() => ({}));
    return data.id || data.userId || data.user_id || "";
  } catch {
    return "";
  }
}

/**
 * Resolve a PAT to a job-token credential, cached per-PAT-per-region.
 */
async function resolvePatCredential(pat, proxyOptions = null, region = "intl") {
  const cacheKey = `${region}:${createHash("sha256").update(pat).digest("hex")}`;
  const cached = patJobCache.get(cacheKey);
  if (cached && cached.expiresAt - Date.now() > PAT_REFRESH_BUFFER_MS) return cached;
  const running = patJobInflight.get(cacheKey);
  if (running) return running;

  const task = (async () => {
    const { jobToken, expiresAt } = await exchangeJobToken(pat, proxyOptions, null, region);
    const userId = await fetchUserIdForJobToken(jobToken, proxyOptions, null, region);
    const resolved = { accessToken: jobToken, userId, expiresAt };
    const now = Date.now();
    for (const [key, entry] of patJobCache) {
      if (entry.expiresAt <= now) patJobCache.delete(key);
    }
    patJobCache.set(cacheKey, resolved);
    return resolved;
  })().finally(() => {
    if (patJobInflight.get(cacheKey) === task) patJobInflight.delete(cacheKey);
  });
  patJobInflight.set(cacheKey, task);
  return task;
}

/**
 * Resolve connection credentials to COSY-signable form:
 *   - PAT (pt-...) connections → exchanged to a job token (jt-...) + userId
 *   - everything else → passed through unchanged
 *
 * Region defaults to the one implied by credentials.provider (qoder-cn → cn).
 */
export async function resolveQoderCredentials(credentials, proxyOptions = null, signal = null, region) {
  const raw = credentials?.apiKey || credentials?.accessToken;
  if (isQoderPat(raw)) {
    const effRegion = region || qoderRegionOf(credentials?.provider);
    const resolved = await withCallerSignal(resolvePatCredential(raw, proxyOptions, effRegion), signal);
    return {
      ...credentials,
      accessToken: resolved.accessToken,
      apiKey: undefined,
      providerSpecificData: {
        authMethod: "pat",
        ...(credentials?.providerSpecificData || {}),
        userId: resolved.userId || credentials?.providerSpecificData?.userId || "",
        machineId: credentials?.providerSpecificData?.machineId || "",
      },
    };
  }
  return credentials;
}

/**
 * Stable cache key per credential+region (so different login sessions for the
 * same account share an entry, and the same PAT on both sites stays apart).
 */
function cacheKey(credentials) {
  const psd = credentials?.providerSpecificData || {};
  const seed = psd.userId || credentials?.refreshToken || credentials?.accessToken || "anonymous";
  const region = qoderRegionOf(credentials?.provider);
  return createHash("sha256").update(`qoder:${region}:${seed}`).digest("hex");
}

/**
 * Strip credential -> COSY creds for buildCosyHeaders.
 */
function cosyCredsFromConnection(credentials) {
  const psd = credentials?.providerSpecificData || {};
  return {
    userId: psd.userId,
    authToken: credentials.accessToken,
    name: credentials.displayName || "",
    email: credentials.email || "",
    machineId: psd.machineId || "",
  };
}

/**
 * Fetch the live model list for this credential. Returns:
 *   { models: [{ id, name, contextLength, isVL, isReasoning, ... }, ...],
 *     rawConfigs: Map<modelKey, modelConfigObject> }
 * or `null` on any error.
 */
async function fetchQoderCatalogRaw(credentials, signal, proxyOptions = null, region = "intl") {
  const creds = cosyCredsFromConnection(credentials);
  if (!creds.userId || !creds.authToken) return null;

  // Intl job-token traffic is rejected by api3 ("Login expired" 403) — the
  // official qodercli serves it from api2 instead; CN uses the single gateway.
  const modelListUrl = `${qoderInferenceBase(credentials, region)}/algo/api/v2/model/list`;

  const headers = {
    Accept: "application/json",
    "Accept-Encoding": "identity",
    ...buildCosyHeaders(Buffer.alloc(0), modelListUrl, creds),
  };

  const controller = new AbortController();
  let timer = null;
  let abortListener = null;
  let response;
  try {
    timer = setTimeout(() => controller.abort("timeout"), FETCH_TIMEOUT_MS);
    if (signal && typeof signal.addEventListener === "function") {
      // If the parent signal already aborted before we got here, the
      // 'abort' event has already fired and addEventListener won't
      // re-trigger it. Propagate the cancellation immediately.
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        abortListener = () => controller.abort(signal.reason);
        signal.addEventListener("abort", abortListener);
      }
    }
    response = await proxyAwareFetch(
      modelListUrl,
      {
        method: "GET",
        headers,
        signal: controller.signal,
      },
      proxyOptions,
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      // "Login expired" (code 105) and friends: the credential is dead, not the
      // network. Throw so the chat path surfaces a 401 (refresh / re-login)
      // rather than the misleading "model_config not yet known" 400.
      throw new QoderAuthError(`qoder: login rejected by upstream (HTTP ${response.status}); re-authorize the connection`);
    }
    return null;
  }

  const body = await response.json().catch(() => null);
  if (!body || typeof body !== "object") return null;

  // The catalog is scene-grouped (chat / app / developer / assistant / …) and
  // the app unions every scene. Some models are published ONLY outside chat —
  // e.g. the free QoDuck (`lmodel`) lives in `app` — so reading just body.chat
  // hid them. Union all scenes; `chat` goes first so its metadata wins ties.
  const scenes = Object.keys(body).filter((k) => Array.isArray(body[k]));
  if (scenes.length === 0) return null;
  scenes.sort((a, b) => (a === "chat" ? -1 : b === "chat" ? 1 : 0));

  const models = [];
  const rawConfigs = new Map();
  const seen = new Set();
  for (const scene of scenes) {
    for (const entry of body[scene]) {
      if (!entry || typeof entry !== "object") continue;
      const key = entry.key;
      if (!key || seen.has(key)) continue;
      seen.add(key);

      // Always cache the config — chat needs model_config even for UI-hidden
      // models (enable:false). Upstream still accepts chat for these keys.
      rawConfigs.set(key, entry);
      if (entry.enable === false) continue;

      const display = entry.display_name || key;
      const ctx = Number(entry.max_input_tokens) || 131_072;
      models.push({
        id: key,
        name: `${display}`,
        contextLength: ctx,
        isVL: !!entry.is_vl,
        isReasoning: !!entry.is_reasoning,
        maxOutputTokens: Number(entry.max_output_tokens) || 0,
        description: entry.description || "",
      });
    }
  }

  return { models, rawConfigs };
}

/**
 * Get the cached model_config block for a given model key, fetching the
 * catalog first if needed. Returns null when the catalog can't be fetched
 * (so callers can fall back to the static registry).
 */
export async function getQoderModelConfig(credentials, modelKey, options = {}) {
  const cached = await resolveQoderModels(credentials, options);
  if (!cached) return null;
  const config = cached.rawConfigs.get(modelKey);
  if (!config) return null;
  // Defensive copy — chat code may mutate `key` to align with the alias path.
  return { ...config, key: modelKey };
}

/**
 * Resolve the live model catalog + raw configs for a credential. Caches
 * results for CACHE_TTL_MS so repeated chat requests don't re-fetch, and
 * deduplicates concurrent misses so parallel chat windows fan-out exactly
 * one upstream request per credential.
 */
export async function resolveQoderModels(credentials, options = {}) {
  const region = options.region || qoderRegionOf(credentials?.provider);
  let resolved;
  try {
    resolved = await withCallerSignal(resolveQoderCredentials(credentials, options.proxyOptions, null, region), options.signal);
  } catch (error) {
    options.log?.warn?.("QODER", `PAT exchange failed: ${error.message}`);
    return null;
  }
  if (!resolved?.accessToken || !(resolved.providerSpecificData || {}).userId) return null;
  // Stamp the provider so cacheKey/catalog derive the region even when the
  // caller's credentials object didn't carry a provider id (e.g. /v1/models).
  if (resolved && !resolved.provider) {
    resolved.provider = region === "cn" ? "qoder-cn" : "qoder";
  }

  const key = cacheKey(resolved);
  const now = Date.now();
  if (!options.forceRefresh) {
    const cached = catalogCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached;
    }
  }

  // Coalesce concurrent misses and explicit refreshes: a second caller asking
  // for fresh data can share the fresh request already in flight.
  const existing = inflight.get(key);
  if (existing) {
    try { return await withCallerSignal(existing, options.signal); }
    catch (error) { if (error?.name === "QoderAuthError") throw error; return null; }
  }

  const fetchPromise = (async () => {
    const fetched = await fetchQoderCatalogRaw(resolved, null, options.proxyOptions, region);
    if (!fetched) return null;
    const entry = {
      expiresAt: Date.now() + CACHE_TTL_MS,
      models: fetched.models,
      rawConfigs: fetched.rawConfigs,
      fetched: true,
    };
    const now = Date.now();
    for (const [cacheKey, cached] of catalogCache) {
      if (cached.expiresAt <= now) catalogCache.delete(cacheKey);
    }
    catalogCache.set(key, entry);
    return entry;
  })();

  inflight.set(key, fetchPromise);
  try {
    return await withCallerSignal(fetchPromise, options.signal);
  } catch (error) {
    if (error?.name === "QoderAuthError") throw error;
    return null;
  } finally {
    // Clear only if this is still the in-flight entry — a forceRefresh
    // call that started later may have replaced it.
    if (inflight.get(key) === fetchPromise) {
      inflight.delete(key);
    }
  }
}

/**
 * Every model key the chat endpoint accepts for this credential: the IDE-visible
 * models first, then catalog entries flagged `enable:false` (hidden in the IDE
 * picker, e.g. by an account policy, but still served by agent_chat_generation —
 * see fetchQoderCatalogRaw). /v1/models uses this so the advertised list matches
 * what the router will actually route instead of collapsing to one or two keys.
 */
export function routableQoderModels(catalog) {
  if (!catalog) return [];
  const out = [];
  const seen = new Set();

  // Static fallback keys first (Sonus `smodel` / Cantus `cmodel`). The live
  // catalog often omits them, yet the executor still routes them through
  // QODER_STATIC_MODEL_CONFIGS — so they must not vanish from /v1/models just
  // because the live catalog replaced the static provider list. A catalog entry
  // for the same key always wins.
  const catalogKeys = new Set([
    ...(catalog.models || []).map((m) => m?.id),
    ...(catalog.rawConfigs ? [...catalog.rawConfigs.keys()] : []),
  ]);
  for (const [key, cfg] of Object.entries(QODER_STATIC_MODEL_CONFIGS)) {
    if (!key || seen.has(key) || catalogKeys.has(key)) continue;
    seen.add(key);
    out.push({ id: key, name: cfg.display_name || key, hidden: false });
  }

  for (const m of catalog.models || []) {
    if (!m?.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({ id: m.id, name: m.name || m.id, hidden: false });
  }
  for (const [key, cfg] of catalog.rawConfigs || []) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ id: key, name: cfg?.display_name || key, hidden: true });
  }
  return out;
}

export function invalidateQoderCatalog(credentials) {
  if (!credentials) return;
  catalogCache.delete(cacheKey(credentials));
}

export function clearQoderCatalog() {
  catalogCache.clear();
}
