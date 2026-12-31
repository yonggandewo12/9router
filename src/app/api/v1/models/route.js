import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelKind } from "@/shared/constants/models";
import {
  ALIAS_TO_ID,
  AI_PROVIDERS,
  FREE_PROVIDERS,
  getProviderAlias,
  isAnthropicCompatibleProvider,
  isOpenAICompatibleProvider,
  providerSupportsKind,
} from "@/shared/constants/providers";
import { getProviderConnections, getCombos, getCustomModels, getModelAliases } from "@/lib/localDb";
import { readProviderCatalogs } from "@/lib/db/repos/connectionsRepo.js";
import { activeCatalogProviders, catalogModelsByProvider, selectCatalogAccount } from "@/shared/utils/selectableModels";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { resolveClinepassModels, resolveClineModels } from "open-sse/services/clinepassModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { catalogFetchInBackoff, clearCatalogFetchBackoff, noteCatalogFetchFailure } from "open-sse/services/catalogBackoff.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveXiaohuanxiongModels } from "open-sse/services/xiaohuanxiongModels.js";
import { resolveTraeEnterpriseModels } from "open-sse/shared/trae/enterprise.js";
import { resolveCodeartsModels } from "open-sse/shared/codearts/api.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "open-sse/providers/codebuddyMetadataOverride.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { refreshCodebuddyToken, refreshCodebuddyIntlToken } from "open-sse/services/tokenRefresh/providers.js";
import { pruneLiveCapabilitiesAccounts } from "open-sse/providers/liveCapabilities.js";
import { loadOpencodeGoCatalog } from "@/lib/opencodeGoLiveCatalog";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { capabilitiesFromServiceKind, getCapabilitiesForModel, aggregateComboCapabilities } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { getAzureDeploymentPool } from "open-sse/providers/azureDeployment.js";

// Qoder shares one live resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the provider id so qoderModels picks the right region's
// catalog endpoint.
async function resolveQoderLiveModels(conn, provider) {
  const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
  const result = await resolveQoderModels({
    provider,
    accessToken: conn.accessToken,
    // PAT (pt-...) connections keep the token in apiKey; without it the live
    // catalog silently fails and /v1/models falls back to the static list.
    apiKey: conn.apiKey,
    refreshToken: conn.refreshToken,
    email: conn.email,
    displayName: conn.displayName,
    providerSpecificData: conn.providerSpecificData || {},
    proxyOptions,
  });
  // Visible + hidden (enable:false) catalog keys — chat routes all of them.
  const models = routableQoderModels(result);
  if (!models.length) return null;
  return { models: models.map((m) => ({ id: m.id, name: m.name })) };
}

// Combo seats use UI aliases; the model registry also has transport aliases.
// Capability overrides and catalog limits are keyed by provider id.
const ALIAS_TO_PROVIDER_ID = {
  ...Object.fromEntries(
    Object.entries(PROVIDER_ID_TO_ALIAS).map(([id, alias]) => [alias, id])
  ),
  ...ALIAS_TO_ID,
};

function comboSeatCapabilities(seat) {
  const slash = seat.indexOf("/");
  if (slash <= 0) return null;
  const alias = seat.slice(0, slash);
  // Strip a trailing thinking-level override like "(max)" or "(high)" before the
  // capability lookup — it is not part of the model id. Otherwise the lookup
  // misses the provider-scoped catalog entry and falls through to a default.
  const model = seat.slice(slash + 1).replace(/\([^()]+\)\s*$/, "").trim();
  return getCapabilitiesForModel(ALIAS_TO_PROVIDER_ID[alias] || alias, model);
}

const OPENCODE_CACHE_TTL_MS = 5 * 60 * 1000;
const OPENCODE_ERROR_TTL_MS = 30 * 1000;
const OPENCODE_FETCH_TIMEOUT_MS = 4000;
let opencodeModelsCache = { result: null, expiresAt: 0 };
let opencodeModelsInflight = null;

export function resetOpencodeModelsCache() {
  opencodeModelsCache = { result: null, expiresAt: 0 };
  opencodeModelsInflight = null;
}

async function fetchOpencodeLiveModels() {
  const now = Date.now();
  if (opencodeModelsCache.expiresAt > now) {
    return opencodeModelsCache.result;
  }
  if (opencodeModelsInflight) return opencodeModelsInflight;

  opencodeModelsInflight = (async () => {
    try {
      const res = await fetch("https://opencode.ai/zen/v1/models", {
        headers: { "x-opencode-client": "desktop" },
        cache: "no-store",
        signal: AbortSignal.timeout(OPENCODE_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) {
        opencodeModelsCache = { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
        return opencodeModelsCache.result;
      }
      const data = await res.json();
      const raw = Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
      const KNOWN_FREE = new Set(["big-pickle"]);
      const DEAD = new Set(["deepseek-v4-flash-free"]);
      const models = raw
        .filter((m) => {
          const id = m?.id || m?.name;
          if (typeof id !== "string") return false;
          return id.endsWith("-free") || KNOWN_FREE.has(id);
        })
        .filter((m) => !DEAD.has(m?.id || m?.name))
        .map((m) => {
          const id = m.id || m.name;
          const caps = {};
          if (m.limit?.context) caps.contextWindow = m.limit.context;
          if (m.limit?.output) caps.maxOutput = m.limit.output;
          if (m.capabilities?.reasoning?.supported) caps.reasoning = true;
          if (m.capabilities?.tools?.supported) caps.tools = true;
          return { id, name: m.name || id, capabilities: Object.keys(caps).length ? caps : undefined };
        });
      const result = models.length ? { models } : null;
      opencodeModelsCache = { result, expiresAt: Date.now() + OPENCODE_CACHE_TTL_MS };
      return result;
    } catch {
      opencodeModelsCache = { result: opencodeModelsCache.result, expiresAt: Date.now() + OPENCODE_ERROR_TTL_MS };
      return opencodeModelsCache.result;
    } finally {
      opencodeModelsInflight = null;
    }
  })();

  return opencodeModelsInflight;
}

// Per-provider live model resolvers. Each receives a connection record and
// returns { models: [{ id, name? }, ...] } | null on failure.
// Adding a provider here makes /v1/models prefer the live catalog for it.
// Providers whose direct resolver has a request-chunk side effect the saved
// catalog path cannot reproduce (OpenCode Go publishes the live capability
// overlay routing uses), so they must never be replaced by a saved list.
const ALWAYS_DIRECT_LIVE_RESOLVERS = new Set(["opencode-go"]);

async function resolveCodeBuddyLiveModels(providerId, conn) {
  installCodeBuddyMetadataSource();
  const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
  const hasProxyPolicy = proxyOptions?.connectionProxyEnabled === true
    || Boolean(proxyOptions?.connectionProxyUrl)
    || Boolean(proxyOptions?.vercelRelayUrl)
    || proxyOptions?.strictProxy === true
    || Boolean(proxyOptions?.tlsCa)
    || proxyOptions?.tlsInsecure === true;
  let fetchFn = (url, options) => fetch(url, options);
  if (hasProxyPolicy) {
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    fetchFn = (url, options) => proxyAwareFetch(url, options, proxyOptions);
  }
  const refreshFn = providerId === "codebuddy-cn" ? refreshCodebuddyToken : refreshCodebuddyIntlToken;
  const run = (token) => resolveCodeBuddyModels(
    { ...conn, providerId, accessToken: token, fetchFn },
    providerId,
    {
      fetchImpl: fetchFn,
      log: console,
      refreshAccessToken: (refreshToken) => refreshFn(refreshToken, console, proxyOptions),
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken || conn.refreshToken,
          expiresIn: refreshed.expiresIn,
        });
        conn.accessToken = refreshed.accessToken;
        if (refreshed.refreshToken) conn.refreshToken = refreshed.refreshToken;
      },
    },
  );

  let result = await run(conn.accessToken || conn.apiKey);
  if (!result?.models?.length && /HTTP 40[13]/.test(result?.warning || "")) {
    const refreshed = await refreshFn(conn.refreshToken, console, proxyOptions).catch(() => null);
    if (refreshed?.accessToken) {
      await updateProviderCredentials(conn.id, {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || conn.refreshToken,
        expiresIn: refreshed.expiresIn,
      });
      conn.accessToken = refreshed.accessToken;
      if (refreshed.refreshToken) conn.refreshToken = refreshed.refreshToken;
      result = await run(refreshed.accessToken);
    }
  }
  return result?.models?.length ? { models: result.models } : null;
}

const LIVE_MODEL_RESOLVERS = {
  // CodeBuddy's account catalog carries per-model truth (window, output ceiling,
  // vision/tools/reasoning) that the name heuristics get wrong for 31 of 33 ids.
  "codebuddy-cn": (conn) => resolveCodeBuddyLiveModels("codebuddy-cn", conn),
  "codebuddy-intl": (conn) => resolveCodeBuddyLiveModels("codebuddy-intl", conn),
  // Command Code's picker catalog is public and account-independent, so the resolver
  // needs no credential. It carries the free badge and per-model modalities/limits the
  // static registry lacked (the two free ids had drifted out of the hand-maintained list).
  commandcode: async () => {
    const result = await resolveCommandCodeModels();
    return result.models.length ? { models: result.models } : null;
  },
  xiaohuanxiong: async (conn) => {
    const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    return resolveXiaohuanxiongModels(conn, { proxyOptions });
  },
  // OpenCode Go's catalog is the subscription's entitlement truth: new ids
  // (beam-contributor) appear without a registry edit and retired ones leave.
  // The resolver publishes live limits/capabilities for routing and refreshes an
  // expired OAuth token once.
  "opencode-go": (conn) => loadOpencodeGoCatalog(conn),
  // The live catalog uses two MiniMax endpoints; a connection proxy must carry
  // both probes (strict connections in particular may not resolve from the host IP).
  minimax: async (conn) => {
    const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    return resolveMiniMaxModels(conn, (url, init) => proxyAwareFetch(url, init, proxyOptions));
  },
  opencode: () => fetchOpencodeLiveModels(),
  kiro: async (conn) => {
    const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveKiroModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console, proxyOptions });
    return result?.models?.length ? { models: result.models } : null;
  },
  qoder: async (conn) => resolveQoderLiveModels(conn, "qoder"),
  "qoder-cn": async (conn) => resolveQoderLiveModels(conn, "qoder-cn"),
  kimchi: async (conn) => {
    const result = await resolveKimchiModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
      providerSpecificData: conn.providerSpecificData || {}
    }, { log: console });
    return result?.models?.length ? { models: result.models } : null;
  },
  github: async (conn) => {
    const result = await resolveCopilotModels({
      accessToken: conn.accessToken,
      refreshToken: conn.refreshToken,
      providerSpecificData: conn.providerSpecificData || {}
    }, {
      log: console,
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          copilotToken: refreshed.copilotToken,
          copilotTokenExpiresAt: refreshed.copilotTokenExpiresAt,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  clinepass: async (conn) => {
    const result = await resolveClinepassModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cline: async (conn) => {
    const result = await resolveClineModels({
      accessToken: conn.accessToken,
      apiKey: conn.apiKey,
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  "grok-cli": async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveGrokCliModels({
      ...conn,
      connectionId: conn.id,
    }, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, {
          ...refreshed,
          existingProviderSpecificData: conn.providerSpecificData || {},
        });
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
  cursor: async (conn) => {
    const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveCursorModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    }, { log: console, proxyOptions });
    return result?.models?.length ? { models: result.models } : null;
  },
  zed: async (conn) => {
    const result = await resolveZedModels({
      accessToken: conn.accessToken,
      providerSpecificData: conn.providerSpecificData || {},
    });
    if (!result?.models?.length) return null;
    return {
      models: result.models
        .filter((m) => !m.isDisabled)
        .map((m) => ({
          id: m.id,
          name: m.name,
          capabilities: m.supportsTools ? { tools: true } : undefined,
        })),
    };
  },
  // Trae Enterprise admins add models per tenant, so the account catalog is the
  // truth; the static registry list is only the fallback when this fetch fails.
  "trae-enterprise": async (conn) => {
    const result = await resolveTraeEnterpriseModels({ accessToken: conn.accessToken });
    return result?.models?.length ? { models: result.models.map((m) => ({ id: m.id, name: m.name })) } : null;
  },
  // CodeArts answers with the AK/SK the login minted, which rotate hourly, so
  // listings ride the shared 10-minute catalog cache instead of forcing a fetch.
  // The resolver renews that pair when it is stale and hands the new one back
  // here — without that the listing signs with a dead credential on every call.
  codearts: async (conn) => {
    const proxy = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
    const result = await resolveCodeartsModels(conn, {
      log: console,
      proxyOptions: {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
      },
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(conn.id, refreshed);
      },
    });
    return result?.models?.length ? { models: result.models } : null;
  },
};

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

// Header sent by fetchCompatibleModelIds to detect cross-instance /models fetches
// and break recursive loops between 9router instances connected to each other.
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

// LLM kind sentinel — combos/models with no explicit kind default to LLM
const LLM_KIND = "llm";

// Map per-model `type` field (in PROVIDER_MODELS) to service kind.
// Models without `type` are treated as LLM.
const MODEL_TYPE_TO_KIND = {
  image: "image",
  tts: "tts",
  embedding: "embedding",
  stt: "stt",
  imageToText: "imageToText",
  video: "video",
  // Decision models (e.g. oc/jev-1.13-free) only speak /v1/systemone. Listing
  // them as LLMs makes clients pick them for chat, where the upstream rejects
  // the protocol with 400 ModelProtocolUnsupported.
  systemone: "systemone",
};

// Live rows can omit an explicit kind; the registry is the curated classification.
// Ids retired from the registry (opencode's jev-1.13-free: systemone endpoint
// answered 451) still arrive from the credential-free /zen/v1/models list and
// must stay out of the LLM list, so keep their static kind here.
const STATIC_MODEL_KIND_BY_PROVIDER = {
  opencode: { "jev-1.13-free": "systemone" },
};

function modelKind(model) {
  const k = model?.kind || model?.type;
  if (!k) return LLM_KIND;
  return MODEL_TYPE_TO_KIND[k] || LLM_KIND;
}

// For dynamic/unknown model IDs (compatible providers, alias map, custom models)
// fall back to provider-level kind matching when per-model type is unavailable.
function inferKindFromUnknownModelId(modelId) {
  const lower = String(modelId).toLowerCase();
  if (/embed/.test(lower)) return "embedding";
  if (/tts|speech|audio|voice/.test(lower)) return "tts";
  if (/image|imagen|dall-?e|flux|sdxl|sd-|stable-diffusion/.test(lower)) return "image";
  return LLM_KIND;
}

async function fetchCompatibleModelIds(connection) {
  if (!connection?.apiKey) return [];

  const baseUrl = typeof connection?.providerSpecificData?.baseUrl === "string"
    ? connection.providerSpecificData.baseUrl.trim().replace(/\/$/, "")
    : "";

  if (!baseUrl) return [];

  let url = `${baseUrl}/models`;
  const headers = {
    "Content-Type": "application/json",
  };

  if (isOpenAICompatibleProvider(connection.provider)) {
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else if (isAnthropicCompatibleProvider(connection.provider)) {
    if (url.endsWith("/messages/models")) {
      url = url.slice(0, -9);
    } else if (url.endsWith("/messages")) {
      url = `${url.slice(0, -9)}/models`;
    }
    headers["x-api-key"] = connection.apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.Authorization = `Bearer ${connection.apiKey}`;
  } else {
    return [];
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    // Carry the node's TLS policy AND its connection proxy: a strict-proxy or
    // private-CA endpoint must be listed the same way the sibling
    // /api/providers/[id]/models route reaches it, or the model list silently
    // leaves over the direct interface.
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    const { resolveConnectionProxyConfig } = await import("@/lib/network/connectionProxy");
    const proxy = await resolveConnectionProxyConfig(connection?.providerSpecificData || {});
    const response = await proxyAwareFetch(url, {
      method: "GET",
      headers: { ...headers, [INTERNAL_MODELS_FETCH_HEADER]: "1" },
      cache: "no-store",
      signal: controller.signal,
    }, {
      connectionProxyEnabled: proxy.connectionProxyEnabled === true,
      connectionProxyUrl: proxy.connectionProxyUrl || "",
      connectionNoProxy: proxy.connectionNoProxy || "",
      vercelRelayUrl: proxy.vercelRelayUrl || "",
      strictProxy: proxy.strictProxy === true,
      tlsCa: proxy.tlsCa || "",
      tlsInsecure: proxy.tlsInsecure === true,
    });
    clearTimeout(timeoutId);

    if (!response.ok) return [];

    const data = await response.json();
    const rawModels = parseOpenAIStyleModels(data);

    return Array.from(
      new Set(
        rawModels
          .map((model) => model?.id || model?.name || model?.model)
          .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "")
      )
    );
  } catch {
    return [];
  }
}

// Provider matches kindFilter when its serviceKinds intersect the requested kinds.
// LLM is the default kind for providers missing serviceKinds.
// Provider matches kindFilter when the shared rule says it may serve that kind.
// One source with the picker: a parked provider (serviceKinds: []) lists nothing
// here either, instead of the previous "empty means LLM" interpretation.
function providerMatchesKinds(providerId, kindFilter) {
  return kindFilter.some((k) => providerSupportsKind(providerId, k));
}

// Combo matches kindFilter when its `kind` field is in the list.
// Combos with no kind are treated as LLM.
function comboMatchesKinds(combo, kindFilter) {
  const kind = combo?.kind || LLM_KIND;
  return kindFilter.includes(kind);
}

// Nested combo names are valid seats — the model selector exposes them and
// chat routing resolves them recursively — but a no-slash seat is otherwise
// treated as a literal model and publishes the 200k floor. Expand nested
// names (cycle-guarded) so the published window is the true min across the
// whole chain.
function comboSeatLimits(combo, combosByName, visiting = new Set()) {
  const name = typeof combo?.name === "string" ? combo.name : null;
  if (name) {
    if (visiting.has(name)) return { contextWindow: undefined, maxOutput: undefined };
    visiting.add(name);
  }

  let contextWindow = Infinity;
  let maxOutput = Infinity;
  try {
    for (const seat of Array.isArray(combo?.models) ? combo.models : []) {
      if (typeof seat !== "string") continue;
      const slash = seat.indexOf("/");
      if (slash <= 0) {
        const nested = combosByName.get(seat);
        if (nested) {
          const nestedLimits = comboSeatLimits(nested, combosByName, visiting);
          if (Number.isFinite(nestedLimits.contextWindow)) contextWindow = Math.min(contextWindow, nestedLimits.contextWindow);
          if (Number.isFinite(nestedLimits.maxOutput)) maxOutput = Math.min(maxOutput, nestedLimits.maxOutput);
          continue;
        }
      }
      const caps = comboSeatCapabilities(seat) || getCapabilitiesForModel(null, seat);
      if (Number.isFinite(caps?.contextWindow)) contextWindow = Math.min(contextWindow, caps.contextWindow);
      if (Number.isFinite(caps?.maxOutput)) maxOutput = Math.min(maxOutput, caps.maxOutput);
    }
  } finally {
    if (name) visiting.delete(name);
  }

  return {
    contextWindow: Number.isFinite(contextWindow) ? contextWindow : undefined,
    maxOutput: Number.isFinite(maxOutput) ? maxOutput : undefined,
  };
}

/**
 * Build OpenAI-format models list filtered by service kinds.
 * @param {string[]} kindFilter - List of service kinds to include (e.g. ["llm"], ["webSearch","webFetch"]).
 */
export async function buildModelsList(kindFilter, options = {}) {
  // When this header is present, the /v1/models request came from another
  // 9router instance's fetchCompatibleModelIds — skip dynamic fetch to break
  // cross-instance recursive loops.
  const skipDynamicFetch = options.skipDynamicFetch === true;
  let connections = [];
  try {
    connections = await getProviderConnections();
    connections = connections.filter(c => c.isActive !== false);
  } catch (e) {
    console.log("Could not fetch providers, returning all models");
  }

  let combos = [];
  try {
    combos = await getCombos();
  } catch (e) {
    console.log("Could not fetch combos");
  }

  let customModels = [];
  try {
    customModels = await getCustomModels();
  } catch (e) {
    console.log("Could not fetch custom models");
  }

  let modelAliases = {};
  try {
    modelAliases = await getModelAliases();
  } catch (e) {
    console.log("Could not fetch model aliases");
  }

  let disabledByAlias = {};
  try {
    disabledByAlias = await getDisabledModels();
  } catch (e) {
    console.log("Could not fetch disabled models");
  }
  const isProviderDisabled = (alias) =>
    Array.isArray(disabledByAlias[alias]) && disabledByAlias[alias].includes("*");
  const isDisabled = (alias, modelId) =>
    Array.isArray(disabledByAlias[alias]) &&
    (disabledByAlias[alias].includes("*") || disabledByAlias[alias].includes(modelId));

  let savedModels = {};
  try {
    const catalogs = await readProviderCatalogs(activeCatalogProviders(connections));
    for (const entry of catalogs.values()) {
      if (entry.routable?.length) {
        const visible = new Set(entry.models.map((m) => m.id));
        for (const id of entry.routable) {
          if (!visible.has(id)) entry.models.push({ id });
        }
      }
    }
    savedModels = catalogModelsByProvider(catalogs);
  } catch (error) {
    console.warn("[models] Failed to load saved catalogs", error.name);
  }

  const activeConnectionByProvider = new Map();
  for (const conn of connections) {
    if (!activeConnectionByProvider.has(conn.provider)) {
      activeConnectionByProvider.set(conn.provider, conn);
    }
  }

  // Include no-auth free providers (e.g. opencode) so their models are exposed in /v1/models
  for (const [id, provider] of Object.entries(FREE_PROVIDERS || {})) {
    if (provider?.noAuth && !activeConnectionByProvider.has(id)) {
      activeConnectionByProvider.set(id, {
        id: "noauth",
        provider: id,
        isActive: true,
      });
    }
  }

  const models = [];

  if (connections.length === 0) {
    // DB unavailable -> return static models, filtered by per-model kind
    for (const [alias, providerModels] of Object.entries(PROVIDER_MODELS)) {
      const providerId = ALIAS_TO_PROVIDER_ID[alias] || alias;
      if (!providerMatchesKinds(providerId, kindFilter)) continue;
      for (const model of providerModels) {
        if (!kindFilter.includes(modelKind(model))) continue;
        if (isDisabled(alias, model.id) || isDisabled(providerId, model.id)) continue;
        models.push({
          id: `${alias}/${model.id}`,
          object: "model",
          owned_by: alias,
          capabilities: getCapabilitiesForModel(alias, model.id),
        });
      }
    }

    for (const customModel of customModels) {
      if (!customModel?.id || (customModel.type && customModel.type !== "llm")) continue;
      // Custom models without active connection are LLM-only by current schema
      if (!kindFilter.includes(LLM_KIND)) continue;
      const providerAlias = customModel.providerAlias;
      if (!providerAlias) continue;

      const modelId = String(customModel.id).trim();
      if (!modelId) continue;

      models.push({
        id: `${providerAlias}/${modelId}`,
        object: "model",
        owned_by: providerAlias,
      });
    }
  } else {
    for (const [providerId, conn] of activeConnectionByProvider.entries()) {
      if (!providerMatchesKinds(providerId, kindFilter)) continue;

      const staticAlias = PROVIDER_ID_TO_ALIAS[providerId] || providerId;
      const outputAlias = (
        conn?.providerSpecificData?.prefix
        || getProviderAlias(providerId)
        || staticAlias
      ).trim();
      // Skip providers disabled via the "*" wildcard sentinel before running
      // any live catalog fetch (including noAuth providers such as opencode).
      if (isProviderDisabled(outputAlias) || isProviderDisabled(staticAlias) || isProviderDisabled(providerId)) {
        continue;
      }
      const providerModels = PROVIDER_MODELS[staticAlias] || [];
      let enabledModels = conn?.providerSpecificData?.enabledModels;
      if (providerId === "azure") {
        const pooledModels = connections.filter((connection) => connection.provider === providerId)
          .flatMap((connection) => getAzureDeploymentPool(connection.providerSpecificData));
        enabledModels = [...(Array.isArray(enabledModels) ? enabledModels : []), ...pooledModels];
      }
      const hasExplicitEnabledModels =
        Array.isArray(enabledModels) && enabledModels.length > 0;
      const isCompatibleProvider =
        isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId);
      const catalogProvider = isCompatibleProvider ? outputAlias : providerId;

      // Build kind lookup for static models so we can filter even when only IDs are exposed
      const staticModelKindById = new Map([
        ...providerModels.map((m) => [m.id, modelKind(m)]),
        ...Object.entries(STATIC_MODEL_KIND_BY_PROVIDER[providerId] || {}),
      ]);
      let liveModelKindById = new Map();
      let liveById = new Map();

      let rawModelIds = hasExplicitEnabledModels
        ? Array.from(
            new Set(
              enabledModels.filter(
                (modelId) => typeof modelId === "string" && modelId.trim() !== "",
              ),
            ),
          )
        : providerModels.map((model) => model.id);

      if (isCompatibleProvider && rawModelIds.length === 0 && !skipDynamicFetch) {
        const account = selectCatalogAccount(connections.filter((c) =>
          c.provider === providerId && c.apiKey && c.providerSpecificData?.baseUrl
        ));
        rawModelIds = await fetchCompatibleModelIds(account);
      }

      // Config-driven live catalog override (e.g. Kiro returns dynamic
      // -thinking/-agentic variants per account). On failure, fall back to
      // whatever rawModelIds already holds.
      const backoffKey = `${providerId}:${conn.id}`;
      if (LIVE_MODEL_RESOLVERS[providerId]) {
        pruneLiveCapabilitiesAccounts(
          providerId,
          new Set(connections.filter((c) => c?.provider === providerId && c?.id).map((c) => c.id)),
        );
      }
      if (!skipDynamicFetch && !hasExplicitEnabledModels) {
        // The scheduler owns initial discovery and retries for active accounts and
        // saves the result per provider; when it has no saved catalog yet, fall
        // back to the direct resolver instead of hiding the provider's models.
        // OpenCode Go stays direct because its resolver also publishes the live
        // capability overlay routing budgets depend on.
        const preferDirect = ALWAYS_DIRECT_LIVE_RESOLVERS.has(providerId);
        const saved = preferDirect ? null : savedModels[providerId];
        const liveResolver = saved?.length ? null : LIVE_MODEL_RESOLVERS[providerId];
        if ((saved?.length || liveResolver) && (saved?.length || !catalogFetchInBackoff(backoffKey))) {
          try {
            const live = saved?.length ? { models: saved } : await liveResolver(conn);
            if (live?.models?.length) {
              clearCatalogFetchBackoff(backoffKey);
              rawModelIds = live.models.map((m) => m.id);
              liveModelKindById = new Map(
                live.models
                  .filter((m) => m?.id)
                  .map((m) => {
                    // Live catalogs often omit `type`. Keep a known non-LLM
                    // static classification (e.g. oc/jev-1.13-free is
                    // systemone-only) instead of treating every live id as chat.
                    const staticKind = staticModelKindById.get(m.id);
                    return [m.id, staticKind && staticKind !== LLM_KIND ? staticKind : modelKind(m)];
                  })
              );
              liveById = new Map(live.models.map((m) => [m.id, m]));
            } else {
              // Returning null is how resolvers report a failed catalog; without
              // this a polling client re-hits a dead upstream on every request.
              noteCatalogFetchFailure(backoffKey);
            }
          } catch (err) {
            // /v1/models is polled by clients: without a backoff a connection
            // whose catalog throws (dead credential, upstream down) pays one
            // rejected round trip and one log line per poll, indefinitely.
            noteCatalogFetchFailure(backoffKey);
            console.log(`Live model fetch failed for ${providerId}: ${err?.message || err}`);
          }
        }
      }

      const modelIds = rawModelIds
        .map((modelId) => {
          if (modelId.startsWith(`${outputAlias}/`)) {
            return modelId.slice(outputAlias.length + 1);
          }
          if (modelId.startsWith(`${staticAlias}/`)) {
            return modelId.slice(staticAlias.length + 1);
          }
          if (modelId.startsWith(`${providerId}/`)) {
            return modelId.slice(providerId.length + 1);
          }
          return modelId;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const customModelKindById = new Map();
      const customModelIds = customModels
        .filter((m) => {
          if (!m?.id) return false;
          const kind = getModelKind(m) || LLM_KIND;
          // imageToText custom models are vision-capable chat models: expose them
          // both in the default LLM list and in /v1/models/image-to-text.
          if (!kindFilter.includes(kind) && !(kind === "imageToText" && kindFilter.includes(LLM_KIND))) return false;
          const alias = m.providerAlias;
          return alias === staticAlias || alias === outputAlias || alias === providerId;
        })
        .map((m) => {
          const modelId = String(m.id).trim();
          if (modelId) customModelKindById.set(modelId, getModelKind(m) || LLM_KIND);
          return modelId;
        })
        .filter((modelId) => modelId !== "");

      const aliasModelIds = Object.values(modelAliases || {})
        .filter((fullModel) => {
          if (typeof fullModel !== "string" || !fullModel.includes("/")) return false;
          return (
            fullModel.startsWith(`${outputAlias}/`) ||
            fullModel.startsWith(`${staticAlias}/`) ||
            fullModel.startsWith(`${providerId}/`)
          );
        })
        .map((fullModel) => {
          if (fullModel.startsWith(`${outputAlias}/`)) {
            return fullModel.slice(outputAlias.length + 1);
          }
          if (fullModel.startsWith(`${staticAlias}/`)) {
            return fullModel.slice(staticAlias.length + 1);
          }
          if (fullModel.startsWith(`${providerId}/`)) {
            return fullModel.slice(providerId.length + 1);
          }
          return fullModel;
        })
        .filter((modelId) => typeof modelId === "string" && modelId.trim() !== "");

      const mergedModelIds = Array.from(new Set([...modelIds, ...customModelIds, ...aliasModelIds]));

      for (const modelId of mergedModelIds) {
        // Resolve kind: prefer custom/live metadata, then static, then ID heuristics.
        const customKind = customModelKindById.get(modelId);
        const liveKind = liveModelKindById.get(modelId);
        const kind = customKind || liveKind || staticModelKindById.get(modelId) || inferKindFromUnknownModelId(modelId);
        // imageToText custom models stay in the LLM list (vision-capable chat models)
        const allowAsLlm = kind === "imageToText" && kindFilter.includes(LLM_KIND);
        if (!kindFilter.includes(kind) && !allowAsLlm) continue;
        if (isDisabled(outputAlias, modelId) || isDisabled(staticAlias, modelId) || isDisabled(providerId, modelId)) continue;

        const model = {
          id: `${outputAlias}/${modelId}`,
          object: "model",
          owned_by: outputAlias,
        };
        // Live-catalog resolvers (kiro/qoder/github/clinepass) mostly only return
        // { id, name } — no per-model capability data. Fall back to the same
        // pattern-matched capabilities the dashboard uses (useModelCaps.js) so
        // dynamically-discovered LLM models still surface vision/reasoning/search/tools.
        const liveModel = liveById.get(modelId);
        const liveCaps = Array.isArray(liveModel?.capabilities) ? null : liveModel?.capabilities;
        const serviceCaps = capabilitiesFromServiceKind(customKind || liveKind);
        let staticCaps = null;
        if (!liveCaps && !serviceCaps && kind === LLM_KIND) {
          staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
        }
        const caps = liveCaps || serviceCaps || staticCaps;
        if (caps) {
          model.capabilities = liveModel && kind === LLM_KIND ? {
            ...caps,
            ...(Number.isFinite(liveModel.contextLength) && { contextWindow: liveModel.contextLength }),
            ...(Number.isFinite(liveModel.maxOutputTokens) && { maxOutput: liveModel.maxOutputTokens }),
            ...(typeof liveModel.isVL === "boolean" && { vision: liveModel.isVL }),
            ...(typeof liveModel.isReasoning === "boolean" && { reasoning: liveModel.isReasoning }),
          } : caps;
        }
        // Token limits under the snake_case names the OpenAI/OpenRouter
        // convention uses. `capabilities.contextWindow` is camelCase and nested,
        // so clients matching context_length find nothing, fall back to guessing
        // the window from the model name, and guess high — a 372k model read as
        // 1.05M never reaches its compaction threshold and hard-fails upstream.
        // Emitted at top level because not every client recurses into nested
        // objects; the camelCase `capabilities` block stays for compatibility.
        if (kind === LLM_KIND || allowAsLlm) {
          let contextWindow = model.capabilities?.contextWindow;
          let maxOutput = model.capabilities?.maxOutput;
          // Live-catalog and service-kind capabilities are usually partial
          // (often just { tools: true }), so fill the gaps from the static
          // table rather than emitting null and leaving clients to guess.
          if ((!Number.isFinite(contextWindow) || !Number.isFinite(maxOutput)) && !staticCaps) {
            staticCaps = getCapabilitiesForModel(providerId, modelId, catalogProvider);
            if (!Number.isFinite(contextWindow)) contextWindow = staticCaps.contextWindow;
            if (!Number.isFinite(maxOutput)) maxOutput = staticCaps.maxOutput;
          }
          if (Number.isFinite(contextWindow)) model.context_length = contextWindow;
          if (Number.isFinite(maxOutput)) model.max_completion_tokens = maxOutput;
          // Selectable reasoning levels (the set the dashboard picker shows) so clients
          // can build their effort selector from the gateway instead of keeping a
          // per-model table. Omitted when the model has no reasoning.
          const thinkingLevels = getThinkingLevels(providerId, modelId, staticCaps);
          if (Array.isArray(thinkingLevels) && thinkingLevels.length > 0) model.thinking_levels = thinkingLevels;
        }
        models.push(model);
      }

      // Web search/fetch — provider IS the model, expose as {alias}/search and/or {alias}/fetch with explicit kind
      const providerInfo = AI_PROVIDERS[providerId];
      if (kindFilter.includes("webSearch") && providerInfo?.searchConfig) {
        models.push({
          id: `${outputAlias}/search`,
          object: "model",
          kind: "webSearch",
          owned_by: outputAlias,
        });
      }
      if (kindFilter.includes("webFetch") && providerInfo?.fetchConfig) {
        models.push({
          id: `${outputAlias}/fetch`,
          object: "model",
          kind: "webFetch",
          owned_by: outputAlias,
        });
      }
    }
  }

  const combosByName = new Map(
    combos.filter((c) => typeof c?.name === "string").map((c) => [c.name, c]),
  );

  // Lookup map so aggregateComboCapabilities can recursively resolve nested combos
  const comboByName = Object.fromEntries(combos.map((c) => [c.name, c.models]));

  // Combos are resolved after the per-provider live catalogs so a combo whose
  // seats are live-only models (opencode-go free ids) uses the fresh overlay on
  // the first response instead of default 200k/64k limits. Web combos expose
  // `kind` so AI knows search vs fetch.
  const comboModels = [];
  for (const combo of combos) {
    if (!comboMatchesKinds(combo, kindFilter)) continue;
    const entry = {
      id: combo.name,
      object: "model",
      owned_by: "combo",
    };
    if (combo.kind === "webSearch" || combo.kind === "webFetch") {
      entry.kind = combo.kind;
    } else {
      const comboCaps = aggregateComboCapabilities(combo.models, comboByName, comboSeatCapabilities);
      if (comboCaps) entry.capabilities = comboCaps;
      // Any seat can serve the request, so the only window a combo can promise is
      // its smallest. Combo entries were the only models on this endpoint that
      // published no limits at all, which leaves a client to guess from the name —
      // and it guesses high (see the snake_case note on the per-provider path).
      const { contextWindow, maxOutput } = comboSeatLimits(combo, combosByName);
      if (Number.isFinite(contextWindow)) entry.context_length = contextWindow;
      if (Number.isFinite(maxOutput)) entry.max_completion_tokens = maxOutput;
    }
    comboModels.push(entry);
  }

  const dedupedModels = [];
  const seenModelIds = new Set();
  for (const model of comboModels.concat(models)) {
    if (!model?.id || seenModelIds.has(model.id)) continue;
    seenModelIds.add(model.id);
    dedupedModels.push(model);
  }

  return dedupedModels;
}

/**
 * Handle CORS preflight
 */
export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/**
 * GET /v1/models - OpenAI compatible models list (LLM/chat models only by default).
 * For other capabilities use /v1/models/{kind} (image, tts, stt, embedding, image-to-text, web).
 */
export async function GET(request) {
  try {
    // Detect cross-instance recursive /models fetch (another 9router fetching our /models)
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const keyAccess = await getKeyAccessContext(request);
    if (keyAccess?.denied) return keyAccess.denied;
    const data = await filterModelsListForKey(
      keyAccess,
      await buildModelsList([LLM_KIND], { skipDynamicFetch })
    );
    return Response.json({ object: "list", data }, {
      headers: { "Access-Control-Allow-Origin": "*" },
    });
  } catch (error) {
    console.log("Error fetching models:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500 }
    );
  }
}
