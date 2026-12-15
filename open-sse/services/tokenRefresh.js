import { PROVIDERS } from "../config/providers.js";
import { tlsPolicyForProvider } from "../../src/lib/network/tlsConfig.js";
import { OAUTH_ENDPOINTS, REFRESH_LEAD_MS } from "../config/appConstants.js";
import {
  refreshXaiToken,
  refreshAccessToken,
  refreshKimiToken,
  refreshClineToken,
  refreshClaudeOAuthToken,
  refreshGoogleToken,
  refreshCodexToken,
  refreshKiroToken,
  refreshIflowToken,
  refreshGitHubToken,
  refreshCopilotToken,
  refreshCodebuddyToken,
  refreshCodebuddyIntlToken,
  refreshXiaohuanxiongToken,
  refreshTraeToken,
  refreshZedToken,
  refreshWindsurfToken,
  refreshMiniMaxCodeToken,
  refreshNousToken,
  refreshOpencodeToken,
  refreshChatgptToken,
  classifyOAuthRefreshError,
} from "./tokenRefresh/providers.js";
import { refreshCodeartsFromCredentials } from "../shared/codearts/auth.js";
import { refreshDevecoFromCredentials } from "../shared/deveco/auth.js";
import { refreshQoderDeviceToken } from "../shared/qoder/refresh.js";
import { fetchTokenRefresh } from "./tokenRefresh/request.js";
import { refreshGoogleAiPlanToken } from "./googleAiPlanAuth.js";

// Re-export all provider refresh functions (preserves public API for all consumers)
export {
  refreshAccessToken,
  refreshKimiToken,
  refreshClineToken,
  refreshClaudeOAuthToken,
  refreshGoogleToken,
  refreshCodexToken,
  refreshKiroToken,
  refreshIflowToken,
  refreshGitHubToken,
  refreshCopilotToken,
  refreshCodebuddyToken,
  refreshCodebuddyIntlToken,
  refreshTraeToken,
  refreshZedToken,
  refreshWindsurfToken,
  refreshMiniMaxCodeToken,
  refreshNousToken,
  refreshOpencodeToken,
  refreshChatgptToken,
  classifyOAuthRefreshError,
};

export const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export function isUnrecoverableRefreshError(result) {
  return (
    result &&
    typeof result === "object" &&
    (result.error === "unrecoverable_refresh_error" ||
      result.error === "refresh_token_reused" ||
      result.error === "invalid_request" ||
      result.error === "invalid_grant")
  );
}

export function getRefreshLeadMs(provider) {
  if (REFRESH_LEAD_MS[provider]) return REFRESH_LEAD_MS[provider];
  // Legacy id after kimi-coding → kimi merge
  if (provider === "kimi-coding" && REFRESH_LEAD_MS.kimi) return REFRESH_LEAD_MS.kimi;
  return TOKEN_EXPIRY_BUFFER_MS;
}

export function parseVertexSaJson(apiKey) {
  if (typeof apiKey !== "string") return null;
  try {
    const parsed = JSON.parse(apiKey);
    if (parsed.type === "service_account" && parsed.client_email && parsed.private_key && parsed.project_id) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

// Cache Vertex tokens keyed by service account email { token, expiresAt }
const vertexTokenCache = new Map();

export async function refreshVertexToken(saJson, log, proxyOptions = null) {
  const cacheKey = saJson.client_email;
  const cached = vertexTokenCache.get(cacheKey);

  if (cached && cached.expiresAt - Date.now() > 5 * 60 * 1000) {
    return { accessToken: cached.token, expiresAt: cached.expiresAt };
  }

  try {
    const { SignJWT, importPKCS8 } = await import("jose");
    log?.debug?.("TOKEN_REFRESH", `Vertex minting token for ${saJson.client_email}`);
    const privateKey = await importPKCS8(saJson.private_key.replace(/\\n/g, "\n"), "RS256");
    const now = Math.floor(Date.now() / 1000);

    const jwt = await new SignJWT({ scope: "https://www.googleapis.com/auth/cloud-platform" })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(saJson.client_email)
      .setAudience(OAUTH_ENDPOINTS.google.token)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(privateKey);

    const res = await fetchTokenRefresh(OAUTH_ENDPOINTS.google.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt,
      }),
    }, proxyOptions);

    if (!res.ok) {
      const err = await res.text();
      log?.error?.("TOKEN_REFRESH", `Vertex token mint failed: ${err}`);
      return null;
    }

    const { access_token, expires_in } = await res.json();
    const expiresAt = Date.now() + (expires_in ?? 3600) * 1000;

    vertexTokenCache.set(cacheKey, { token: access_token, expiresAt });
    log?.info?.("TOKEN_REFRESH", `Vertex token minted for ${saJson.client_email}`);

    return { accessToken: access_token, expiresAt };
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", `Vertex token error: ${error.message}`);
    return null;
  }
}

function vertexRefreshHandler(c, log) {
  const saJson = parseVertexSaJson(c.apiKey);
  if (!saJson) return null;
  return refreshVertexToken(saJson, log, connectionProxyOptions(c));
}

// A refresh POST has to leave by the same egress the chat request uses: a
// connection configured as proxy-only (strictProxy) must not have its token
// minted over the direct path it is set up never to take. The four fields are
// exactly what chatCore assembles for the request path, so they are read the
// same way here.
function connectionProxyOptions(c) {
  return {
    connectionProxyEnabled: c?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: c?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: c?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: c?.providerSpecificData?.vercelRelayUrl || "",
    proxyPoolId: c?.providerSpecificData?.connectionProxyPoolId || c?.providerSpecificData?.proxyPoolId || null,
    strictProxy: c?.providerSpecificData?.strictProxy === true,
    // Endpoint TLS is a compatible-node feature; OAuth connections never get it.
    ...tlsPolicyForProvider(c?.provider, c?.providerSpecificData),
  };
}

const REFRESH_HANDLERS = {
  "gemini-cli": (c, log) => refreshGoogleToken(c.refreshToken, PROVIDERS["gemini-cli"].clientId, PROVIDERS["gemini-cli"].clientSecret, log, connectionProxyOptions(c)),
  antigravity: (c, log) => refreshGoogleToken(c.refreshToken, PROVIDERS.antigravity.clientId, PROVIDERS.antigravity.clientSecret, log, connectionProxyOptions(c)),
  claude: (c, log) => refreshClaudeOAuthToken(c.refreshToken, log, connectionProxyOptions(c)),
  codex: (c, log) => refreshCodexToken(c.refreshToken, log, connectionProxyOptions(c)),
  iflow: (c, log) => refreshIflowToken(c.refreshToken, log, connectionProxyOptions(c)),
  github: (c, log) => refreshGitHubToken(c.refreshToken, log, connectionProxyOptions(c)),
  kiro: (c, log) => refreshKiroToken(c.refreshToken, c.providerSpecificData, log, connectionProxyOptions(c)),
  xai: (c, log) => refreshXaiToken(c.refreshToken, log, connectionProxyOptions(c)),
  // DPoP-bound grant: the proof key lives in providerSpecificData.dpopJwk
  "google-ai-plan": (c, log) => refreshGoogleAiPlanToken(c, log, connectionProxyOptions(c)),
  chatgpt: (c, log) => refreshChatgptToken(c, log, connectionProxyOptions(c)),
  // Grok CLI shares xAI OAuth client + token endpoint (device-code tokens refresh the same way)
  "grok-cli": (c, log) => refreshXaiToken(c.refreshToken, log, connectionProxyOptions(c)),
  gcli: (c, log) => refreshXaiToken(c.refreshToken, log, connectionProxyOptions(c)),
  "codebuddy-cn": (c, log) => refreshCodebuddyToken(c.refreshToken, log, connectionProxyOptions(c)),
  "codebuddy-intl": (c, log) => refreshCodebuddyIntlToken(c.refreshToken, log, connectionProxyOptions(c)),
  xiaohuanxiong: (c, log) => refreshXiaohuanxiongToken(c.refreshToken, log, connectionProxyOptions(c)),
  // CodeArts mints a temporary Huawei AK/SK, not a bearer token: the DPoP proof
  // and x-agent-user-account it needs live with the stored credentials. The
  // refresh POST rides the connection proxy when one is configured (same field
  // mapping chatCore builds for the request path).
  codearts: (c, log) => refreshCodeartsFromCredentials(c, { log, proxyOptions: connectionProxyOptions(c) }),
  deveco: (c, log) => refreshDevecoFromCredentials(c, { log, proxyOptions: connectionProxyOptions(c) }),
  trae: (c, log) => refreshTraeToken(c.refreshToken, c, log, "trae", connectionProxyOptions(c)),
  "trae-enterprise": (c, log) => refreshTraeToken(c.refreshToken, c, log, "trae-enterprise", connectionProxyOptions(c)),
  cline: (c, log) => refreshClineToken(c.refreshToken, log, connectionProxyOptions(c)),
  // ClinePass shares Cline's WorkOS auth endpoints, so the same refresh works.
  clinepass: (c, log) => refreshClineToken(c.refreshToken, log, connectionProxyOptions(c)),
  zed: () => refreshZedToken(),
  windsurf: (c, log) => refreshWindsurfToken(c, log),
  // Kimi Code OAuth (merged into id `kimi`); legacy id still routes here
  kimi: (c, log) => refreshKimiToken(c.refreshToken, c, log, connectionProxyOptions(c)),
  "kimi-coding": (c, log) => refreshKimiToken(c.refreshToken, c, log, connectionProxyOptions(c)),
  // MiniMax Code — single-use refresh tokens; the handler dedupes by token
  // value and classifies invalid_grant (docs/minimax-code-proxy-plan.md §2.3)
  "minimax-code": (c, log) => refreshMiniMaxCodeToken("minimax-code", c.refreshToken, log, connectionProxyOptions(c)),
  "minimax-code-global": (c, log) => refreshMiniMaxCodeToken("minimax-code-global", c.refreshToken, log, connectionProxyOptions(c)),
  nous: (c, log) => refreshNousToken(c.refreshToken, log, connectionProxyOptions(c)),
  // Qoder device tokens renew on the openapi host (plain JSON, rotates the RT);
  // the refresh POST rides the connection proxy like every other lane.
  qoder: (c, log) => refreshQoderDeviceToken(c, { log, proxyOptions: connectionProxyOptions(c), region: "intl" }),
  "qoder-cn": (c, log) => refreshQoderDeviceToken(c, { log, proxyOptions: connectionProxyOptions(c), region: "cn" }),
  // Go and Zen share the OpenCode Console device grant + token pair.
  "opencode-go": (c, log) => refreshOpencodeToken(c.refreshToken, log, connectionProxyOptions(c)),
  "opencode-zen": (c, log) => refreshOpencodeToken(c.refreshToken, log, connectionProxyOptions(c)),
  vertex: vertexRefreshHandler,
  "vertex-partner": vertexRefreshHandler
};

export async function getAccessToken(provider, credentials, log) {
  if (!credentials || !credentials.refreshToken || typeof credentials.refreshToken !== "string") {
    log?.warn?.("TOKEN_REFRESH", `No valid refresh token available for provider: ${provider}`);
    return null;
  }
  return _getAccessTokenInternal(provider, credentials, log);
}

async function _getAccessTokenInternal(provider, credentials, log) {
  if (provider === "gemini") {
    return refreshGoogleToken(credentials.refreshToken, PROVIDERS.gemini.clientId, PROVIDERS.gemini.clientSecret, log, connectionProxyOptions(credentials));
  }
  const handler = REFRESH_HANDLERS[provider];
  if (!handler) {
    log?.warn?.("TOKEN_REFRESH", `Unsupported provider for token refresh: ${provider}`);
    return null;
  }
  return handler(credentials, log);
}

function credentialsWithProxyOptions(credentials, proxyOptions) {
  if (!proxyOptions) return credentials;
  const providerSpecificData = { ...(credentials?.providerSpecificData || {}) };
  const fields = {
    connectionProxyEnabled: proxyOptions.connectionProxyEnabled ?? proxyOptions.enabled,
    connectionProxyUrl: proxyOptions.connectionProxyUrl ?? proxyOptions.url,
    connectionNoProxy: proxyOptions.connectionNoProxy ?? proxyOptions.noProxy,
    connectionProxyPoolId: proxyOptions.connectionProxyPoolId ?? proxyOptions.proxyPoolId,
    vercelRelayUrl: proxyOptions.vercelRelayUrl,
    strictProxy: proxyOptions.strictProxy,
    // No TLS fields here: this path refreshes OAuth tokens for official
    // providers, and an endpoint TLS policy is a compatible-node feature. The
    // connection's own stored policy (if any) stays in providerSpecificData.
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) providerSpecificData[key] = value;
  }
  return { ...credentials, providerSpecificData };
}

export async function refreshTokenByProvider(provider, credentials, log, proxyOptions = null) {
  if (!credentials.refreshToken) return null;
  const effectiveCredentials = credentialsWithProxyOptions(credentials, proxyOptions);
  const handler = REFRESH_HANDLERS[provider];
  return handler
    ? handler(effectiveCredentials, log)
    : refreshAccessToken(provider, credentials.refreshToken, effectiveCredentials, log, connectionProxyOptions(effectiveCredentials));
}

export function formatProviderCredentials(provider, credentials, log) {
  const config = PROVIDERS[provider];
  if (!config) {
    log?.warn?.("TOKEN_REFRESH", `No configuration found for provider: ${provider}`);
    return null;
  }

  switch (provider) {
    case "gemini":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken,
        projectId: credentials.projectId
      };

    case "claude":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken
      };

    case "codex":
    case "iflow":
    case "openai":
    case "openrouter":
    case "xai":
    case "grok-cli":
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken
      };

    case "antigravity":
    case "gemini-cli":
      return {
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken,
        projectId: credentials.projectId
      };

    default:
      return {
        apiKey: credentials.apiKey,
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken
      };
  }
}

export async function getAllAccessTokens(userInfo, log) {
  const results = {};

  if (userInfo.connections && Array.isArray(userInfo.connections)) {
    for (const connection of userInfo.connections) {
      if (connection.isActive && connection.provider) {
        const token = await getAccessToken(connection.provider, {
          refreshToken: connection.refreshToken,
          providerSpecificData: connection.providerSpecificData,
        }, log);

        if (token) {
          results[connection.provider] = token;
        }
      }
    }
  }

  return results;
}

export async function refreshWithRetry(refreshFn, maxRetries = 3, log = null) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = attempt * 1000;
      log?.debug?.("TOKEN_REFRESH", `Retry ${attempt}/${maxRetries} after ${delay}ms`);
      await new Promise(r => setTimeout(r, delay));
    }

    try {
      const result = await refreshFn();
      if (result) return result;
      // `false` is the "this credential can never be refreshed" answer (no
      // refresh material, no grant for the provider) — retrying it only burns
      // 1s+2s before the client's 401 comes back, and the "all attempts
      // failed" line below would then blame a transient failure for what is
      // really an expired cookie session. null/undefined still mean "this
      // attempt failed", so those keep retrying.
      if (result === false) return null;
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `Attempt ${attempt + 1}/${maxRetries} failed: ${error.message}`);
    }
  }

  log?.error?.("TOKEN_REFRESH", `All ${maxRetries} retry attempts failed`);
  return null;
}
