// 商汤小浣熊 account-scoped model catalog. The endpoint is 401 without the
// browser-auth bearer token, so the list is always fetched live per connection.
// The upstream payload shape changed across releases; accept the documented
// `models` array plus the wrapped/plain-array variants instead of pinning one.

import { PROVIDERS } from "../config/providers.js";

function baseUrl() {
  return String(PROVIDERS?.xiaohuanxiong?.baseUrl || "")
    .replace(/\/chat\/completions\/?$/, "")
    .replace(/\/+$/, "");
}

function flatten(raw) {
  if (Array.isArray(raw)) return raw;
  // Live shape (2026-12-11): {code:0, data:{categories:[{type:"chat", models:[…]}]}}
  const categories = raw?.data?.categories;
  if (Array.isArray(categories)) {
    return categories
      .filter((category) => !category?.type || category.type === "chat")
      .flatMap((category) => (Array.isArray(category?.models) ? category.models : []));
  }
  if (Array.isArray(raw?.models)) return raw.models;
  if (Array.isArray(raw?.data?.models)) return raw.data.models;
  if (Array.isArray(raw?.data)) return raw.data;
  return [];
}

function normalize(raw) {
  const seen = new Set();
  const models = [];
  for (const item of flatten(raw)) {
    const id = item?.model_name || item?.name || item?.id || item?.model || item?.modelId;
    if (typeof id !== "string" || !id.trim() || seen.has(id)) continue;
    seen.add(id);
    const params = item?.params || {};
    const tags = Array.isArray(item?.tags) ? item.tags : [];
    const contextWindow = params.context_window ?? item.contextWindow ?? item.context;
    const maxOutput = params.max_tokens ?? item.maxOutput;
    const capabilities = {
      ...(Number.isFinite(contextWindow) ? { contextWindow } : {}),
      ...(Number.isFinite(maxOutput) ? { maxOutput } : {}),
      ...(tags.includes("vision") ? { vision: true } : {}),
      ...(tags.includes("reasoning") || params.raccoon_thinking?.supported ? { reasoning: true } : {}),
    };
    models.push({
      id,
      name: item?.description || item?.displayName || item?.label || id,
      ...(Object.keys(capabilities).length ? { capabilities } : {}),
    });
  }
  return models;
}

export async function resolveXiaohuanxiongModels(conn, options = {}) {
  const token = conn?.accessToken || conn?.apiKey;
  if (!token || !baseUrl()) return null;
  const proxyOptions = options.proxyOptions || null;
  try {
    const { proxyAwareFetch } = await import("../utils/proxyFetch.js");
    const response = await proxyAwareFetch(`${baseUrl()}/model_catalog`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(options.timeoutMs || 15_000),
    }, proxyOptions);
    if (!response.ok) return null;
    const payload = await response.json().catch(() => null);
    const models = normalize(payload);
    return models.length ? { models } : null;
  } catch {
    return null;
  }
}
