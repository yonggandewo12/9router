/**
 * Search Dispatcher — routes /v1/search requests to dedicated search APIs
 * or chat-based LLM search wrappers, with retry-friendly error envelope.
 *
 * Dependency map:
 *   provider.searchConfig    → dedicated search API (callers + normalizers)
 *   provider.searchViaChat   → wrap chat-completions (chatSearch.js)
 */

import { buildSearchRequest, getBaseUrlOverride } from "./callers.js";
import { normalizeSearchResponse } from "./normalizers.js";
import { handleChatSearch } from "./chatSearch.js";
import { fetchPublic } from "../../../src/shared/utils/ssrfGuard.js";
import { needsProxyAwareFetch, readResponseTextLimited } from "../../utils/fetchTimeout.js";
import { tlsPolicyFromProxyOptions } from "../../utils/tlsTrust.js";

const GLOBAL_TIMEOUT_MS = 15000;
const NON_RETRIABLE = new Set([400, 401, 403, 404]);

const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

/** Normalize and validate query string. */
function sanitizeQuery(query) {
  if (CONTROL_CHAR_RE.test(query)) return { error: "Query contains invalid control characters" };
  const clean = query.normalize("NFKC").trim().replace(/\s+/g, " ");
  if (!clean) return { error: "Query is empty after normalization" };
  return { clean };
}

// Strip non-ASCII chars from header values (HTTP headers must be ByteString).
function sanitizeHeaders(headers) {
  if (!headers) return headers;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = typeof v === "string" ? v.replace(/[^\x00-\xFF]/g, "").trim() : v;
  }
  return out;
}

/** Build a JSON Response wrapper used by the auth layer. */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }
  });
}

/** Wrap an error result with a Response object so the auth wrapper can return it directly. */
function errorResult(status, error) {
  return {
    success: false,
    status,
    error,
    response: jsonResponse({ error: { message: error, code: status } }, status)
  };
}

/** Wrap a success payload. */
function successResult(data) {
  return { success: true, data, response: jsonResponse(data, 200) };
}

/** Origin of the deployment-configured endpoint, which may legitimately be internal. */
function configuredOrigin(providerConfig) {
  try {
    return [new URL(providerConfig.baseUrl).origin];
  } catch {
    return [];
  }
}

/**
 * Run a single dedicated search provider attempt.
 * @returns {Promise<{success:boolean, status?:number, error?:string, data?:object}>}
 */
async function tryDedicatedProvider({ provider, providerConfig, body, credentials, log, globalStartTime, fetchImpl }) {
  const startTime = Date.now();
  const token = credentials?.apiKey || credentials?.accessToken || undefined;

  if (providerConfig.authType !== "none" && !token) {
    return { success: false, status: 401, error: `No credentials for provider: ${provider.id}` };
  }

  const params = {
    query: body.query,
    searchType: body.search_type || (providerConfig.searchTypes?.[0] || "web"),
    maxResults: Math.min(body.max_results || providerConfig.defaultMaxResults || 5, providerConfig.maxMaxResults || 100),
    token,
    country: body.country,
    language: body.language,
    timeRange: body.time_range,
    offset: body.offset,
    domainFilter: body.domain_filter,
    contentOptions: body.content_options,
    providerOptions: body.provider_options,
    providerSpecificData: credentials?.providerSpecificData
  };

  let url, init;
  try {
    ({ url, init } = buildSearchRequest({ id: provider.id, ...providerConfig }, params));
  } catch (err) {
    return { success: false, status: 400, error: err?.message || `Invalid request for ${provider.id}` };
  }

  // Timeout = min(provider timeout, remaining global)
  const remaining = GLOBAL_TIMEOUT_MS - (Date.now() - globalStartTime);
  const timeout = Math.min(providerConfig.timeoutMs || 10000, Math.max(remaining, 1000));
  const timeoutSignal = AbortSignal.timeout(timeout);

  log?.info?.("SEARCH", `${provider.id} | "${params.query.slice(0, 80)}" | type=${params.searchType}`);

  try {
    // fetchImpl is the SSRF-guarded, TLS-policy-aware wrapper built above: it pins
    // the DNS result, honours a configured proxy and trusts only the admin-set
    // origin (self-hosted SearXNG on loopback stays reachable, client overrides do
    // not get to aim the gateway at internal addresses).
    const resp = await fetchImpl(url, {
      ...init,
      headers: sanitizeHeaders(init.headers),
      signal: timeoutSignal,
      // The provider's own endpoint is admin-configured and may be internal
      // (self-hosted SearXNG on loopback); its redirect budget is declared there,
      // and every hop still goes through the SSRF guard.
      maxRedirects: providerConfig.maxRedirects,
    });
    if (!resp.ok) {
      const errText = await readResponseTextLimited(resp);
      const detail = (token ? errText.replaceAll(token, "[redacted]") : errText).slice(0, 200);
      log?.error?.("SEARCH", `${provider.id} ${resp.status}: ${detail}`);
      return { success: false, status: resp.status, error: `${provider.id} returned ${resp.status}: ${detail}` };
    }
    const data = await resp.json();
    const normalized = normalizeSearchResponse(provider.id, data, params.query, params.searchType);
    // TinyFish uses fixed 10-result pages; offset within a page is applied locally.
    const pageOffset = provider.id === "tinyfish" && Number.isInteger(params.offset) && params.offset > 0
      ? params.offset % 10 : 0;
    const results = normalized.results.slice(pageOffset, pageOffset + params.maxResults);
    const duration = Date.now() - startTime;
    const usage = {
      queries_used: 1,
      search_cost_usd: providerConfig.costPerQuery ?? null,
    };
    if (Number.isFinite(providerConfig.creditsPerResult)) {
      usage.provider_credits_used = results.length * providerConfig.creditsPerResult;
    }

    return {
      success: true,
      data: {
        provider: provider.id,
        query: params.query,
        results,
        answer: null,
        usage,
        ...(normalized.pagination ? { pagination: normalized.pagination } : {}),
        metrics: { response_time_ms: duration, upstream_latency_ms: duration, total_results_available: normalized.totalResults },
        errors: []
      }
    };
  } catch (err) {
    const isTimeout = err.name === "AbortError" || err.name === "TimeoutError";
    const status = isTimeout ? 504 : 502;
    const detail = token ? err.message.replaceAll(token, "[redacted]") : err.message;
    const error = `${provider.id} ${isTimeout ? "timeout" : "error"}: ${detail}`;
    log?.error?.("SEARCH", error);
    return { success: false, status, error };
  }
}

/**
 * Core search handler. Dispatches to dedicated API or chat-based LLM.
 * Same calling convention as handleEmbeddingsCore: returns `{success, response, status?, error?}`.
 *
 * @param {object}   options
 * @param {object}   options.body            Sanitized body from auth wrapper
 * @param {object}   options.provider        Provider entry from AI_PROVIDERS
 * @param {object}   [options.providerConfig] Provider's searchConfig (if dedicated)
 * @param {object|null} options.credentials  Provider credentials
 * @param {object}   [options.log]           Logger
 */
export async function handleSearchCore({ body, provider, providerConfig, credentials, log, proxyOptions = null, signal = null }) {
  const globalStartTime = Date.now();
  // Caller-supplied overrides never inherit trust. A connection-level override
  // is administrator configuration, so trust its actual origin rather than the
  // registry default; this keeps private self-hosted SearXNG working without
  // letting a public endpoint redirect into the default loopback origin.
  const { caller: callerBaseUrl, stored: storedBaseUrl } = getBaseUrlOverride({
    providerOptions: body?.provider_options,
    providerSpecificData: credentials?.providerSpecificData,
  });
  const trustedOrigins = callerBaseUrl
    ? []
    : configuredOrigin({ baseUrl: storedBaseUrl || providerConfig.baseUrl });
  const fetchImpl = async (target, init = {}) => {
    const requestSignal = signal && init.signal ? AbortSignal.any([signal, init.signal]) : signal || init.signal;
    // `maxRedirects` is ours (a fetch init field the guard consumes), not the
    // transport's: a key-bearing search endpoint that answers 3xx must not be
    // followed to an attacker-chosen origin.
    const { maxRedirects, ...rest } = init || {};
    const requestInit = { ...rest, signal: requestSignal };
    const redirectBudget = Number.isFinite(maxRedirects) ? { maxRedirects } : {};
    if (needsProxyAwareFetch(proxyOptions)) {
      const { proxyAwareFetch } = await import("../../utils/proxyFetch.js");
      return fetchPublic(target, requestInit, {
        ...redirectBudget,
        // The pinned transport outranks proxyAwareFetch's own TLS handling, so the
        // node's CA/skip-verify has to be handed to fetchPublic directly.
        tls: tlsPolicyFromProxyOptions(proxyOptions),
        trustedOrigins,
        fetchImpl: (url, init) => proxyAwareFetch(url, init, proxyOptions),
      });
    }
    return fetchPublic(target, requestInit, { tls: tlsPolicyFromProxyOptions(proxyOptions), trustedOrigins, ...redirectBudget });
  };

  // 1. Sanitize query
  const { clean, error: sanitizeError } = sanitizeQuery(body.query || "");
  if (sanitizeError) return errorResult(400, sanitizeError);
  const normalizedBody = { ...body, query: clean };

  // 2. Route: dedicated search API takes priority over chat-based
  let result;
  if (providerConfig) {
    result = await tryDedicatedProvider({
      provider,
      providerConfig,
      body: normalizedBody,
      credentials,
      log,
      globalStartTime,
      fetchImpl,
    });
  } else if (provider.searchViaChat) {
    result = await handleChatSearch({
      provider: provider.id,
      query: clean,
      maxResults: normalizedBody.max_results,
      model: provider.searchViaChat.defaultModel,
      credentials,
      log,
      fetchImpl,
      signal,
    });
  } else {
    return errorResult(400, `Provider ${provider.id} does not support web search`);
  }

  if (result.success) return successResult(result.data);

  // 3. Failover within global timeout for retriable errors
  if (
    !NON_RETRIABLE.has(result.status || 0) &&
    Date.now() - globalStartTime < GLOBAL_TIMEOUT_MS &&
    provider.searchViaChat &&
    providerConfig
  ) {
    log?.warn?.("SEARCH", `${provider.id} dedicated failed (${result.status}), falling back to chat-based search`);
    const fallback = await handleChatSearch({
      provider: provider.id,
      query: clean,
      maxResults: normalizedBody.max_results,
      model: provider.searchViaChat.defaultModel,
      credentials,
      log,
      fetchImpl,
      signal,
    });
    if (fallback.success) return successResult(fallback.data);
  }

  return errorResult(result.status || 502, result.error || "Search failed");
}
