// OpenCode Go account-scoped model catalog.
//
// GET https://opencode.ai/inference/go/v1/models with the Go key returns the
// subscription's current models (live-verified 2026-12-20). The list is the
// entitlement truth: rows absent from it (glm-5.2, space-bunny-free, grok-4.6,
// …) answer 400 "isn't included in OpenCode Go", while rows present only here
// (beam-contributor) are callable. Each row carries `type` (chat / decision /
// embedding), `limit`, MIME `modalities.input` and `capabilities.reasoning/tools`.
// /v1/models reads it live and publishes the same limits/capabilities into the
// runtime overlay so routing and display agree.
//
// Successful catalogs are cached briefly per credential and concurrent polls
// share one fetch; failures return null so the route backs the connection off
// instead of re-hitting the upstream on every /v1/models poll.

import { createHash } from "node:crypto";
import { setLiveCapabilities } from "../providers/liveCapabilities.js";
import opencodeGoProvider from "../providers/registry/opencode-go.js";

const CATALOG_URL = opencodeGoProvider.modelsFetcher.url;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 128;
const DEFAULT_TIMEOUT_MS = 5_000;

const cache = new Map(); // credential fingerprint -> { models, expiresAt }
const inflight = new Map(); // credential fingerprint -> Promise<models[]|null>

export function clearOpencodeGoModelCache() {
  cache.clear();
  inflight.clear();
}

const fingerprintOf = (token) => createHash("sha256").update(token).digest("hex");
const isPositive = (value) => typeof value === "number" && Number.isFinite(value) && value > 0;

const KIND_BY_TYPE = new Map([
  ["chat", "llm"],
  ["decision", "systemone"],
]);
// Embedding rows exist in the catalog but this provider has no embeddings lane;
// unknown types stay out until a transport exists for them.
const SKIPPED_TYPES = new Set(["embedding"]);

function kindForType(type) {
  if (typeof type !== "string" || !type.trim()) return "llm";
  const normalized = type.trim().toLowerCase();
  if (SKIPPED_TYPES.has(normalized)) return null;
  return KIND_BY_TYPE.get(normalized) || null;
}

const isImage = (value) => value === "image" || value.startsWith("image/");
const isAudio = (value) => value === "audio" || value.startsWith("audio/");
const isVideo = (value) => value === "video" || value.startsWith("video/");
const isPdf = (value) => value === "pdf" || value === "application/pdf";

const VALID_THINKING_LEVELS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);

// Live effort is the model's actual accepted set (e.g. gpt-5.6-luna rejects
// "minimal" on /responses and accepts "max"); `toggle: true` means reasoning
// can be switched off, so advertise "none" alongside the explicit effort list.
function thinkingLevelsFrom(reasoning) {
  if (!reasoning || typeof reasoning !== "object") return null;
  const effort = Array.isArray(reasoning.effort)
    ? reasoning.effort
        .filter((value) => typeof value === "string")
        .map((value) => value.trim().toLowerCase())
        .filter((value) => VALID_THINKING_LEVELS.has(value))
    : [];
  if (!effort.length) return null;
  const levels = [...new Set(effort)];
  if (reasoning.toggle === true && !levels.includes("none")) levels.unshift("none");
  return levels;
}

function mapModel(item) {
  const kind = kindForType(item?.type);
  if (!kind) return null;
  const id = typeof item?.id === "string" ? item.id.trim() : "";
  if (!id) return null;
  const limit = item.limit && typeof item.limit === "object" ? item.limit : {};
  const providerCapabilities = item.capabilities && typeof item.capabilities === "object" ? item.capabilities : {};
  const inputModalities = Array.isArray(item.modalities?.input)
    ? item.modalities.input.filter((value) => typeof value === "string").map((value) => value.toLowerCase())
    : null;
  const reasoning = providerCapabilities.reasoning?.supported;
  const tools = providerCapabilities.tools?.supported;
  const thinkingLevels = thinkingLevelsFrom(providerCapabilities.reasoning);
  const capabilities = {
    ...(isPositive(limit.context) ? { contextWindow: limit.context } : {}),
    ...(isPositive(limit.output) ? { maxOutput: limit.output } : {}),
    ...(inputModalities
      ? {
          vision: inputModalities.some(isImage),
          pdf: inputModalities.some(isPdf),
          audioInput: inputModalities.some(isAudio),
          videoInput: inputModalities.some(isVideo),
        }
      : {}),
    ...(typeof reasoning === "boolean" ? { reasoning } : {}),
    ...(typeof tools === "boolean" ? { tools } : {}),
    ...(thinkingLevels ? { thinkingLevels } : {}),
  };
  return {
    id,
    name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : id,
    kind,
    ...(Object.keys(capabilities).length ? { capabilities } : {}),
  };
}

function publishCapabilities(models, accountId) {
  // Only publish rows with real capability fields: a row handed over without
  // them would make the overlay read entry.id as a capability.
  const entries = models
    .filter((model) => model.capabilities && Object.keys(model.capabilities).length)
    .map((model) => ({ id: model.id, capabilities: model.capabilities }));
  setLiveCapabilities("opencode-go", entries, accountId ? { accountId } : {});
}

function remember(fingerprint, models, expiresAt) {
  cache.delete(fingerprint);
  while (cache.size >= CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value);
  cache.set(fingerprint, { models, expiresAt });
}

async function fetchCatalog(token, options) {
  try {
    const { proxyAwareFetch } = await import("../utils/proxyFetch.js");
    const response = await proxyAwareFetch(CATALOG_URL, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs || DEFAULT_TIMEOUT_MS),
    }, options.proxyOptions || null);
    if (response?.status === 401) return { unauthorized: true, models: null };
    if (!response?.ok) return { unauthorized: false, models: null };
    const payload = await response.json().catch(() => null);
    const raw = Array.isArray(payload?.data)
      ? payload.data
      : Array.isArray(payload?.models)
        ? payload.models
        : Array.isArray(payload)
          ? payload
          : [];
    const seen = new Set();
    const models = [];
    for (const item of raw) {
      const model = mapModel(item);
      if (!model || seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
    }
    return { unauthorized: false, models: models.length ? models : null };
  } catch {
    return { unauthorized: false, models: null };
  }
}

async function loadCatalog(token, conn, options, fingerprint, now) {
  const first = await fetchCatalog(token, options);
  if (first.models?.length) {
    remember(fingerprint, first.models, now() + CACHE_TTL_MS);
    return first.models;
  }
  if (!first.unauthorized || !conn?.refreshToken || typeof options.refreshAccessToken !== "function") return null;
  const refreshed = await Promise.resolve()
    .then(() => options.refreshAccessToken(conn.refreshToken))
    .catch(() => null);
  if (!refreshed?.accessToken) return null;
  try {
    await options.onCredentialsRefreshed?.(refreshed);
  } catch {
    // Persisting the rotated pair must not discard a refreshed token that just worked.
  }
  const retry = await fetchCatalog(refreshed.accessToken, options);
  if (!retry.models?.length) return null;
  remember(fingerprintOf(refreshed.accessToken), retry.models, now() + CACHE_TTL_MS);
  return retry.models;
}

export async function resolveOpencodeGoModels(conn, options = {}) {
  const rawToken = conn?.apiKey || conn?.accessToken;
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!token) return null;
  const now = options.now || Date.now;
  const accountId = options.accountId || conn?.id;
  const fingerprint = fingerprintOf(token);
  const cached = cache.get(fingerprint);
  if (!options.forceRefresh && cached && cached.expiresAt > now()) {
    publishCapabilities(cached.models, accountId);
    return { models: cached.models };
  }
  let pending = inflight.get(fingerprint);
  if (!pending) {
    pending = loadCatalog(token, conn, options, fingerprint, now).finally(() => {
      if (inflight.get(fingerprint) === pending) inflight.delete(fingerprint);
    });
    inflight.set(fingerprint, pending);
  }
  const models = await pending;
  if (!models?.length) return null;
  publishCapabilities(models, accountId);
  return { models };
}

export default resolveOpencodeGoModels;
