import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { getProviderConnections } from "@/lib/localDb";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { GEMINI_CONFIG, ZED_HOSTED_CONFIG } from "@/lib/oauth/constants/oauth";
import { refreshGoogleToken, refreshCodexToken, updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { resolveOllamaLocalHost } from "open-sse/config/providers.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { ANTIGRAVITY_IDE_BASE_URL, ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION } from "open-sse/providers/shared.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels } from "open-sse/services/qoderModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveTraeEnterpriseModels } from "open-sse/shared/trae/enterprise.js";
import { resolveCodeartsModels } from "open-sse/shared/codearts/api.js";
import { resolveClineModels, resolveClinepassModels } from "open-sse/services/clinepassModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "open-sse/providers/codebuddyMetadataOverride.js";
import { supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { resolveXiaohuanxiongModels } from "open-sse/services/xiaohuanxiongModels.js";
import { loadOpencodeGoCatalog, pruneOpencodeGoCapabilityAccounts } from "@/lib/opencodeGoLiveCatalog";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { refreshCodebuddyToken, refreshCodebuddyIntlToken } from "open-sse/services/tokenRefresh/providers.js";
import { NOUS_MODELS_URL, normalizeNousModels } from "open-sse/services/nous.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import codexProvider from "open-sse/providers/registry/codex.js";

/**
 * Fill in what the provider omitted, in the field names the pickers already read.
 *
 * Live catalogs are inconsistent: commandcode reports isVL / isReasoning /
 * contextLength, cursor and zed report almost nothing. Consumers that seed a
 * model's capabilities (CLI-tool cards) otherwise fall back to a text-only,
 * non-reasoning default for every live model. The local registry already knows
 * most of it, so only fill gaps and never overwrite what the provider said.
 */
const withModelCapabilities = (provider, models) => {
  if (!Array.isArray(models)) return [];

  return models.map((model) => {
    const id = model?.id || model?.slug || model?.model;
    if (!id) return model;

    const caps = getCapabilitiesForModel(provider, id);
    const levels = getThinkingLevels(provider, id);

    return {
      ...model,
      contextLength: model.contextLength ?? caps.contextWindow,
      // MiniMax advertises its own output limit per model; without it the
      // generic rule hides the value the catalogue reports.
      ...(provider === "minimax" ? { maxOutputTokens: model.maxOutputTokens ?? caps.maxOutput } : {}),
      isVL: model.isVL ?? caps.vision,
      isReasoning: model.isReasoning ?? caps.reasoning,
      ...(Array.isArray(levels) && levels.length > 0 ? { thinking_levels: levels } : {}),
    };
  });
};

const GEMINI_CLI_MODELS_URL = "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

// Model discovery must identify as the same Codex CLI version as inference.
const CODEX_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${codexProvider.transport.cliVersion}`;

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

const parseGeminiCliModels = (data) => {
  if (Array.isArray(data?.models)) {
    return data.models
      .map((item) => {
        const id = item?.id || item?.model || item?.name;
        if (!id) return null;
        return { id, name: item?.displayName || item?.name || id };
      })
      .filter(Boolean);
  }

  if (data?.models && typeof data.models === "object") {
    return Object.entries(data.models)
      .filter(([, info]) => !info?.isInternal)
      .map(([id, info]) => ({
        id,
        name: info?.displayName || info?.name || id,
      }));
  }

  return [];
};

const appendCodexReviewModels = (models) => models.flatMap((model) => {
  const id = model?.id || model?.slug || model?.model || model?.name;
  if (!id) return [];
  const name = model?.display_name || model?.displayName || model?.name || id;
  const normalized = { ...model, id, name };
  const isChatModel = (model?.type || "llm") !== "image" && !id.toLowerCase().includes("embed");
  if (!isChatModel || id.endsWith("-review")) return [normalized];
  return [
    normalized,
    {
      ...normalized,
      id: `${id}-review`,
      name: `${name} Review`,
      upstreamModelId: id,
      quotaFamily: "review",
    },
  ];
});

const parseCodexModels = (data) => appendCodexReviewModels(parseOpenAIStyleModels(data));

// providerPrefix emits the canonical "<providerId>/<id>" the chat router expects,
// like the Qoder resolver; bare ids would parse as aliases and fall back to "openai".
export const createOpenAIModelsConfig = (url, providerPrefix = null) => ({
  url,
  method: "GET",
  headers: { "Content-Type": "application/json" },
  authHeader: "Authorization",
  authPrefix: "Bearer ",
  parseResponse: (data) => parseOpenAIStyleModels(data).map((model) => {
    const id = model?.id;
    if (!id) return model;
    return providerPrefix
      ? { ...model, id: `${providerPrefix}/${id}`, name: model.name || model.display_name || id }
      : model;
  })
});

const normalizeRoutedNousModels = (data) => normalizeNousModels(data).map((model) => ({
  ...model,
  // Live upstream IDs include a vendor namespace (for example,
  // stepfun/step-5-preview:free). Prefix the owning 9router provider so Basic
  // Chat does not parse that namespace as the provider itself.
  id: `nous/${model.id}`,
  upstreamModelId: model.id,
}));

const getStaticProviderModels = (providerId) =>
  getModelsByProviderId(providerId).map((model) => ({
    ...model,
    id: model.id,
    name: model.name || model.id,
  }));

// Generic custom resolver for OAuth providers that need refresh-on-401 + token persist.
// Receives a `fetchFn(token)` and returns parsed models or throws.
const buildOAuthResolver = ({ refreshFn, fetchFn, parseFn, errorLabel }) => async (connection) => {
  const { accessToken, refreshToken } = connection;
  if (!accessToken) {
    return { error: "No valid token found", status: 401 };
  }
  let warning;
  try {
    let response = await fetchFn(accessToken, connection);
    if (!response.ok && (response.status === 401 || response.status === 403) && refreshToken) {
      const refreshed = await refreshFn(connection);
      if (refreshed?.accessToken) {
        await updateProviderCredentials(connection.id, {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken || refreshToken,
          expiresIn: refreshed.expiresIn,
        });
        connection.accessToken = refreshed.accessToken;
        if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
        response = await fetchFn(refreshed.accessToken, connection);
      }
    }
    if (response.ok) {
      const data = await response.json();
      const models = parseFn(data);
      if (models.length > 0) return { models };
    } else {
      const errorText = await response.text();
      warning = `${errorLabel}: ${response.status} ${errorText}`;
      console.log(`${errorLabel} (falling back to static):`, errorText);
    }
  } catch (error) {
    warning = `${errorLabel}: ${error.message}`;
    console.log(`${errorLabel} (falling back to static):`, error.message);
  }
  return { models: [], warning };
};

// CodeBuddy's catalog needs a bearer, and verifying it costs one small chat request per
// model, so the pass runs through the service (which caches verdicts for a day) instead of
// the credential-free generic resolver. `wait` is what makes this endpoint the *verified*
// list: a dashboard page is a human looking at it, so it can afford the ~10s cold pass
// that a client's /v1/models poll must never block on. A 401/403 refreshes and persists
// like every other OAuth lane, then retries once.
const buildCodeBuddyResolver = (providerId, refreshFn) => async (connection) => {
  if (!connection?.accessToken && !connection?.apiKey) {
    return { error: "No valid token found", status: 401 };
  }
  installCodeBuddyMetadataSource();
  // resolveCodeBuddyModels defaults fetchImpl to bare globalThis.fetch, which
  // ignores the connection's proxy — on a strict-proxy account the catalog
  // fetch would leave over the direct interface. Thread the resolved proxy
  // through, same shape the codearts resolver already uses.
  const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
  const hasProxyPolicy = proxy?.connectionProxyEnabled === true
    || Boolean(proxy?.connectionProxyUrl)
    || Boolean(proxy?.vercelRelayUrl)
    || proxy?.strictProxy === true
    || Boolean(proxy?.tlsCa)
    || proxy?.tlsInsecure === true;
  let fetchFn = (url, opts) => fetch(url, opts);
  if (hasProxyPolicy) {
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    fetchFn = (url, opts) => proxyAwareFetch(url, opts, proxy);
  }
  const proxyOptions = proxy;
  const run = (token) => resolveCodeBuddyModels(
    { ...connection, providerId, accessToken: token, fetchFn },
    providerId,
    {
      fetchImpl: fetchFn,
      log: console,
      refreshAccessToken: (refreshToken) => refreshFn(refreshToken, console, proxyOptions),
      onCredentialsRefreshed: async (refreshed) => {
        await updateProviderCredentials(connection.id, {
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken || connection.refreshToken,
          expiresIn: refreshed.expiresIn,
        });
        connection.accessToken = refreshed.accessToken;
        if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
      },
    },
  );

  let result = await run(connection.accessToken || connection.apiKey);
  if (!result?.models?.length && /HTTP 40[13]/.test(result?.warning || "") && connection.refreshToken) {
    const refreshed = await refreshFn(connection.refreshToken, console, proxyOptions).catch(() => null);
    if (refreshed?.accessToken) {
      await updateProviderCredentials(connection.id, {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || connection.refreshToken,
        expiresIn: refreshed.expiresIn,
      });
      connection.accessToken = refreshed.accessToken;
      if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
      result = await run(refreshed.accessToken);
    }
  }

  if (result?.models?.length) {
    return {
      models: result.models,
      warning: result.dropped?.length
        ? `Dropped ${result.dropped.length} published-but-unanswered id(s): ${result.dropped.map((d) => `${d.id} (${d.reason})`).join(", ")}`
        : undefined,
    };
  }
  return {
    models: [],
    warning: result?.warning || "CodeBuddy returned no models; falling back to static catalog.",
  };
};

// Qoder shares one resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the connection's provider so qoderModels picks the right
// region's catalog endpoint, and the ids keep the provider prefix.
function buildQoderModelsResolver(providerId) {
  return {
    customResolver: async (connection, { forceRefresh = false } = {}) => {
      const proxyOptions = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const credentials = {
        provider: providerId,
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        refreshToken: connection.refreshToken,
        email: connection.email,
        displayName: connection.displayName,
        providerSpecificData: connection.providerSpecificData || {},
      };
      let warning;
      try {
        const result = await resolveQoderModels(credentials, { forceRefresh, proxyOptions });
        if (result?.models?.length) {
          return {
            models: result.models.map((m) => ({
              // Use the canonical "<providerId>/<key>" id so the dashboard
              // surfaces the same identifier the chat router expects.
              id: `${providerId}/${m.id}`,
              name: m.name,
              contextLength: m.contextLength,
              isVL: m.isVL,
              isReasoning: m.isReasoning,
              maxOutputTokens: m.maxOutputTokens,
              description: m.description,
            })),
          };
        }
        warning = "Qoder returned no models; falling back to static catalog.";
      } catch (error) {
        warning = `Failed to fetch Qoder models: ${error.message}`;
        console.log("Failed to fetch Qoder models dynamically, falling back to static:", error.message);
      }
      return { models: [], warning };
    },
  };
}

// Provider models endpoints configuration
export const PROVIDER_MODELS_CONFIG = {
  "muse": {
    url: "https://api.meta.ai/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json", "x-api-version": "1.0.0" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || [],
  },
  // OAuth (sk-ant-oat) token: Bearer + oauth beta header. Live list lets new
  // Claude models show up without waiting for a 9router release.
  claude: {
    url: "https://api.anthropic.com/v1/models?limit=1000",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Anthropic-Beta": "oauth-2025-04-20",
      "Content-Type": "application/json"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => (data.data || []).map((m) => ({ id: m.id, name: m.display_name || m.id }))
  },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authQuery: "key", // Use query param for API key
    parseResponse: (data) => data.models || []
  },
  codex: {
    customResolver: buildOAuthResolver({
      refreshFn: (conn) => refreshCodexToken(conn.refreshToken),
      fetchFn: (token) => fetch(CODEX_MODELS_URL, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Authorization": `Bearer ${token}`,
          "originator": "codex_cli_rs"
        }
      }),
      parseFn: parseCodexModels,
      errorLabel: "Failed to fetch Codex models"
    })
  },
  antigravity: {    // Live per-account catalog. fetchAvailableModels returns an object map
    // { models: { "<id>": { displayName, maxTokens, ... } } }.
    // Requires the Hub client fingerprint headers, otherwise Google returns 403.
    url: `${ANTIGRAVITY_IDE_BASE_URL}/v1internal:fetchAvailableModels`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
      "X-Client-Name": "antigravity",
      "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    body: {},
    parseResponse: (data) => Object.entries(data?.models || {})
      .filter(([id, info]) => !info?.isInternal && !id.includes("-disabled") && !id.startsWith("tab_"))
      .map(([id, info]) => ({
        id,
        name: info?.displayName || id,
        contextLength: info?.maxTokens,
        maxOutputTokens: info?.maxOutputTokens,
        isVL: !!info?.supportsImages,
        isReasoning: !!info?.supportsThinking,
      }))
  },
  github: {
    url: "https://api.githubcopilot.com/models",
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "Copilot-Integration-Id": "vscode-chat",
      "editor-version": "vscode/1.107.1",
      "editor-plugin-version": "copilot-chat/0.26.7",
      "user-agent": "GitHubCopilotChat/0.26.7"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => {
      if (!data?.data) return [];
      // Filter out embeddings, non-chat models, and disabled models
      return data.data
        .filter(m => m.capabilities?.type === "chat")
        .filter(m => m.policy?.state !== "disabled") // Only return explicitly enabled models
        .map(m => ({
          id: m.id,
          name: m.name || m.id,
          version: m.version,
          capabilities: m.capabilities,
          isDefault: m.model_picker_enabled === true
        }));
    }
  },
  openai: createOpenAIModelsConfig("https://api.openai.com/v1/models"),
  openrouter: createOpenAIModelsConfig("https://openrouter.ai/api/v1/models"),
  nous: {
    ...createOpenAIModelsConfig(NOUS_MODELS_URL),
    parseResponse: normalizeRoutedNousModels,
  },
  // CommandCode's catalog URL needs no auth, but the route's token guard above
  // still requires a configured connection, so an empty key cannot enumerate it.
  commandcode: {
    customResolver: async () => {
      const result = await resolveCommandCodeModels();
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("commandcode"),
        warning: result.warning || "CommandCode returned no live models; falling back to static catalog.",
      };
    },
  },
  minimax: {
    // Live-verified 2026-09-28: /v1/models only accepts `Authorization: Bearer`
    // (x-api-key alone is 401 1004), and a CN key is rejected by api.minimax.io
    // (401 2049) — the two regions keep separate catalogs. The plain OpenAI-shaped
    // config below keeps the "<providerId>/<id>" import contract intact; the
    // resolver wins at request time because it also reads the Anthropic endpoint,
    // whose ids the OpenAI one hides.
    ...createOpenAIModelsConfig("https://api.minimax.io/v1/models", "minimax"),
    customResolver: async (conn) => {
      const proxyOptions = await resolveConnectionProxyConfig(conn.providerSpecificData || {});
      const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
      const fetchImpl = (url, init) => proxyAwareFetch(url, init, proxyOptions);
      return (await resolveMiniMaxModels(conn, fetchImpl)) ?? {
        models: getStaticProviderModels("minimax"),
        warning: "MiniMax returned no live models; falling back to static catalog.",
      };
    },
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/models",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Content-Type": "application/json"
    },
    authHeader: "x-api-key",
    parseResponse: (data) => data.data || []
  },

  alicode: {
    url: "https://coding.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alicode-intl": {
    url: "https://coding-intl.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alims-intl": {
    url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "volcengine-ark": createOpenAIModelsConfig("https://ark.cn-beijing.volces.com/api/coding/v3/models"),
  byteplus: createOpenAIModelsConfig("https://ark.ap-southeast.bytepluses.com/api/coding/v3/models"),

  // OpenAI-compatible API key providers
  // `minimax` is served by the dual-catalog customResolver above (its Anthropic
  // endpoint lists models the OpenAI one hides). Live-verified 2026-09-28:
  // /v1/models only accepts `Authorization: Bearer` (x-api-key alone is 401 1004),
  // and a CN key is rejected by api.minimax.io (401 2049) — the two regions keep
  // separate catalogs.
  "minimax-cn": createOpenAIModelsConfig("https://api.minimaxi.com/v1/models", "minimax-cn"),
  deepseek: createOpenAIModelsConfig("https://api.deepseek.com/models"),
  groq: createOpenAIModelsConfig("https://api.groq.com/openai/v1/models"),
  xai: createOpenAIModelsConfig("https://api.x.ai/v1/models"),
  mistral: createOpenAIModelsConfig("https://api.mistral.ai/v1/models"),
  perplexity: createOpenAIModelsConfig("https://api.perplexity.ai/v1/models"),
  "perplexity-agent": createOpenAIModelsConfig("https://api.perplexity.ai/v1/models"),
  together: createOpenAIModelsConfig("https://api.together.xyz/v1/models"),
  fireworks: createOpenAIModelsConfig("https://api.fireworks.ai/inference/v1/models"),
  cerebras: createOpenAIModelsConfig("https://api.cerebras.ai/v1/models"),
  cohere: createOpenAIModelsConfig("https://api.cohere.ai/v1/models"),
  nebius: createOpenAIModelsConfig("https://api.studio.nebius.ai/v1/models"),
  siliconflow: createOpenAIModelsConfig("https://api.siliconflow.com/v1/models"),
  hyperbolic: createOpenAIModelsConfig("https://api.hyperbolic.xyz/v1/models"),
  ollama: createOpenAIModelsConfig("https://ollama.com/api/tags"),
  // ollama-local: url resolved dynamically below via providerSpecificData.baseUrl
  nanobanana: createOpenAIModelsConfig("https://api.nanobananaapi.ai/v1/models"),
  chutes: createOpenAIModelsConfig("https://llm.chutes.ai/v1/models"),
  nvidia: createOpenAIModelsConfig("https://integrate.api.nvidia.com/v1/models"),
  synthetic: createOpenAIModelsConfig("https://api.synthetic.new/openai/v1/models"),
  assemblyai: createOpenAIModelsConfig("https://api.assemblyai.com/v1/models"),
  "vercel-ai-gateway": createOpenAIModelsConfig("https://ai-gateway.vercel.sh/v1/models"),
  // OpenAI-compatible aggregators.
  tokenharbor: createOpenAIModelsConfig("https://tokenharbor.ai/v1/models"),
  dahl: createOpenAIModelsConfig("https://inference.dahl.global/v1/models"),
  atria: createOpenAIModelsConfig("https://api.atria-asi.ai/v1/models"),
  agnes: createOpenAIModelsConfig("https://apihub.agnes-ai.com/v1/models"),
  bai: createOpenAIModelsConfig("https://api.b.ai/v1/models"),
  kimchi: {
    customResolver: async (connection) => {
      const result = await resolveKimchiModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, log: console });
      if (result?.models?.length) {
        return { models: result.models };
      }
      return {
        models: getStaticProviderModels("kimchi"),
        warning: "Kimchi returned no live models; falling back to static catalog.",
      };
    }
  },
  cursor: {
    customResolver: async (connection) => {
      const proxyOptions = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const result = await resolveCursorModels({
        accessToken: connection.accessToken,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, log: console, proxyOptions });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cursor"),
        warning: "Cursor returned no live models; falling back to static catalog.",
      };
    },
  },
  // Zed has no static catalog by design (live /models only) — same cursor
  // direct pattern: resolve with the connection's own credentials (never
  // exposed to the browser), return rich metadata, drop disabled entries.
  // Empty/failure yields an explicit warning, never a silent zero list.
  zed: {
    customResolver: async (connection) => {
      try {
        const result = await resolveZedModels({
          accessToken: connection.accessToken,
          providerSpecificData: connection.providerSpecificData || {},
        }, { config: ZED_HOSTED_CONFIG, forceRefresh: true });
        const models = (result?.models || [])
          .filter((m) => m && !m.isDisabled)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            provider: m.provider,
            contextLength: m.contextLength,
            contextLengthInMaxMode: m.contextLengthInMaxMode,
            maxOutputTokens: m.maxOutputTokens,
            supportsTools: m.supportsTools,
            supportsImages: m.supportsImages,
            supportsThinking: m.supportsThinking,
            supportsDisablingThinking: m.supportsDisablingThinking,
            supportsFastMode: m.supportsFastMode,
            supportsServerSideCompaction: m.supportsServerSideCompaction,
            supportedEffortLevels: m.supportedEffortLevels || [],
            supportsStreamingTools: m.supportsStreamingTools,
            supportsParallelToolCalls: m.supportsParallelToolCalls,
          }));
        if (models.length > 0) return { models };
        return { models: [], warning: "Zed returned no live models." };
      } catch (error) {
        console.log("Failed to fetch Zed models dynamically:", error.message);
        return { models: [], warning: `Failed to fetch Zed models: ${error.message}` };
      }
    },
  },

  // Cline/ClinePass share api.cline.bot/api/v1/models. The service layer already
  // handles Bearer-vs-`workos:` auth and swallows failures into null, so these follow
  // the cursor direct pattern (no refreshFn) and only differ in filtering:
  // cline returns the whole catalog verbatim, clinepass keeps cline-pass/* only.
  cline: {
    customResolver: async (connection) => {
      const result = await resolveClineModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cline"),
        warning: "Cline returned no live models; falling back to static catalog.",
      };
    },
  },
  clinepass: {
    customResolver: async (connection) => {
      const result = await resolveClinepassModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("clinepass"),
        warning: "ClinePass returned no live models; falling back to static catalog.",
      };
    },
  },

  // Custom resolvers (non-OpenAI-shaped APIs / token-refresh flows)
  xiaohuanxiong: {
    customResolver: async (connection) => {
      const proxyOptions = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const result = await resolveXiaohuanxiongModels(connection, { proxyOptions });
      if (result?.models?.length) {
        return {
          models: result.models.map((m) => ({
            id: m.id,
            name: m.name,
            contextLength: m.capabilities?.contextWindow,
            capabilities: m.capabilities,
          })),
        };
      }
      return { models: [], warning: "Xiaohuanxiong returned no models; the session may have expired." };
    },
  },
  // OpenCode Go publishes its subscription catalog (limits/type/capabilities);
  // the same resolver /v1/models uses keeps the dashboard picker on that list.
  "opencode-go": {
    customResolver: async (connection, { forceRefresh = false } = {}) => {
      const connections = await getProviderConnections().catch(() => []);
      pruneOpencodeGoCapabilityAccounts(connections);
      const result = await loadOpencodeGoCatalog(connection, { forceRefresh });
      if (result?.models?.length) {
        return {
          models: result.models.map((m) => ({
            id: m.id,
            name: m.name,
            ...(m.kind && m.kind !== "llm" ? { kind: m.kind } : {}),
            ...(m.capabilities ? {
              contextLength: m.capabilities.contextWindow,
              maxTokens: m.capabilities.maxOutput,
              capabilities: m.capabilities,
            } : {}),
          })),
        };
      }
      return {
        models: getStaticProviderModels("opencode-go"),
        warning: "OpenCode Go returned no live models; falling back to static catalog.",
      };
    },
  },
  kiro: {
    customResolver: async (connection) => {
      const credentials = {
        accessToken: connection.accessToken,
        refreshToken: connection.refreshToken,
        providerSpecificData: connection.providerSpecificData || {}
      };
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const proxyOptions = {
        ...proxy,
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        strictProxy: proxy.strictProxy === true,
      };
      let warning;
      try {
        const result = await resolveKiroModels(credentials, {
          log: console,
          proxyOptions,
          onCredentialsRefreshed: async (refreshed) => {
            if (refreshed?.accessToken) {
              await updateProviderCredentials(connection.id, {
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken || connection.refreshToken,
                expiresIn: refreshed.expiresIn,
              });
              connection.accessToken = refreshed.accessToken;
              if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
            }
          }
        });
        if (result?.models?.length) {
          return {
            models: result.models.map((m) => ({
              id: m.id,
              name: m.name,
              upstreamModelId: m.upstreamModelId,
              contextLength: m.contextLength,
              rateMultiplier: m.rateMultiplier,
              capabilities: m.capabilities,
              description: m.description
            }))
          };
        }
        warning = "Kiro returned no models; falling back to static catalog.";
      } catch (error) {
        warning = `Failed to fetch Kiro models: ${error.message}`;
        console.log("Failed to fetch Kiro models dynamically, falling back to static:", error.message);
      }
      return { models: [], warning };
    }
  },
  qoder: buildQoderModelsResolver("qoder"),
  "qoder-cn": buildQoderModelsResolver("qoder-cn"),
  // CodeBuddy publishes an account-scoped catalog at GET {origin}/v3/config, answers 200
  // with `models: null` when unauthenticated, and still lists ids it has retired (7 of 37
  // 400 on chat, probed 2026-11-06) — so this needs the bearer AND a verification pass.
  "codebuddy-cn": {
    customResolver: buildCodeBuddyResolver("codebuddy-cn", refreshCodebuddyToken)
  },
  "codebuddy-intl": {
    customResolver: buildCodeBuddyResolver("codebuddy-intl", refreshCodebuddyIntlToken)
  },
  // Trae Enterprise publishes a per-tenant catalog (admins add their own
  // models), so the static registry list is only a fallback.
  "trae-enterprise": {
    customResolver: async (connection, { forceRefresh = false } = {}) => {
      // Explicit dashboard refresh: bypass the catalog cache so a model an admin
      // just published shows up in this click.
      const result = await resolveTraeEnterpriseModels({ accessToken: connection.accessToken }, { forceRefresh });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("trae-enterprise"),
        warning: "Trae Enterprise returned no live models; falling back to static catalog.",
      };
    },
  },
  codearts: {
    customResolver: async (connection, { forceRefresh = false } = {}) => {
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      let result = null;
      try {
        // Only the explicit dashboard refresh bypasses the 10-minute catalog cache.
        result = await resolveCodeartsModels(connection, {
          forceRefresh,
          log: console,
          proxyOptions: {
            connectionProxyEnabled: proxy.connectionProxyEnabled === true,
            connectionProxyUrl: proxy.connectionProxyUrl || "",
            connectionNoProxy: proxy.connectionNoProxy || "",
            vercelRelayUrl: proxy.vercelRelayUrl || "",
            strictProxy: proxy.strictProxy === true,
          },
          onCredentialsRefreshed: async (refreshed) => {
            await updateProviderCredentials(connection.id, refreshed);
          },
        });
      } catch (error) {
        console.log("Failed to fetch CodeArts models dynamically, falling back to static:", error.message);
      }
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("codearts"),
        warning: "CodeArts returned no live models; falling back to static catalog.",
      };
    },
  },
  "gemini-cli": {
    customResolver: buildOAuthResolver({
      refreshFn: (conn) => refreshGoogleToken(conn.refreshToken, GEMINI_CONFIG.clientId, GEMINI_CONFIG.clientSecret),
      fetchFn: (token, conn) => {
        const projectId = conn.projectId || conn.providerSpecificData?.projectId;
        const body = projectId ? { project: projectId } : {};
        return fetch(GEMINI_CLI_MODELS_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`,
            "User-Agent": "google-api-nodejs-client/9.15.1",
            "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1"
          },
          body: JSON.stringify(body)
        });
      },
      parseFn: parseGeminiCliModels,
      errorLabel: "Failed to fetch Gemini CLI models"
    })
  },
  "grok-cli": {
    customResolver: async (connection) => {
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const result = await resolveGrokCliModels({
        ...connection,
        connectionId: connection.id,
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
          await updateProviderCredentials(connection.id, {
            ...refreshed,
            existingProviderSpecificData: connection.providerSpecificData || {},
          });
        },
      });
      if (result.models.length) return result;
      return {
        models: getStaticProviderModels("grok-cli"),
        warning: result.warning || "Grok CLI returned no live models; using static catalog.",
      };
    },
  },
  "ollama-local": {
    customResolver: async (connection) => {
      const url = `${resolveOllamaLocalHost(connection)}/api/tags`;
      const response = await fetch(url, {
        method: "GET",
        headers: { "Content-Type": "application/json" }
      });
      if (!response.ok) {
        const errorText = await response.text();
        console.log("Error fetching models from ollama-local:", errorText);
        return { error: `Failed to fetch models: ${response.status}`, status: response.status };
      }
      const data = await response.json();
      return { models: parseOpenAIStyleModels(data) };
    }
  }
};


const PREFIXED_MODEL_PROVIDERS = ["nous", "qoder", "qoder-cn"];
const withProviderPrefix = (provider, models) => (
  PREFIXED_MODEL_PROVIDERS.includes(provider)
    ? models.map((model) => (
        model.id.startsWith(`${provider}/`) ? model : { ...model, id: `${provider}/${model.id}` }
      ))
    : models
);

/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
async function listModels(request, { params }, forceRefreshOverride = null) {
  try {
    const { id } = await params;
    const forceRefresh = forceRefreshOverride ?? (new URL(request.url).searchParams.get("forceRefresh") === "1");
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (connection.isActive === false) {
      return NextResponse.json({ error: "No active catalog for this account" }, { status: 400 });
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      // Route through the connection's proxy/TLS policy: a private-CA endpoint
      // must be verified with its CA here too, not silently downgraded.
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
      const response = await proxyAwareFetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
      }, {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        // Listing models is best-effort: enforcing a strict proxy here turns a
        // configured-but-inactive pool into "Proxy required but none resolved".
        tlsCa: proxy.tlsCa || "",
        tlsInsecure: proxy.tlsInsecure === true,
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        syncedAt: Date.now(),
        models: withModelCapabilities(connection.provider, models)
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
      const response = await proxyAwareFetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`
        },
      }, {
        connectionProxyEnabled: proxy.connectionProxyEnabled === true,
        connectionProxyUrl: proxy.connectionProxyUrl || "",
        connectionNoProxy: proxy.connectionNoProxy || "",
        vercelRelayUrl: proxy.vercelRelayUrl || "",
        // Listing models is best-effort: enforcing a strict proxy here turns a
        // configured-but-inactive pool into "Proxy required but none resolved".
        tlsCa: proxy.tlsCa || "",
        tlsInsecure: proxy.tlsInsecure === true,
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        syncedAt: Date.now(),
        models: withModelCapabilities(connection.provider, models)
      });
    }

    const config = PROVIDER_MODELS_CONFIG[connection.provider];
    if (!config) {
      // Providers covered by the shared model catalog (REGISTRY_MODEL_ENDPOINTS and
      // the other live-catalog providers) resolve through the sync/discovery
      // pipeline instead of answering 400.
      const result = supportsLiveCatalog(connection)
        ? await (await import("@/lib/modelCatalog/sync")).getProviderCatalog(connection.provider, forceRefresh)
        : await (await import("@/lib/modelCatalog/discovery")).discoverConnectionModels(connection);
      if (result?.error) {
        return NextResponse.json({ error: result.error }, { status: result.status || 502 });
      }
      const models = withProviderPrefix(connection.provider, result.models || []);
      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        syncedAt: result.syncedAt ?? Date.now(),
        ...(result.unsaved ? { unsaved: true } : {}),
        ...(result.warning ? { warning: result.warning } : {}),
        models: withModelCapabilities(connection.provider, models),
      });
    }

    // Plain registry/HTTP configs (no per-provider resolver) read the scheduler's
    // saved catalog on GET: the page mounts this route for every live provider,
    // and hitting each upstream /models endpoint on every mount wastes requests.
    if (typeof config.customResolver !== "function" && !forceRefresh) {
      try {
        const { readProviderCatalogs } = await import("@/lib/db/repos/connectionsRepo.js");
        const saved = (await readProviderCatalogs(new Set([connection.provider]))).get(connection.provider);
        if (saved?.models?.length) {
          return NextResponse.json({
            provider: connection.provider,
            connectionId: connection.id,
            syncedAt: saved.syncedAt || Date.now(),
            models: withModelCapabilities(
              connection.provider,
              withProviderPrefix(connection.provider, saved.models),
            ),
          });
        }
      } catch (error) {
        console.warn("Could not load saved provider catalog", error.name);
      }
    }

    // Config-driven custom resolver path (OAuth refresh, non-OpenAI shape, etc.)
    if (typeof config.customResolver === "function") {
      const result = await config.customResolver(connection, { forceRefresh });
      if (result.error) {
        return NextResponse.json({ error: result.error }, { status: result.status || 500 });
      }
      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        syncedAt: Date.now(),
        models: withModelCapabilities(connection.provider, result.models),
        ...(result.warning ? { warning: result.warning } : {})
      });
    }

    // Get auth token
    const token = connection.providerSpecificData?.copilotToken || connection.accessToken || connection.apiKey;
    if (!token) {
      return NextResponse.json({ error: "No valid token found" }, { status: 401 });
    }

    // Build request URL
    let url = config.url;
    if (config.authQuery) {
      url += `?${config.authQuery}=${token}`;
    }

    // Build headers
    const headers = { ...config.headers };
    if (config.authHeader && !config.authQuery) {
      headers[config.authHeader] = (config.authPrefix || "") + token;
    }

    // Make request
    const fetchOptions = {
      method: config.method,
      headers
    };

    if (config.body && config.method === "POST") {
      fetchOptions.body = JSON.stringify(config.body);
    }

    const response = await fetch(url, fetchOptions);

    if (!response.ok) {
      const errorText = await response.text();
      console.log(`Error fetching models from ${connection.provider}:`, errorText);
      return NextResponse.json(
        { error: `Failed to fetch models: ${response.status}` },
        { status: response.status }
      );
    }

    const data = await response.json();
    const models = config.parseResponse(data);

    if (forceRefresh) {
      try {
        const { saveProviderCatalog } = await import("@/lib/db/repos/connectionsRepo.js");
        // Stored catalogs keep base ids (nous/qoder ids carry the provider prefix only on the wire).
        const stored = PREFIXED_MODEL_PROVIDERS.includes(connection.provider)
          ? models.map((model) => ({
              ...model,
              id: model.id.startsWith(`${connection.provider}/`)
                ? model.id.slice(connection.provider.length + 1)
                : model.id,
            }))
          : models;
        await saveProviderCatalog(connection, {
          provider: connection.provider,
          models: stored,
          syncedAt: Date.now(),
        });
      } catch (error) {
        console.warn("Could not save refreshed provider catalog", error.name);
      }
    }

    return NextResponse.json({
      provider: connection.provider,
      connectionId: connection.id,
      syncedAt: Date.now(),
      models: withModelCapabilities(connection.provider, models)
    });
  } catch (error) {
    console.log("Error fetching provider models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

export function GET(request, context) {
  return listModels(request, context);
}

export function POST(request, context) {
  return listModels(request, context, true);
}
