import { buildClineHeaders } from "../shared/clineAuth.js";

const CLINEPASS_MODELS_ENDPOINT = "https://api.cline.bot/api/v1/models";
// Cline's free tier is published here, not in /api/v1/models: the catalog
// endpoint carries no `cline-free/*` ids at all. Cline's own SDK calls this
// feed unauthenticated (sdk/packages/core/src/services/llms/cline-recommended-models.ts),
// so no Authorization header is sent — adding one would only make the request
// fail on a header the endpoint ignores.
const CLINE_RECOMMENDED_MODELS_ENDPOINT = "https://api.cline.bot/api/v1/ai/cline/recommended-models";
const FETCH_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_TTL_MS = 30_000;
const CACHE_MAX_ENTRIES = 64;

const primaryCache = new Map(); // token -> { result, expiresAt }
const catalogCache = new Map(); // token -> { result, expiresAt }
const primaryInflight = new Map();
const catalogInflight = new Map();
const freeCache = { result: null, expiresAt: 0 };
const freeNegativeUntil = 0;
let freeInflight = null;

function credentialKey(credentials) {
  return credentials?.apiKey || credentials?.accessToken || "";
}

function setBounded(map, key, entry) {
  const now = Date.now();
  for (const [k, cached] of map) if (cached.expiresAt <= now) map.delete(k);
  map.set(key, entry);
  while (map.size > CACHE_MAX_ENTRIES) map.delete(map.keys().next().value);
}

/**
 * Build request headers for the ClinePass /models endpoint (Cline's upstream API).
 * - API keys are sent as plain Bearer tokens.
 * - OAuth access tokens must carry the WorkOS `workos:` prefix (handled by buildClineHeaders).
 */
function buildModelListHeaders(token, isApiKey) {
  if (isApiKey) {
    return {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    };
  }
  return buildClineHeaders(token, { Accept: "application/json" });
}

async function fetchJson(url, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { method: "GET", headers, signal: controller.signal });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Internal: one account's raw /models list, coalesced and briefly cached. */
function loadPrimaryModels(credentials) {
  const key = credentialKey(credentials);
  if (!key) return Promise.resolve(null);
  const now = Date.now();
  const cached = primaryCache.get(key);
  if (cached?.expiresAt > now) return Promise.resolve(cached.result);
  if (primaryInflight.has(key)) return primaryInflight.get(key);

  const isApiKey = Boolean(credentials?.apiKey);
  const task = fetchJson(CLINEPASS_MODELS_ENDPOINT, buildModelListHeaders(key, isApiKey)).then((json) => {
    const rawList = Array.isArray(json) ? json : json?.data;
    const result = Array.isArray(rawList) ? rawList : null;
    setBounded(primaryCache, key, {
      result,
      expiresAt: Date.now() + (result ? CACHE_TTL_MS : NEGATIVE_TTL_MS),
    });
    return result;
  }).finally(() => {
    if (primaryInflight.get(key) === task) primaryInflight.delete(key);
  });
  primaryInflight.set(key, task);
  return task;
}

/**
 * Fetch ClinePass live model catalog from Cline's /models endpoint.
 * Returns only models with the cline-pass/ prefix.
 */
export async function resolveClinepassModels(credentials) {
  const rawList = await loadPrimaryModels(credentials);
  if (!rawList) return null;
  const models = rawList
    .filter((m) => typeof m?.id === "string" && m.id.startsWith("cline-pass/"))
    .map((m) => ({ id: m.id, name: m.name || m.id }));
  return models.length ? { models } : null;
}

/** The recommended feed is account-independent, so every caller shares it. */
function loadFreeTierModels() {
  if (freeCache.expiresAt > Date.now()) return Promise.resolve(freeCache.result);
  if (freeNegativeUntil > Date.now()) return Promise.resolve(null);
  if (freeInflight) return freeInflight;
  freeInflight = fetchJson(CLINE_RECOMMENDED_MODELS_ENDPOINT, { Accept: "application/json" }).then((json) => {
    const free = Array.isArray(json?.free) ? json.free : [];
    const result = free.length
      ? free.filter((m) => typeof m?.id === "string" && m.id.trim() !== "")
        .map((m) => ({ id: m.id, name: m.name || m.id }))
      : null;
    freeCache.result = result;
    freeCache.expiresAt = Date.now() + (result ? CACHE_TTL_MS : NEGATIVE_TTL_MS);
    return result;
  }).finally(() => { freeInflight = null; });
  return freeInflight;
}

/**
 * Fetch Cline live model catalog. Both feeds run concurrently; a dead free feed
 * never takes down the authenticated catalog.
 */
export async function resolveClineModels(credentials) {
  const key = credentialKey(credentials);
  if (!key) return null;
  const cached = catalogCache.get(key);
  if (cached?.expiresAt > Date.now()) return cached.result;

  let task = catalogInflight.get(key);
  if (!task) {
    task = Promise.all([loadPrimaryModels(credentials), loadFreeTierModels()]).then(([rawList, freeTier]) => {
      if (!rawList) return null;
      const models = rawList
        .filter((m) => typeof m?.id === "string" && m.id.trim() !== "")
        .map((m) => ({ id: m.id, name: m.name || m.id }));
      const byId = new Map(models.map((m) => [m.id, m]));
      for (const m of freeTier || []) if (!byId.has(m.id)) byId.set(m.id, m);
      const merged = Array.from(byId.values());
      const result = merged.length ? { models: merged } : null;
      setBounded(catalogCache, key, {
        result,
        expiresAt: Date.now() + (result ? CACHE_TTL_MS : NEGATIVE_TTL_MS),
      });
      return result;
    }).finally(() => {
      if (catalogInflight.get(key) === task) catalogInflight.delete(key);
    });
    catalogInflight.set(key, task);
  }
  return task;
}

export function clearClineModelCache() {
  primaryCache.clear();
  catalogCache.clear();
  primaryInflight.clear();
  catalogInflight.clear();
  freeCache.result = null;
  freeCache.expiresAt = 0;
  freeInflight = null;
}
