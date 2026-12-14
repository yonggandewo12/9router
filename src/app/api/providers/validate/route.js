import { NextResponse } from "next/server";
import { ACCEPT_ENCODING } from "open-sse/utils/zstdCompat.js";
import { getProviderNodeById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomEmbeddingProvider, AI_PROVIDERS } from "@/shared/constants/providers";
import { getDefaultModel } from "open-sse/config/providerModels.js";
import { resolveOllamaLocalHost, resolveXiaomiTokenplanBaseUrl, PROVIDERS } from "open-sse/config/providers.js";
import { openaiToCommandCodeRequest } from "open-sse/translator/request/openai-to-commandcode.js";
import { buildCommandCodeHeaders } from "open-sse/shared/commandCodeHeaders.js";
import { resolveQoderCredentials, resolveQoderModels } from "open-sse/services/qoderModels.js";
import { probeBedrockCredentials } from "open-sse/executors/bedrock.js";
import { ZCODE_SYSTEM_BLOCKS } from "open-sse/shared/zcode/systemPrompt.js";
import { probeDesearchApiKey } from "open-sse/services/desearch.js";
import {
  createNousApiKeyProbe,
  getNousApiKeyValidationError,
  isNousApiKeyAccepted,
} from "open-sse/services/nous.js";
import { normalizeProviderId } from "@/lib/providerNormalization";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { hasWebIdentityProbe, fetchWebIdentity } from "open-sse/services/webIdentity.js";

// Endpoint-level TLS policy stored on compatible nodes: trust their CA (still
// full verification) or skip verification for that node only.
function nodeTlsOptions(node) {
  return { tlsCa: node?.tlsCa || "", tlsInsecure: node?.tlsInsecure === true };
}

function authProbeResult(status, { acceptedStatuses = [], credential = "API key" } = {}) {
  if (status === 401 || status === 403) {
    return { valid: false, error: `Invalid ${credential}` };
  }
  if ((status >= 200 && status < 300) || acceptedStatuses.includes(status)) {
    return { valid: true, error: null };
  }
  return {
    valid: false,
    inconclusive: true,
    error: `Unable to verify ${credential} (upstream returned ${status})`,
  };
}

async function responseHasKnownAuthError(res) {
  let body;
  try {
    body = typeof res.text === "function" ? await res.text() : JSON.stringify(await res.json());
  } catch {
    return false;
  }
  return /api[_\s-]?key[_\s-]?(?:invalid|not[_\s-]?valid|expired|revoked|missing)/i.test(body || "")
    || /invalid[_\s-]?(?:api[_\s-]?)?key/i.test(body || "")
    || /\b(?:unauthenticated|unauthorized|authentication[_\s-]?failed|invalid[_\s-]?credential|permission[_\s-]?denied)\b/i.test(body || "");
}

async function vertexProbeResult(res) {
  // Vertex can report an invalid key as HTTP 400 (API_KEY_INVALID). Other 400s
  // and model 404s only prove that the request passed authentication.
  if ((res.status === 400 || res.status === 404) && await responseHasKnownAuthError(res)) {
    return { valid: false, error: "Invalid API key" };
  }
  return authProbeResult(res.status, { acceptedStatuses: [400, 404] });
}
import { createKimiApiKeyProbe, isKimiApiKeyAccepted } from "open-sse/services/kimi.js";

// Probe a webSearch/webFetch provider using its searchConfig/fetchConfig.
// Returns null when this provider is not handled by the web probe.
async function probeWebProvider(provider, apiKey) {
  const p = AI_PROVIDERS[provider];
  if (!p) return null;
  // Skip if provider has dual-purpose (LLM + search), let LLM validate handle it
  const kinds = p.serviceKinds || ["llm"];
  const isWebOnly = kinds.every((k) => k === "webSearch" || k === "webFetch");
  if (!isWebOnly) return null;
  const cfg = p.searchConfig || p.fetchConfig;
  if (!cfg) return null;
  if (cfg.authType === "none") return { valid: true, error: null }; // no-auth (e.g. searxng)

  let url = cfg.validateUrl || cfg.baseUrl;
  const headers = { "Content-Type": "application/json" };
  let body;

  // Apply auth based on authHeader
  switch (cfg.authHeader) {
    case "bearer":              headers["Authorization"] = `Bearer ${apiKey}`; break;
    case "x-api-key":           headers["x-api-key"] = apiKey; break;
    case "x-subscription-token":headers["x-subscription-token"] = apiKey; break;
    case "key":                 url += `?key=${encodeURIComponent(apiKey)}&q=ping&cx=test`; break; // google-pse
    case "api_key":             url += `?api_key=${encodeURIComponent(apiKey)}&q=ping&engine=google`; break; // searchapi
  }

  // Minimal body for POST endpoints; GET sends nothing
  if (cfg.method === "POST") {
    body = JSON.stringify({ query: "ping", q: "ping", url: "https://example.com" });
  }

  const res = await fetch(url, { method: cfg.method, headers, body, signal: AbortSignal.timeout(8000) });
  return authProbeResult(res.status);
}

// Probe a media provider (tts/embedding/stt/image/video) using *Config.
// Returns a validation result, or null to skip (let default handler decide).
async function probeMediaProvider(provider, apiKey) {
  const p = AI_PROVIDERS[provider];
  if (!p) return null;
  // A web-cookie provider can be media-kind (muse-web / grok-web / chatgpt-web
  // are image-capable) while its credential is a session jar. The media probe only
  // understands *Config keys, so it would hit the no-config "best-effort
  // accept" below and validate ANY value as healthy — including a dead jar.
  // Defer to the session-identity branch in the main handler instead.
  if (hasWebIdentityProbe(provider)) return null;
  const MEDIA_KINDS = new Set(["tts", "embedding", "stt", "image", "video", "music", "imageToText"]);
  const kinds = p.serviceKinds || ["llm"];
  const isMediaOnly = kinds.every((k) => MEDIA_KINDS.has(k));
  if (!isMediaOnly) return null;
  const cfg = p.ttsConfig || p.sttConfig || p.embeddingConfig || p.imageConfig || p.videoConfig || p.musicConfig;
  // Without an authentication probe there is no evidence to mark the key valid.
  if (!cfg) {
    return { valid: false, inconclusive: true, error: "No authentication probe is available for this provider" };
  }
  if (p.noAuth || cfg.authType === "none") return { valid: true, error: null };
  // These schemes need provider-specific data that this endpoint does not have.
  if (cfg.authHeader === "playht" || cfg.authHeader === "aws-sigv4") {
    return { valid: false, inconclusive: true, error: "No authentication probe is available for this provider" };
  }

  const headers = { "Content-Type": "application/json", ...(cfg.extraHeaders || {}) };

  switch (cfg.authHeader) {
    case "bearer":     headers["Authorization"] = `Bearer ${apiKey}`; break;
    case "key":        headers["Authorization"] = `Key ${apiKey}`; break;
    case "x-api-key":  headers["x-api-key"] = apiKey; break;
    case "x-key":      headers["x-key"] = apiKey; break;
    case "xi-api-key": headers["xi-api-key"] = apiKey; break;
    case "token":      headers["Authorization"] = `Token ${apiKey}`; break;
    case "basic":      headers["Authorization"] = `Basic ${apiKey}`; break;
    default: return null;
  }

  const method = cfg.method || "POST";
  const res = await fetch(cfg.baseUrl, {
    method,
    headers,
    body: method === "GET" ? undefined : JSON.stringify({ input: "ping", text: "ping", prompt: "ping", model: getDefaultModel(provider) || "test" }),
    signal: AbortSignal.timeout(8000),
  });
  return authProbeResult(res.status);
}

// POST /api/providers/validate - Validate API key with provider
export async function POST(request) {
  try {
    const body = await request.json();
    const provider = normalizeProviderId(body.provider);
    const { apiKey, providerSpecificData } = body;

    const isNoAuth = AI_PROVIDERS[provider]?.noAuth === true;
    // Same exemption as the create route: a provider can name a providerSpecificData field
    // that replaces the API key (Bedrock's `profile`), so validating that setup must not 400.
    const apiKeySubstitute = AI_PROVIDERS[provider]?.apiKeyOptionalWith;
    const hasApiKeySubstitute = !!(apiKeySubstitute && providerSpecificData?.[apiKeySubstitute]);
    if (!provider || (!apiKey && provider !== "ollama-local" && !isNoAuth && !hasApiKeySubstitute)) {
      return NextResponse.json({ error: "Provider and API key required" }, { status: 400 });
    }

    let isValid = false;
    let error = null;
    let inconclusive = false;
    const applyValidationResult = (result) => {
      isValid = result.valid;
      error = result.error;
      inconclusive = result.inconclusive === true;
    };

    // Validate with each provider
    try {
      if (isOpenAICompatibleProvider(provider)) {
        const node = await getProviderNodeById(provider);
        if (!node) {
          return NextResponse.json({ error: "OpenAI Compatible node not found" }, { status: 404 });
        }
        const modelsUrl = `${node.baseUrl?.replace(/\/$/, "")}/models`;
        const res = await proxyAwareFetch(modelsUrl, {
          headers: { "Authorization": `Bearer ${apiKey}` },
        }, nodeTlsOptions(node));
        return NextResponse.json(authProbeResult(res.status));
      }

      // Custom Embedding nodes: probe /models (most embedding APIs are OpenAI-compatible)
      if (isCustomEmbeddingProvider(provider)) {
        const node = await getProviderNodeById(provider);
        if (!node) {
          return NextResponse.json({ error: "Custom Embedding node not found" }, { status: 404 });
        }
        const baseUrl = node.baseUrl?.replace(/\/$/, "");
        const modelsRes = await proxyAwareFetch(`${baseUrl}/models`, {
          headers: { "Authorization": `Bearer ${apiKey}` },
        }, nodeTlsOptions(node));
        if (modelsRes.ok) {
          return NextResponse.json({ valid: true, error: null });
        }
        // Auth errors are definitive. Rate limits and server errors say nothing
        // about the key and must not trigger a second, billable probe.
        if (modelsRes.status === 401 || modelsRes.status === 403 || modelsRes.status === 429 || modelsRes.status >= 500) {
          return NextResponse.json(authProbeResult(modelsRes.status));
        }
        // Fallback: probe /embeddings with a common test model — many providers lack /models
        const embedRes = await proxyAwareFetch(`${baseUrl}/embeddings`, {
          method: "POST",
          headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: "test", input: "ping" }),
        }, nodeTlsOptions(node));
        // A provider-documented 400 ("model not found") proves the request passed
        // auth; 429/5xx and unknown statuses remain inconclusive.
        return NextResponse.json(authProbeResult(embedRes.status, { acceptedStatuses: [400] }));
      }

      if (isAnthropicCompatibleProvider(provider)) {
        const node = await getProviderNodeById(provider);
        if (!node) {
          return NextResponse.json({ error: "Anthropic Compatible node not found" }, { status: 404 });
        }

        let normalizedBase = node.baseUrl?.trim().replace(/\/$/, "") || "";
        if (normalizedBase.endsWith("/messages")) {
          normalizedBase = normalizedBase.slice(0, -9); // remove /messages
        }

        const messagesUrl = `${normalizedBase}/v1/messages`;
        const model = node.defaultModel || "claude-3-haiku-20240307";

        const res = await proxyAwareFetch(messagesUrl, {
          method: "POST",
          headers: {
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            "Authorization": `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            max_tokens: 1,
            messages: [{ role: "user", content: "test" }],
          }),
        }, nodeTlsOptions(node));

        // A 400 can be a model/request rejection after authentication. A 529 is
        // upstream overload, not proof that the key works.
        return NextResponse.json(authProbeResult(res.status, { acceptedStatuses: [400] }));
      }

      if (provider === "cloudflare-ai") {
        const { providerSpecificData } = body;
        const accountId = providerSpecificData?.accountId;
        if (!accountId) {
          return NextResponse.json({ valid: false, error: "Missing Account ID" });
        }
        const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
        const cfRes = await fetch(url, {
          method: "POST",
          headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: getDefaultModel("cloudflare-ai"),
            messages: [{ role: "user", content: "test" }],
            max_tokens: 1,
          }),
        });
        if (cfRes.status === 404) {
          return NextResponse.json({ valid: false, error: "Invalid API token or Account ID" });
        }
        return NextResponse.json(authProbeResult(cfRes.status, {
          acceptedStatuses: [400],
          credential: "API token or Account ID",
        }));
      }

      if (provider === "azure") {
        const { providerSpecificData } = body;
        const endpoint = (providerSpecificData?.azureEndpoint || "").replace(/\/$/, "");
        const deployment = providerSpecificData?.deployment || "gpt-4";
        const apiVersion = providerSpecificData?.apiVersion || "2024-10-01-preview";
        const organization = providerSpecificData?.organization;

        const url = `${endpoint}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
        const headers = {
          "api-key": apiKey,
          "Content-Type": "application/json",
        };
        if (organization) headers["OpenAI-Organization"] = organization;

        const azureRes = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            messages: [{ role: "user", content: "test" }],
            max_tokens: 1,
          }),
        });
        return NextResponse.json(authProbeResult(azureRes.status, {
          acceptedStatuses: [400],
          credential: "API key or Azure configuration",
        }));
      }

      // AWS-signed providers (Bedrock) have no bearer key for the generic probes below, which
      // would reject bedrock outright and send bedrock-xai to a literal "{region}" host.
      if (AI_PROVIDERS[provider]?.credentialForm === "aws") {
        const result = await probeBedrockCredentials({ apiKey, providerSpecificData }, fetch);
        if (!result.valid && /HTTP (?:429|5\d\d)|timed out/i.test(result.error || "")) {
          return NextResponse.json({ ...result, inconclusive: true });
        }
        return NextResponse.json(result);
      }

      if (provider === "desearch") {
        return NextResponse.json(await probeDesearchApiKey(apiKey));
      }

      // Generic probe for webSearch/webFetch providers (config-driven)
      const webResult = await probeWebProvider(provider, apiKey);
      if (webResult !== null) {
        return NextResponse.json(webResult);
      }

      // Generic probe for tts/embedding providers (config-driven)
      const mediaResult = await probeMediaProvider(provider, apiKey);
      if (mediaResult !== null) {
        return NextResponse.json(mediaResult);
      }

      switch (provider) {
        case "fal-ai": {
          // Match saved-connection tests: check auth without queueing a paid image.
          const res = await fetch("https://api.fal.ai/v1/models?limit=1", {
            headers: { Authorization: `Key ${apiKey}` },
            signal: AbortSignal.timeout(8000),
          });
          const result = authProbeResult(res.status);
          if (result.inconclusive) result.error = `Unable to verify API key (Fal returned ${res.status})`;
          applyValidationResult(result);
          break;
        }

        case "openai":
          const openaiRes = await fetch("https://api.openai.com/v1/models", {
            headers: { "Authorization": `Bearer ${apiKey}` },
          });
          applyValidationResult(authProbeResult(openaiRes.status));
          break;

        case "vercel-ai-gateway":
          const vercelAiGatewayRes = await fetch("https://ai-gateway.vercel.sh/v1/models", {
            headers: { "Authorization": `Bearer ${apiKey}` },
          });
          applyValidationResult(authProbeResult(vercelAiGatewayRes.status));
          break;

        case "anthropic":
          const anthropicRes = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: {
              "x-api-key": apiKey,
              "anthropic-version": "2023-06-01",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: "claude-3-haiku-20240307",
              max_tokens: 1,
              messages: [{ role: "user", content: "test" }],
            }),
          });
          applyValidationResult(authProbeResult(anthropicRes.status, { acceptedStatuses: [400] }));
          break;

        case "gemini":
          const geminiRes = await fetch(`https://generativelanguage.googleapis.com/v1/models?key=${apiKey}`);
          applyValidationResult(authProbeResult(geminiRes.status));
          break;

        case "openrouter":
          const openrouterRes = await fetch("https://openrouter.ai/api/v1/models", {
            headers: { "Authorization": `Bearer ${apiKey}` },
          });
          applyValidationResult(authProbeResult(openrouterRes.status));
          break;


        case "nous": {
          // Nous exposes /models publicly, so a models request cannot validate
          // the Portal key. Use the smallest authenticated inference instead.
          const probe = createNousApiKeyProbe(apiKey);
          const res = await fetch(probe.url, {
            ...probe.options,
            signal: AbortSignal.timeout(8000),
          });
          isValid = isNousApiKeyAccepted(res.status);
          if (!isValid) {
            error = getNousApiKeyValidationError(res.status);
            inconclusive = res.status !== 401 && res.status !== 403;
          }
          break;
        }
        case "glm":
        case "glm-cn":
        case "minimax":
        case "minimax-cn":
        case "alicode-intl":
        case "alims-intl":
        case "alicode":
        case "agentrouter": {
          // Use baseUrl from PROVIDERS (DRY); separate openai-format vs claude-format flow
          const cfg = PROVIDERS[provider];
          const isOpenAiFormat = provider === "glm-cn" || provider === "alicode" || provider === "alicode-intl" || provider === "alims-intl";

          if (isOpenAiFormat) {
            const testModel = getDefaultModel(provider);
            const res = await fetch(cfg.baseUrl, {
              method: "POST",
              headers: { "Authorization": `Bearer ${apiKey}`, "content-type": "application/json" },
              body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
            });
            applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400] }));
          } else {
            const testModel = getDefaultModel(provider) || "claude-sonnet-4-20250514";
            const res = await fetch(cfg.baseUrl, {
              method: "POST",
              headers: {
                "x-api-key": apiKey,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
                ...(cfg.headers || {}),
              },
              body: JSON.stringify({ model: testModel, max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
            });
            // 400 = model resolution error but auth passed (e.g. agentrouter "no available channel")
            applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400] }));
          }
          break;
        }
        case "zcode": {
          // The zcode-plan lane authenticates with the OAuth JWT (or a pasted
          // one) as Bearer and rejects any request whose system prompt is not
          // the official ZCode agent prompt (405 code:3012), so the probe has
          // to carry ZCODE_SYSTEM_BLOCKS to say anything about the key.
          const res = await fetch(PROVIDERS.zcode.baseUrl, {
            method: "POST",
            headers: { "Authorization": `Bearer ${apiKey}`, "content-type": "application/json" },
            body: JSON.stringify({
              model: getDefaultModel(provider) || "GLM-5.3-Flash",
              max_tokens: 1,
              system: ZCODE_SYSTEM_BLOCKS,
              messages: [{ role: "user", content: "test" }],
            }),
            signal: AbortSignal.timeout(8000),
          });
          applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400] }));
          break;
        }
        case "kimi": {
          const probe = createKimiApiKeyProbe(apiKey);
          const res = await fetch(probe.url, {
            ...probe.options,
            signal: AbortSignal.timeout(8000)
          });
          isValid = isKimiApiKeyAccepted(res.status);
          break;
        }
        case "volcengine-ark":
        case "byteplus": {
          const res = await fetch(PROVIDERS[provider]?.baseUrl, {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${apiKey}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: getDefaultModel(provider),
              max_tokens: 1,
              messages: [{ role: "user", content: "test" }],
            }),
          });
          applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400] }));
          break;
        }

        case "deepseek":
        case "groq":
        case "xai":
        case "mistral":
        case "perplexity":
        case "together":
        case "fireworks":
        case "cerebras":
        case "cohere":
        case "nebius":
        case "siliconflow":
        case "hyperbolic":
        case "ollama":
        case "ollama-local":
        case "assemblyai":
        case "nanobanana":
        case "chutes":
        case "runcrate":
        case "synthetic":
        case "xiaomi-mimo":
        case "xiaomi-tokenplan":
        case "nvidia": {
          const endpoints = {
            ...Object.fromEntries(
              Object.entries(PROVIDERS).filter(([, t]) => t.validateUrl).map(([id, t]) => [id, t.validateUrl])
            ),
            // dynamic URLs (depend on providerSpecificData) — kept inline
            "ollama-local": `${resolveOllamaLocalHost({ providerSpecificData })}/api/tags`,
            "xiaomi-tokenplan": `${resolveXiaomiTokenplanBaseUrl({ providerSpecificData })}/models`,
          };
          const headers = {};
          if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
          const res = await fetch(endpoints[provider], { headers, signal: AbortSignal.timeout(8000) });
          // xai returns 400 for bad key, 403 for valid-but-no-credit. Other providers use 401.
          if (provider === "xai") {
            // xAI uses 400 for a bad key and 403 for a valid key without credit.
            if (res.status === 400) {
              isValid = false;
              error = "Invalid API key";
              inconclusive = false;
            } else if (res.status === 403) {
              isValid = true;
              error = null;
              inconclusive = false;
            } else {
              applyValidationResult(authProbeResult(res.status));
            }
          } else if (provider === "xiaomi-tokenplan") {
            // /models returns 403 for valid keys lacking list permission.
            if (res.status === 403) {
              isValid = true;
              error = null;
              inconclusive = false;
            } else {
              applyValidationResult(authProbeResult(res.status));
            }
          } else {
            applyValidationResult(authProbeResult(res.status));
          }
          break;
        }

        case "opencode-go": {
          // ponytail: session id derived from key hash so validate looks like a normal session; upgrade path = per-request session from executor
          const sessionId = "validate-" + (await import("node:crypto")).createHash("sha256").update(apiKey).digest("hex").slice(0, 16);
          const res = await fetch("https://opencode.ai/inference/go/openai/v1/chat/completions", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}`, "x-opencode-session": sessionId },
            body: JSON.stringify({
              model: getDefaultModel("opencode-go"),
              messages: [{ role: "user", content: "ping" }],
              max_tokens: 1,
              stream: false,
            }),
          });
          applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400] }));
          break;
        }

        case "commandcode": {
          const cfg = PROVIDERS.commandcode;
          const model = getDefaultModel("commandcode");
          const payload = openaiToCommandCodeRequest(model, {
            messages: [{ role: "user", content: "ping" }],
            max_tokens: 1,
            stream: false,
          }, false);
          const res = await fetch(cfg.baseUrl, {
            method: "POST",
            headers: buildCommandCodeHeaders({ apiKey, sessionId: payload.threadId }),
            body: JSON.stringify(payload),
          });
          applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400] }));
          break;
        }

        case "deepgram": {
          const res = await fetch("https://api.deepgram.com/v1/projects", {
            headers: { "Authorization": `Token ${apiKey}` },
          });
          applyValidationResult(authProbeResult(res.status));
          break;
        }

        case "blackbox": {
          const res = await fetch("https://api.blackbox.ai/chat/completions", {
            method: "POST",
            headers: {
              "Authorization": `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: "gpt-4o",
              messages: [{ role: "user", content: "test" }],
              max_tokens: 10,
            }),
          });
          // Returns 401 for invalid key, 200 for valid, 400 for malformed
          applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400] }));
          break;
        }

        case "vertex": {
          // Raw key: probe global endpoint (always 404 for unknown model, never 401)
          // SA JSON: attempt token mint via JWT assertion
          const saJson = (() => { try { const p = JSON.parse(apiKey); return p.type === "service_account" ? p : null; } catch { return null; } })();
          if (saJson) {
            // Validate SA JSON has required fields
            isValid = !!(saJson.client_email && saJson.private_key && saJson.project_id);
          } else {
            // Raw key: probe Vertex — 404 means key is valid (model just doesn't exist), 401 means invalid key
            const probeRes = await fetch(
              `https://aiplatform.googleapis.com/v1/publishers/google/models/__probe__:generateContent?key=${apiKey}`,
              { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
            );
            applyValidationResult(await vertexProbeResult(probeRes));
          }
          break;
        }

        case "vertex-partner": {
          const saJson = (() => { try { const p = JSON.parse(apiKey); return p.type === "service_account" ? p : null; } catch { return null; } })();
          if (saJson) {
            isValid = !!(saJson.client_email && saJson.private_key && saJson.project_id);
          } else {
            const probeRes = await fetch(
              `https://aiplatform.googleapis.com/v1/publishers/google/models/__probe__:generateContent?key=${apiKey}`,
              { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
            );
            applyValidationResult(await vertexProbeResult(probeRes));
          }
          break;
        }

        case "grok-web": {
          const token = apiKey.startsWith("sso=") ? apiKey.slice(4) : apiKey;
          // Cloudflare-bypass: send POST with same browser fingerprint headers as GrokWebExecutor
          const randomHex = (n) => {
            const a = new Uint8Array(n);
            crypto.getRandomValues(a);
            return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
          };
          const statsigId = Buffer.from("e:TypeError: Cannot read properties of null (reading 'children')").toString("base64");
          const traceId = randomHex(16);
          const spanId = randomHex(8);
          const res = await fetch("https://grok.com/rest/app-chat/conversations/new", {
            method: "POST",
            headers: {
              Accept: "*/*",
              "Accept-Encoding": ACCEPT_ENCODING,
              "Accept-Language": "en-US,en;q=0.9",
              "Cache-Control": "no-cache",
              "Content-Type": "application/json",
              Cookie: `sso=${token}`,
              Origin: "https://grok.com",
              Pragma: "no-cache",
              Referer: "https://grok.com/",
              "Sec-Ch-Ua": '"Google Chrome";v="136", "Chromium";v="136", "Not(A:Brand";v="24"',
              "Sec-Ch-Ua-Mobile": "?0",
              "Sec-Ch-Ua-Platform": '"macOS"',
              "Sec-Fetch-Dest": "empty",
              "Sec-Fetch-Mode": "cors",
              "Sec-Fetch-Site": "same-origin",
              "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
              "x-statsig-id": statsigId,
              "x-xai-request-id": crypto.randomUUID(),
              traceparent: `00-${traceId}-${spanId}-00`,
            },
            body: JSON.stringify({
              temporary: true, modelName: "grok-4", modelMode: "MODEL_MODE_GROK_4", message: "ping",
              fileAttachments: [], imageAttachments: [],
              disableSearch: false, enableImageGeneration: false, returnImageBytes: false,
              returnRawGrokInXaiRequest: false, enableImageStreaming: false, imageGenerationCount: 0,
              forceConcise: false, toolOverrides: {}, enableSideBySide: true, sendFinalMetadata: true,
              isReasoning: false, disableTextFollowUps: true, disableMemory: true,
              forceSideBySide: false, isAsyncChat: false, disableSelfHarmShortCircuit: false,
            }),
          });
          if (res.status === 401 || res.status === 403) {
            isValid = false;
            inconclusive = false;
            error = "Invalid SSO cookie — re-paste from grok.com DevTools → Cookies → sso";
          } else {
            // 400 proves the cookie passed auth but the probe request was bad;
            // rate limits and server errors do not prove anything.
            applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400], credential: "SSO cookie" }));
          }
          break;
        }

        case "perplexity-web": {
          let sessionToken = apiKey;
          if (sessionToken.startsWith("__Secure-next-auth.session-token=")) {
            sessionToken = sessionToken.slice("__Secure-next-auth.session-token=".length);
          }
          const tz = typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "UTC";
          const res = await fetch("https://www.perplexity.ai/rest/sse/perplexity_ask", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream",
              Origin: "https://www.perplexity.ai",
              Referer: "https://www.perplexity.ai/",
              "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
              "X-App-ApiClient": "default",
              "X-App-ApiVersion": "2.18",
              Cookie: `__Secure-next-auth.session-token=${sessionToken}`,
            },
            body: JSON.stringify({
              query_str: "ping",
              params: {
                query_str: "ping", search_focus: "internet", mode: "concise", model_preference: "pplx_pro",
                sources: ["web"], attachments: [],
                frontend_uuid: crypto.randomUUID(), frontend_context_uuid: crypto.randomUUID(),
                version: "2.18", language: "en-US", timezone: tz,
                search_recency_filter: null, is_incognito: true, use_schematized_api: true, last_backend_uuid: null,
              },
            }),
          });
          if (res.status === 401 || res.status === 403) {
            isValid = false;
            inconclusive = false;
            error = "Invalid session cookie — re-paste __Secure-next-auth.session-token from perplexity.ai";
          } else {
            applyValidationResult(authProbeResult(res.status, { acceptedStatuses: [400], credential: "session cookie" }));
          }
          break;
        }

        case "qoder":
        case "qoder-cn": {
          // PAT (pt-...) needs the job-token exchange before it can sign
          // anything — the generic OpenAI-compat probe below can't validate it.
          try {
            const proxyOptions = await resolveConnectionProxyConfig(providerSpecificData || {});
            const resolved = await resolveQoderCredentials({ provider, apiKey, providerSpecificData }, proxyOptions, AbortSignal.timeout(8000));
            const result = await resolveQoderModels(resolved, { forceRefresh: true, proxyOptions });
            isValid = !!result?.models?.length;
          } catch (err) {
            isValid = false;
            inconclusive = true;
            error = err.message;
          }
          break;
        }

        default: {
          // Cookie-auth web providers (deepseek-web, muse-web, chatgpt-web,
          // uc-web, …) have no key endpoint to probe. Without this they would fall to the
          // generic OpenAI probe below, which sends the cookie jar as
          // `Authorization: Bearer <jar>` to an HTML page — the 200 that page returns marks
          // a DEAD session as valid. Use the session-identity probe instead, which is the
          // only check that can tell a live jar from a stale one.
          if (hasWebIdentityProbe(provider)) {
            const identity = await fetchWebIdentity(provider, apiKey);
            if (identity.status === "valid") {
              isValid = true;
            } else if (identity.status === "invalid") {
              isValid = false;
              error = identity.error || "Session is no longer valid";
            } else {
              // No identity proof means no successful authentication. Keep this
              // distinct from an explicitly rejected/expired session.
              isValid = false;
              inconclusive = true;
              error = `Could not verify the session: ${identity.error}`;
            }
            break;
          }

          // Generic probe for OpenAI-compatible providers (config-driven from PROVIDERS)
          const cfg = PROVIDERS[provider];
          if (!cfg || cfg.format !== "openai" || !cfg.baseUrl) {
            return NextResponse.json({ error: "Provider validation not supported" }, { status: 400 });
          }
          if (cfg.noAuth) {
            isValid = true;
            break;
          }
          // Build auth headers based on cfg.authHeader (default: bearer)
          const headers = { "Content-Type": "application/json", ...(cfg.headers || {}) };
          if (cfg.authHeader === "x-api-key") headers["X-API-Key"] = apiKey;
          else headers["Authorization"] = `Bearer ${apiKey}`;
          // Try /models first (fast GET), fallback to chat probe on ambiguous response
          const modelsUrl = cfg.baseUrl.replace(/\/chat\/completions$/, "/models").replace(/\/chatbot$/, "/models");
          let probeOk = null;
          try {
            const probeRes = await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(8000) });
            if (probeRes.status === 401 || probeRes.status === 403) probeOk = false;
            else if (probeRes.ok) probeOk = true;
          } catch { /* fallback to chat */ }
          if (probeOk !== null) {
            isValid = probeOk;
            break;
          }
          // Fallback: minimal chat probe
          const defaultModel = getDefaultModel(provider) || "test";
          const chatRes = await fetch(cfg.baseUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({ model: defaultModel, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
            signal: AbortSignal.timeout(10000),
          });
          applyValidationResult(authProbeResult(chatRes.status));
          break;
        }
      }
    } catch (err) {
      error = err.message;
      isValid = false;
      inconclusive = true;
    }

    return NextResponse.json({
      valid: isValid,
      error: error || (isValid ? null : "Invalid API key"),
      ...(inconclusive ? { inconclusive: true } : {}),
    });
  } catch (error) {
    console.log("Error validating API key:", error);
    return NextResponse.json({ error: "Validation failed" }, { status: 500 });
  }
}
