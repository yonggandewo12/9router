import { PROVIDERS, PROVIDER_OAUTH } from "../../config/providers.js";
import { OAUTH_ENDPOINTS, GITHUB_COPILOT, buildKimiHeaders } from "../../config/appConstants.js";
import { fetchTokenRefresh } from "./request.js";
import { dedupRefresh } from "./dedup.js";
import { buildExternalIdpRefreshParams } from "../../../src/lib/oauth/kiroExternalIdp.js";
import { buildKiroIdentityHeaders } from "../../shared/kiroIdentity.js";
import { AWS_REGION_PATTERN } from "../../config/awsConstants.js";

let _xaiServiceSingleton = null;
export async function refreshXaiToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("xai", refreshToken, async () => {
    try {
      if (!_xaiServiceSingleton) {
        const mod = await import("../../../src/lib/oauth/services/xai.js");
        _xaiServiceSingleton = new mod.XaiService();
      }
      const tokens = await _xaiServiceSingleton.refreshAccessToken(refreshToken, { proxyOptions });
      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        expiresIn: tokens.expires_in,
        idToken: tokens.id_token,
      };
    } catch (e) {
      log?.warn?.("TOKEN_REFRESH", `xai refresh failed: ${e?.message || e}`);
      const msg = String(e?.message || "");
      if (msg.includes("invalid_grant") || msg.includes("invalid_request")) {
        return { error: "invalid_grant" };
      }
      return null;
    }
  }, log, proxyOptions);
}

// Per-provider refresh variants for the generic path. Keys not listed fall back
// to the default form-encoded OAuth2 refresh with client_id + client_secret.
const REFRESH_PROFILES = {
  claude: {
    bodyFormat: "json",
    includeClientSecret: false,
    url: () => OAUTH_ENDPOINTS.anthropic.token,
    dedupKey: "claude",
  },
  iflow: {
    url: () => OAUTH_ENDPOINTS.iflow.token,
    dedupKey: "iflow",
    extraHeaders: (creds, cfg) => ({
      Authorization: `Basic ${btoa(`${cfg.clientId}:${cfg.clientSecret}`)}`,
    }),
  },
  github: {
    url: () => OAUTH_ENDPOINTS.github.token,
    dedupKey: "github",
    includeClientSecret: (cfg) => !!cfg?.clientSecret,
  },
  kimi: {
    dedupKey: "kimi",
    extraHeaders: (creds) => buildKimiHeaders(creds?.providerSpecificData?.deviceId),
  },
};

function resolveRefreshUrl(provider, config, profile) {
  if (profile?.url) {
    try { return profile.url(); } catch { /* fall through */ }
  }
  return config?.refreshUrl || PROVIDER_OAUTH[provider]?.tokenUrl || null;
}

function buildRefreshBody(profile, config, refreshToken) {
  const fmt = profile?.bodyFormat === "json" ? "json" : "form";
  const includeSecret = profile?.includeClientSecret === undefined
    ? true
    : typeof profile.includeClientSecret === "function"
      ? profile.includeClientSecret(config)
      : profile.includeClientSecret;
  const payload = {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.clientId,
  };
  if (includeSecret && config.clientSecret) payload.client_secret = config.clientSecret;
  if (fmt === "json") return { format: "json", body: JSON.stringify(payload) };
  return { format: "form", body: new URLSearchParams(payload) };
}

export async function refreshAccessToken(provider, refreshToken, credentials, log, proxyOptions = null) {
  const config = PROVIDERS[provider];
  const profile = REFRESH_PROFILES[provider] || {};
  const url = resolveRefreshUrl(provider, config, profile);

  if (!config || !url) {
    log?.warn?.("TOKEN_REFRESH", `No refresh URL configured for provider: ${provider}`);
    return null;
  }

  if (!refreshToken) {
    log?.warn?.("TOKEN_REFRESH", `No refresh token available for provider: ${provider}`);
    return null;
  }

  const dedupKey = profile.dedupKey || provider;

  return dedupRefresh(dedupKey, refreshToken, async () => {
  try {
    const { format: bodyFormat, body } = buildRefreshBody(profile, config, refreshToken);
    const headers = {
      "Content-Type": bodyFormat === "json" ? "application/json" : "application/x-www-form-urlencoded",
      Accept: "application/json",
      ...(profile.extraHeaders ? (profile.extraHeaders(credentials, config) || {}) : {}),
    };
    const response = await fetchTokenRefresh(url, { method: "POST", headers, body }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", `Failed to refresh token for ${provider}`, {
        status: response.status,
        error: errorText,
      });
      return null;
    }

    const tokens = await response.json();

    log?.info?.("TOKEN_REFRESH", `Successfully refreshed token for ${provider}`, {
      hasNewAccessToken: !!tokens.access_token,
      hasNewRefreshToken: !!tokens.refresh_token,
      expiresIn: tokens.expires_in,
    });

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || refreshToken,
      expiresIn: tokens.expires_in,
      ...(profile.parse ? (profile.parse(tokens) || {}) : {}),
    };
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", `Error refreshing token for ${provider}`, {
      error: error.message,
    });
    return null;
  }
  }, log, proxyOptions);
}

// CLIProxyAPI DeviceFlowClient.RefreshToken: form body (no client_secret) + X-Msh-* headers
// Delegate to refreshAccessToken("kimi", ...) — profile carries the X-Msh headers.
export async function refreshKimiToken(refreshToken, credentials, log, proxyOptions = null) {
  return refreshAccessToken("kimi", refreshToken, credentials, log, proxyOptions);
}

export async function refreshClineToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;

  return dedupRefresh("cline", refreshToken, async () => {
    try {
      const response = await fetchTokenRefresh(PROVIDERS.cline?.refreshUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          refreshToken,
          grantType: "refresh_token",
          clientType: "extension",
        }),
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Cline token", {
          status: response.status,
          error: errorText,
        });
        return null;
      }

      const body = await response.json();
      const tokens = body?.data || body;
      if (!tokens?.accessToken) return null;

      const expiresIn = tokens.expiresAt
        ? Math.max(1, Math.floor((new Date(tokens.expiresAt).getTime() - Date.now()) / 1000))
        : (tokens.expiresIn || tokens.expires_in || 3600);

      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || refreshToken,
        expiresIn,
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Error refreshing Cline token: ${error.message}`);
      return null;
    }
  }, log, proxyOptions);
}

// Claude OAuth: JSON body, client_id only. Delegate to refreshAccessToken("claude", ...).
export async function refreshClaudeOAuthToken(refreshToken, log, proxyOptions = null) {
  return refreshAccessToken("claude", refreshToken, {}, log, proxyOptions);
}

export async function refreshGoogleToken(refreshToken, clientId, clientSecret, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh(`google:${clientId}`, refreshToken, async () => {
  try {
    const response = await fetchTokenRefresh(OAUTH_ENDPOINTS.google.token, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh Google token", { status: response.status, error: errorText });
      return null;
    }

    const tokens = await response.json();
    log?.info?.("TOKEN_REFRESH", "Successfully refreshed Google token", { hasNewAccessToken: !!tokens.access_token, expiresIn: tokens.expires_in });
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || refreshToken, expiresIn: tokens.expires_in };
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", `Network error refreshing Google token: ${error.message}`);
    return null;
  }
  }, log, proxyOptions);
}

export function classifyOAuthRefreshError(errorText = "", status = 0) {
  let parsed = null;
  try {
    parsed = errorText ? JSON.parse(errorText) : null;
  } catch {
    parsed = null;
  }

  const code = parsed?.error?.code || parsed?.error || parsed?.error_code || "";
  const description = parsed?.error_description || parsed?.message || errorText || "";
  const combined = `${code} ${description}`.toLowerCase();
  const permanent = [
    "refresh_token_expired",
    "refresh_token_reused",
    "refresh_token_invalidated",
    "invalid_grant",
  ].some((marker) => combined.includes(marker));

  return { status, code, description, permanent };
}

export async function refreshCodexToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("codex", refreshToken, async () => {
    try {
      const response = await fetchTokenRefresh(OAUTH_ENDPOINTS.openai.token, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          client_id: PROVIDERS.codex.clientId,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        const failure = classifyOAuthRefreshError(errorText, response.status);
        if (failure.permanent) {
          log?.error?.("TOKEN_REFRESH", "Codex refresh token already used or invalid. Re-auth required.", {
            status: response.status,
            code: failure.code,
          });
          return { error: "unrecoverable_refresh_error", code: failure.code };
        }

        log?.error?.("TOKEN_REFRESH", "Failed to refresh Codex token", {
          status: response.status,
          error: errorText,
          code: failure.code,
          permanent: failure.permanent,
        });
        return null;
      }

      const tokens = await response.json();

      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Codex token", {
        hasNewAccessToken: !!tokens.access_token,
        hasNewRefreshToken: !!tokens.refresh_token,
        hasIdToken: !!tokens.id_token,
        expiresIn: tokens.expires_in,
      });

      return {
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token || refreshToken,
        idToken: tokens.id_token,
        expiresIn: tokens.expires_in,
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Network error refreshing Codex token: ${error.message}`);
      return null;
    }
  }, log, proxyOptions);
}

async function resolveKiroProfileArnPatch(providerSpecificData, accessToken, refreshedArn, proxyOptions = null) {
  if (providerSpecificData?.profileArn) return {};
  let profileArn = refreshedArn?.trim?.() || null;
  if (!profileArn) {
    // The OAuth helper uses bare fetch and would leak this bearer outside the
    // connection's egress policy. fetchTokenRefresh adds the same bounded
    // signal as the refresh POST and selects proxyAwareFetch when configured.
    const response = await fetchTokenRefresh("https://codewhisperer.us-east-1.amazonaws.com/ListAvailableProfiles", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        ...buildKiroIdentityHeaders({ accessToken }),
      },
      body: JSON.stringify({ maxResults: 10 }),
    }, proxyOptions);
    if (!response.ok) return {};
    const data = await response.json().catch(() => null);
    profileArn = data?.profiles?.find((profile) => profile?.arn?.trim?.())?.arn?.trim?.() || null;
  }
  return profileArn ? { providerSpecificData: { profileArn } } : {};
}

export async function refreshKiroToken(refreshToken, providerSpecificData, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("kiro", refreshToken, async () => {
  try {
  const authMethod = providerSpecificData?.authMethod;
  const clientId = providerSpecificData?.clientId;
  const clientSecret = providerSpecificData?.clientSecret;
  const region = providerSpecificData?.region;

  if (authMethod === "external_idp") {
    let refreshRequest;
    try {
      refreshRequest = buildExternalIdpRefreshParams(refreshToken, providerSpecificData);
    } catch (error) {
      log?.warn?.("TOKEN_REFRESH", `Invalid Kiro external_idp refresh config: ${error.message}`);
      return null;
    }

    const response = await fetchTokenRefresh(refreshRequest.tokenEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: refreshRequest.body,
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro external_idp token", {
        status: response.status,
        error: errorText,
      });
      return null;
    }

    const tokens = await response.json();

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro external_idp token", {
      hasNewAccessToken: !!tokens.access_token,
      hasNewRefreshToken: !!tokens.refresh_token,
      expiresIn: tokens.expires_in,
    });

    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || refreshToken,
      expiresIn: tokens.expires_in,
      providerSpecificData: refreshRequest.providerSpecificData,
    };
  }

  if (clientId && clientSecret) {
    const isIDC = authMethod === "idc";
    // This endpoint receives the client secret and the refresh token, and the region
    // comes from unschema'd providerSpecificData — so it is validated before it can
    // steer the host. A region carrying "/" or "#" would resolve oidc.<attacker> and
    // ship those credentials there (same class the oauth layer guards, GHSA-6mwv-4mrm-5p3m).
    const safeRegion = typeof region === "string" && AWS_REGION_PATTERN.test(region) ? region : "";
    const endpoint = isIDC && safeRegion
      ? `https://oidc.${safeRegion}.amazonaws.com/token`
      : "https://oidc.us-east-1.amazonaws.com/token";

    const response = await fetchTokenRefresh(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        clientId: clientId,
        clientSecret: clientSecret,
        refreshToken: refreshToken,
        grantType: "refresh_token",
      }),
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro AWS token", {
        status: response.status,
        error: errorText,
      });
      return null;
    }

    const tokens = await response.json();

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro AWS token", {
      hasNewAccessToken: !!tokens.accessToken,
      expiresIn: tokens.expiresIn,
    });

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || refreshToken,
      expiresIn: tokens.expiresIn,
      ...(await resolveKiroProfileArnPatch(providerSpecificData, tokens.accessToken, tokens.profileArn, proxyOptions)),
    };
  }

  const response = await fetchTokenRefresh(PROVIDERS.kiro.tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...buildKiroIdentityHeaders({ refreshToken }),
    },
    body: JSON.stringify({
      refreshToken: refreshToken,
    }),
  }, proxyOptions);

  if (!response.ok) {
    const errorText = await response.text();
    log?.error?.("TOKEN_REFRESH", "Failed to refresh Kiro social token", {
      status: response.status,
      error: errorText,
    });
    return null;
  }

  const tokens = await response.json();

  log?.info?.("TOKEN_REFRESH", "Successfully refreshed Kiro social token", {
    hasNewAccessToken: !!tokens.accessToken,
    expiresIn: tokens.expiresIn,
  });

  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken || refreshToken,
    expiresIn: tokens.expiresIn,
    ...(await resolveKiroProfileArnPatch(providerSpecificData, tokens.accessToken, tokens.profileArn, proxyOptions)),
  };
  } catch (error) {
    // Network and parse failures here used to reject out of the refresh lane and
    // take the whole request down; they are a failed refresh like any other.
    log?.error?.("TOKEN_REFRESH", `Error refreshing Kiro token: ${error?.message || error}`);
    return null;
  }
  }, log, proxyOptions);
}

// iFlow: Basic Auth + client_id+client_secret in body. Delegate to refreshAccessToken("iflow", ...).
export async function refreshIflowToken(refreshToken, log, proxyOptions = null) {
  return refreshAccessToken("iflow", refreshToken, {}, log, proxyOptions);
}

// GitHub: optional client_secret. Delegate to refreshAccessToken("github", ...).
export async function refreshGitHubToken(refreshToken, log, proxyOptions = null) {
  return refreshAccessToken("github", refreshToken, {}, log, proxyOptions);
}

export async function refreshCopilotToken(githubAccessToken, log, proxyOptions = null) {
  if (!githubAccessToken) return null;
  return dedupRefresh("copilot", githubAccessToken, async () => {
  try {
    const response = await fetchTokenRefresh(PROVIDER_OAUTH["github"]?.copilotTokenUrl, {
      headers: {
        "Authorization": `token ${githubAccessToken}`,
        "User-Agent": GITHUB_COPILOT.USER_AGENT,
        "Editor-Version": `vscode/${GITHUB_COPILOT.VSCODE_VERSION}`,
        "Editor-Plugin-Version": `copilot-chat/${GITHUB_COPILOT.COPILOT_CHAT_VERSION}`,
        "Accept": "application/json",
        "x-github-api-version": GITHUB_COPILOT.API_VERSION
      }
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh Copilot token", {
        status: response.status,
        error: errorText
      });
      return null;
    }

    const data = await response.json();

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed Copilot token", {
      hasToken: !!data.token,
      expiresAt: data.expires_at
    });

    return {
      token: data.token,
      expiresAt: data.expires_at
    };
  } catch (error) {
    log?.error?.("TOKEN_REFRESH", "Error refreshing Copilot token", {
      error: error.message
    });
    return null;
  }
  }, log, proxyOptions);
}

// CodeBuddy (Tencent) refresh — POST /v2/plugin/auth/token/refresh with the
// refresh token carried in the X-Refresh-Token header (not a form body),
// matching the official CodeBuddy CLI. Response: { code: 0, data: <token> }.
export async function refreshCodebuddyToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("codebuddy-cn", refreshToken, async () => {
    const oauth = PROVIDER_OAUTH["codebuddy-cn"] || {};
    const response = await fetchTokenRefresh(oauth.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": oauth.userAgent,
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": "copilot.tencent.com",
        "X-Refresh-Token": refreshToken,
        "X-Auth-Refresh-Source": "plugin",
        "X-Product": "SaaS",
      },
      body: "{}",
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh CodeBuddy token", {
        status: response.status,
        error: errorText,
      });
      // 401/403 rejects the refresh token itself (probed: a dead RT answers 401
      // code 12153). That is permanent — surface invalid_grant so the caller
      // prompts re-auth instead of burning three retries on a corpse.
      if (response.status === 401 || response.status === 403) return { error: "invalid_grant" };
      return null;
    }

    const data = await response.json();
    if (data.code !== 0 || !data.data?.accessToken) {
      log?.error?.("TOKEN_REFRESH", "CodeBuddy token refresh returned no token", {
        code: data.code,
        msg: data.msg,
      });
      return null;
    }

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed CodeBuddy token", {
      hasNewAccessToken: !!data.data.accessToken,
      hasNewRefreshToken: !!data.data.refreshToken,
      expiresIn: data.data.expiresIn,
    });

    return {
      accessToken: data.data.accessToken,
      refreshToken: data.data.refreshToken || refreshToken,
      expiresIn: data.data.expiresIn,
    };
  }, log, proxyOptions);
}

export async function refreshCodebuddyIntlToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("codebuddy-intl", refreshToken, async () => {
    const oauth = PROVIDER_OAUTH["codebuddy-intl"] || {};
    const response = await fetchTokenRefresh(oauth.refreshUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": oauth.userAgent,
        "X-Requested-With": "XMLHttpRequest",
        "X-Domain": "www.codebuddy.ai",
        "X-Refresh-Token": refreshToken,
        "X-Auth-Refresh-Source": "plugin",
        "X-Product": "SaaS",
      },
      body: "{}",
    }, proxyOptions);

    if (!response.ok) {
      const errorText = await response.text();
      log?.error?.("TOKEN_REFRESH", "Failed to refresh CodeBuddy intl token", {
        status: response.status,
        error: errorText,
      });
      // See refreshCodebuddyToken: 401/403 is a dead refresh token, not a blip.
      if (response.status === 401 || response.status === 403) return { error: "invalid_grant" };
      return null;
    }

    const data = await response.json();
    if (data.code !== 0 || !data.data?.accessToken) {
      log?.error?.("TOKEN_REFRESH", "CodeBuddy intl token refresh returned no token", {
        code: data.code,
        msg: data.msg,
      });
      return null;
    }

    log?.info?.("TOKEN_REFRESH", "Successfully refreshed CodeBuddy intl token", {
      hasNewAccessToken: !!data.data.accessToken,
      hasNewRefreshToken: !!data.data.refreshToken,
      expiresIn: data.data.expiresIn,
    });

    return {
      accessToken: data.data.accessToken,
      refreshToken: data.data.refreshToken || refreshToken,
      expiresIn: data.data.expiresIn,
    };
  }, log, proxyOptions);
}

// Trae refresh — POST ExchangeToken with JSON body {ClientID, RefreshToken, ClientSecret, UserID}.
// Consumer replies {Result:{AccessToken, RefreshToken, ExpiresAt}}, enterprise
// {Data:{Token, RefreshToken, TokenExpireAt}} with a millisecond timestamp.
export async function refreshTraeToken(refreshToken, credentials, log, providerId = "trae", proxyOptions = null) {
  if (!refreshToken) return null;
  const oauth = PROVIDER_OAUTH[providerId] || {};
  const url = oauth.exchangeTokenUrl || oauth.tokenUrl;
  if (!url) {
    log?.warn?.("TOKEN_REFRESH", "No Trae exchangeTokenUrl configured");
    return null;
  }

  return dedupRefresh(providerId, refreshToken, async () => {
    try {
      const response = await fetchTokenRefresh(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": "Trae/1.0.0 antigravity-cockpit-tools",
        },
        body: JSON.stringify({
          ClientID: oauth.clientId || "ono9krqynydwx5",
          RefreshToken: refreshToken,
          ClientSecret: oauth.clientSecret || "-",
          UserID: "",
        }),
      }, proxyOptions);

      if (!response.ok) {
        const errorText = await response.text();
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Trae token", {
          status: response.status,
          error: errorText,
        });
        return null;
      }

      const payload = await response.json();
      const result = payload?.Result || payload?.Data || payload?.result || payload;
      const accessToken = result?.AccessToken || result?.Token || result?.accessToken;
      if (!accessToken) {
        log?.error?.("TOKEN_REFRESH", "Trae refresh returned no AccessToken", { payload });
        return null;
      }

      const newRefresh = result?.RefreshToken || result?.refreshToken || refreshToken;
      const expiresAt = result?.ExpiresAt || result?.TokenExpireAt || result?.expiresAt;
      let expiresIn;
      if (typeof expiresAt === "number") {
        // Enterprise returns epoch-ms; consumer epoch-s.
        const epochSec = expiresAt > 1e12 ? Math.floor(expiresAt / 1000) : expiresAt;
        expiresIn = Math.max(1, epochSec - Math.floor(Date.now() / 1000));
      } else if (typeof expiresAt === "string") {
        const ms = new Date(expiresAt).getTime() - Date.now();
        expiresIn = ms > 0 ? Math.floor(ms / 1000) : undefined;
      }

      log?.info?.("TOKEN_REFRESH", "Successfully refreshed Trae token", {
        hasNewAccessToken: !!accessToken,
        hasNewRefreshToken: newRefresh !== refreshToken,
        expiresIn,
      });

      return {
        accessToken,
        refreshToken: newRefresh,
        expiresIn,
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Error refreshing Trae token: ${error.message}`);
      return null;
    }
  }, log, proxyOptions);
}

// Zed access_token is long-lived; auth flow returns no refresh_token.
// No refresh possible — re-login required when token expires/revoked.
// Mirrors cursor/kilocode null-refresh pattern.
export function refreshZedToken() {
  return null;
}

// Windsurf apiKey is the long-lived terminal credential (no OAuth2 refresh_token
// grant yields a fresh apiKey). Refresh handled out-of-band by the caller.
// TODO(firebase): if short-lived Firebase JWT credentials must be refreshed,
// re-run RegisterUser with the refreshed Firebase JWT (separate code path).
export async function refreshWindsurfToken(credentials, log) {
  log?.info?.(
    "TOKEN_REFRESH",
    "windsurf: apiKey is long-lived (no refresh_token flow) — skipping"
  );
  return null;
}

// ── MiniMax Code (mcode) ─────────────────────────────────────────────────────
// MiniMax refresh tokens are SINGLE-USE: sending the same one twice answers
// invalid_grant (HTTP 400) and signs the account out. Two paths reach refresh
// (background scheduler + executor's on-401 retry) and may hold different
// snapshots of one connection, so dedupRefresh keys on the spent token value —
// a token already sent resolves to the cached result instead of a second send.
// An invalid_grant is the ONLY answer that means the sign-in is gone; anything
// else (5xx, timeout) returns null and the current access token stays usable.
const MINIMAX_CODE_SITES = {
  "minimax-code": "https://account.minimax.cn/oauth2/token",
  "minimax-code-global": "https://account.minimax.io/oauth2/token",
};

export async function refreshMiniMaxCodeToken(provider, refreshToken, log, proxyOptions = null) {
  const tokenUrl = MINIMAX_CODE_SITES[provider];
  if (!tokenUrl || !refreshToken) return null;
  return dedupRefresh(provider, refreshToken, async () => {
    try {
      const response = await fetchTokenRefresh(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: "mcode-public",
          scope: "agent.default",
          audience: "agent-backend",
        }).toString(),
      }, proxyOptions);
      const data = await response.json().catch(() => null);
      if (!response.ok || (data && typeof data.error === "string" && data.error)) {
        const code = data?.error || `HTTP ${response.status}`;
        if (response.status === 400 && data?.error === "invalid_grant") {
          log?.warn?.("TOKEN_REFRESH", `MiniMax refresh token spent/rejected (${provider}) — sign-in gone`);
          return { error: "invalid_grant" };
        }
        log?.error?.("TOKEN_REFRESH", `MiniMax token refresh failed (${provider})`, { status: response.status, error: code });
        return null;
      }
      if (!data?.access_token) {
        log?.error?.("TOKEN_REFRESH", `MiniMax refresh returned no access_token (${provider})`);
        return null;
      }
      return {
        accessToken: data.access_token,
        // MiniMax rotates the refresh token on every refresh; keep the old one
        // only if the answer oddly omits it.
        refreshToken: data.refresh_token || refreshToken,
        expiresIn: data.expires_in,
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Error refreshing MiniMax token (${provider}): ${error.message}`);
      return null;
    }
  }, log, proxyOptions);
}

// OpenCode Console device grant — shared refresh for OpenCode Go and Zen.
// The console rotates both tokens; a rejected refresh means the sign-in is gone.
export async function refreshOpencodeToken(refreshToken, log, proxyOptions = null) {
  const tokenUrl = PROVIDER_OAUTH["opencode-go"]?.tokenUrl;
  if (!tokenUrl || !refreshToken) return null;
  return dedupRefresh("opencode-console", refreshToken, async () => {
    try {
      const response = await fetchTokenRefresh(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": PROVIDER_OAUTH["opencode-go"]?.userAgent || "opencode",
        },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: PROVIDER_OAUTH["opencode-go"]?.clientId,
        }),
      }, proxyOptions);
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.error) {
        if (response.status === 400 && data?.error === "invalid_grant") {
          log?.warn?.("TOKEN_REFRESH", "OpenCode Console refresh token rejected — sign-in gone");
          return { error: "invalid_grant" };
        }
        log?.error?.("TOKEN_REFRESH", "Failed to refresh OpenCode Console token", {
          status: response.status,
          error: data?.error || `HTTP ${response.status}`,
        });
        return null;
      }
      if (!data?.access_token) {
        log?.error?.("TOKEN_REFRESH", "OpenCode Console refresh returned no access_token");
        return null;
      }
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || refreshToken,
        expiresIn: data.expires_in,
        ...(data.org_id ? { providerSpecificData: { orgId: data.org_id } } : {}),
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Error refreshing OpenCode Console token: ${error.message}`);
      return null;
    }
  }, log);
}

// ── Nous Research Portal (hermes-cli) ────────────────────────────────────────
// Flow: refresh_token → new access_token → mint fresh agent_key.
export async function refreshNousToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("nous", refreshToken, async () => {
    try {
      const tokenResponse = await fetchTokenRefresh("https://portal.nousresearch.com/api/oauth/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "x-nous-refresh-token": refreshToken,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: "hermes-cli",
        }),
      }, proxyOptions);

      if (!tokenResponse.ok) {
        const error = await tokenResponse.text().catch(() => "");
        log?.error?.("TOKEN_REFRESH", "Failed to refresh Nous token", {
          status: tokenResponse.status,
          error,
        });
        return null;
      }

      const tokenData = await tokenResponse.json();
      if (!tokenData?.access_token) {
        log?.error?.("TOKEN_REFRESH", "Nous token refresh returned no access_token");
        return null;
      }

      let agentKey = null;
      let agentKeyId = null;
      let agentKeyExpiresAt = null;
      try {
        const agentKeyResponse = await fetchTokenRefresh("https://portal.nousresearch.com/api/oauth/agent-key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${tokenData.access_token}`,
          },
          body: JSON.stringify({
            min_ttl_seconds: 7200,
          }),
        }, proxyOptions);

        if (agentKeyResponse.ok) {
          const agentKeyData = await agentKeyResponse.json();
          agentKey = agentKeyData.api_key || null;
          agentKeyId = agentKeyData.key_id || null;
          agentKeyExpiresAt = agentKeyData.expires_at || null;
          log?.info?.("TOKEN_REFRESH", "Nous agent key minted successfully");
        } else {
          const error = await agentKeyResponse.text().catch(() => "");
          log?.warn?.("TOKEN_REFRESH", "Failed to mint Nous agent key, falling back to access_token", { error });
        }
      } catch (mintErr) {
        log?.warn?.("TOKEN_REFRESH", `Nous agent key mint error: ${mintErr?.message || mintErr}`);
      }

      return {
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || refreshToken,
        expiresIn: tokenData.expires_in,
        apiKey: agentKey || tokenData.access_token,
        agentKey,
        providerSpecificData: {
          ...(agentKeyId ? { agentKeyId } : {}),
          ...(agentKeyExpiresAt ? { agentKeyExpiresAt } : {}),
        },
      };
    } catch (error) {
      log?.error?.("TOKEN_REFRESH", `Error refreshing Nous token: ${error.message}`);
      return null;
    }
  }, log, proxyOptions);
}

/**
 * 商汤小浣熊 browser-login token refresh. The desktop client rotates the
 * session the same way: POST /refresh {refresh_token} → {data:{access_token,
 * refresh_token?}}. A 401 means the session itself is gone, so callers should
 * prompt a re-login instead of retrying.
 */
export async function refreshXiaohuanxiongToken(refreshToken, log, proxyOptions = null) {
  if (!refreshToken) return null;
  return dedupRefresh("xiaohuanxiong", refreshToken, async () => {
    const base = String(PROVIDERS?.xiaohuanxiong?.baseUrl || "");
    let origin = "";
    try { origin = new URL(base).origin; } catch { /* unset */ }
    if (!origin) return null;
    const response = await fetchTokenRefresh(`${origin}/api/web/auth/v1/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    }, proxyOptions);
    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      log?.error?.("TOKEN_REFRESH", "Failed to refresh Xiaohuanxiong token", {
        status: response.status,
        error: errorText.slice(0, 200),
      });
      if (response.status === 401 || response.status === 403) return { error: "invalid_grant" };
      return null;
    }
    const payload = await response.json().catch(() => null);
    const data = payload?.data || {};
    const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
    if (payload?.code !== 0 || !accessToken) {
      log?.error?.("TOKEN_REFRESH", "Xiaohuanxiong refresh returned no token", {
        code: payload?.code,
        message: payload?.message,
      });
      return null;
    }
    return {
      accessToken,
      refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : refreshToken,
    };
  }, log, proxyOptions);
}

// ChatGPT "Sign in with ChatGPT" (SIWC): refresh with the issued oaiapp_ client
// id and the API resource, never before the issuer's earliest_refresh_at.
const CHATGPT_UNRECOVERABLE_CODES = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
  "invalid_client",
]);

function chatgptEarliestRefreshMs(value) {
  // Accept epoch seconds, epoch milliseconds, numeric strings and ISO strings.
  // A bare number below 1e12 is seconds; at/above it is already milliseconds
  // (same convention as oauthCredentialManager.parseTimeMs). Multiplying a ms
  // value by 1000 pushed the gate ~50,000 years out and blocked every refresh.
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n < 1e12 ? n * 1000 : n;
    }
    return Date.parse(trimmed);
  }
  return 0;
}

export async function refreshChatgptToken(credentials, log, proxyOptions = null) {
  const clientId = credentials?.providerSpecificData?.clientId;
  if (typeof clientId !== "string" || !clientId.startsWith("oaiapp_") || !credentials?.refreshToken) {
    log?.warn?.("TOKEN_REFRESH", "ChatGPT refresh needs the issued client id; re-login required");
    return { error: "unrecoverable_refresh_error", code: "invalid_client" };
  }

  const earliestMs = chatgptEarliestRefreshMs(credentials.providerSpecificData?.earliestRefreshAt);
  const expiresMs = Date.parse(credentials.expiresAt || "");
  if (Number.isFinite(earliestMs) && earliestMs > Date.now()) {
    if (credentials.accessToken && expiresMs > Date.now()) {
      // Token is still valid and the issuer forbids refreshing yet. This is a
      // no-op, NOT a refresh: return no token fields so the caller neither
      // re-persists the unchanged credentials nor stamps a fake lastRefreshAt
      // (which would look refreshed on every request while expiresAt never moves).
      return { noop: true };
    }
    return { error: "temporary_refresh_error", code: "refresh_not_ready", status: 503 };
  }

  try {
    const { CHATGPT_RESOURCE, CHATGPT_TOKEN_URL } = await import("../../config/chatgpt.js");
    const response = await fetchTokenRefresh(CHATGPT_TOKEN_URL, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: credentials.refreshToken,
        resource: CHATGPT_RESOURCE,
      }),
    }, proxyOptions);
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      const code = typeof body?.error === "string" ? body.error : body?.error?.code;
      if (CHATGPT_UNRECOVERABLE_CODES.has(code)) return { error: "unrecoverable_refresh_error", code };
      return { error: "temporary_refresh_error", status: response.status };
    }

    const tokens = await response.json();
    if (!tokens?.access_token || !tokens?.expires_in) return null;
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || credentials.refreshToken,
      expiresIn: tokens.expires_in,
      expiresAt: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
      ...(tokens.id_token ? { idToken: tokens.id_token } : {}),
      providerSpecificData: {
        ...credentials.providerSpecificData,
        earliestRefreshAt: tokens.earliest_refresh_at ?? null,
        ...(tokens.scope !== undefined
          ? { scopes: String(tokens.scope).split(/\s+/).filter(Boolean) }
          : {}),
      },
    };
  } catch (error) {
    log?.warn?.("TOKEN_REFRESH", `ChatGPT refresh failed: ${error?.message || error}`);
    return null;
  }
}

