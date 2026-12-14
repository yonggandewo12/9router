import { createHash } from "node:crypto";
import { AI_PROVIDERS } from "@/shared/constants/providers";

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

// Connection rows also carry routing health and model-lock metadata in their
// JSON column. Keep the fields the dashboard consumes, but never spread the
// stored row into an API response: that column also contains credentials.
const SAFE_CONNECTION_FIELDS = new Set([
  "id", "provider", "authType", "name", "email", "displayName",
  "priority", "globalPriority", "isActive", "defaultModel",
  "testStatus", "lastTested", "lastError", "lastErrorAt", "lastErrorType", "errorCode",
  "expiresAt", "expiresIn", "lastUsedAt", "consecutiveUseCount",
  "rateLimitedUntil", "backoffLevel", "tokenType", "scope",
  "createdAt", "updatedAt",
]);

// Non-secret provider configuration needed to render/edit connections and
// resolve their models. Credentials (cookies, tokens, secrets, storage state)
// are deliberately absent, including AWS secretAccessKey/sessionToken.
const SAFE_PROVIDER_DATA_FIELDS = new Set([
  "baseUrl", "azureEndpoint", "deployment", "apiVersion", "accountId",
  "region", "projectId", "location", "resourceUrl", "proxyPoolId",
  "connectionProxyEnabled", "connectionProxyUrl", "connectionNoProxy",
  "connectionProxyPoolId", "strictProxy", "vercelRelayUrl",
  // tlsCa itself is summarized below (tlsCaSummary) instead of shipping the PEM.
  "tlsInsecure",
  "githubLogin", "githubName", "githubEmail", "githubUserId",
  "username", "firstName", "lastName", "authMethod", "authKind",
  "profileArn", "profile", "accessKeyId", "organization",
  "nodeName", "prefix", "customModels", "enabledModels",
  "chatgptAccountId", "chatgptPlanType", "jwtExp", "workspaceId",
  "uid", "mimoUserId", "mimoCUserId", "userId", "systemId",
  "machineId", "deviceId", "orgId", "principalId", "email",
  "source", "mcodeDataDir", "apiType", "ghostMode", "kiroToolCallRepair",
  "opendesignWorkspaceId", "refreshTokenExpiresAt", "copilotTokenExpiresAt",
  "lastRefreshAt",
]);

const REDACTED = "[REDACTED]";

/**
 * A per-node CA is up to 32KB of PEM, and every connection under that node carries
 * a copy — /api/providers would ship megabytes on a dashboard that only needs to
 * know whether an endpoint has a private trust anchor. Emit a summary instead; the
 * editor reads the PEM from /api/provider-nodes, which is one row per node.
 */
function summarizeTlsCa(pem) {
  const text = String(pem || "");
  if (!text.trim()) return null;
  const certs = (text.match(/-----BEGIN [A-Z0-9 ]*CERTIFICATE-----/g) || []).length;
  const bytes = Buffer.byteLength(text, "utf8");
  let fingerprint = "";
  try {
    fingerprint = createHash("sha256").update(text).digest("hex").slice(0, 12);
  } catch {
    fingerprint = "";
  }
  return { certs: certs || 1, bytes, fingerprint: fingerprint ? `sha256:${fingerprint}` : "" };
}
const SENSITIVE_QUERY_KEY = /(api[_-]?key|access[_-]?key|token|secret|password|passwd|credential|authorization|signature|sig|session|^auth$|^key$)/i;

// URL-ish fields ride the response back to the dashboard; a pasted proxy URL can
// carry credentials in userinfo or query form, so strip both.
function sanitizeUrlString(value) {
  try {
    const parsed = new URL(value);
    let changed = false;
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      changed = true;
    }
    for (const key of [...parsed.searchParams.keys()]) {
      if (!SENSITIVE_QUERY_KEY.test(key)) continue;
      parsed.searchParams.set(key, REDACTED);
      changed = true;
    }
    return changed ? parsed.toString() : value;
  } catch {
    return value;
  }
}

export function isSensitiveField(name) {
  const normalized = String(name).toLowerCase().replace(/[^a-z0-9]/g, "");
  // Expiry timestamps and endpoint URLs describe credentials but are not the
  // credential themselves; keep them usable by the UI.
  if (/(expires|expiry|endpoint)/.test(normalized)) return false;
  if (normalized === "token" || normalized === "jwt" || normalized === "key" || normalized === "auth" || normalized === "xauthkey") return true;
  return /(apikey|accesstoken|refreshtoken|idtoken|authtoken|sessiontoken|secret|password|passwd|credential|cookie|authorization|privatekey|clientsecret|securitytoken|jwttoken|copilottoken|mimopasstoken|opendesigncontrolkey|storagestate)/.test(normalized);
}

function redactSensitiveFields(value, key = "") {
  if (Array.isArray(value)) return value.map((entry) => redactSensitiveFields(entry, key));
  if (!value || typeof value !== "object") {
    if (isSensitiveField(key)) return REDACTED;
    return typeof value === "string" && /(url|endpoint)$/i.test(key)
      ? sanitizeUrlString(value)
      : value;
  }
  return Object.fromEntries(Object.entries(value).map(([nestedKey, entry]) => [
    nestedKey,
    isSensitiveField(nestedKey) ? REDACTED : redactSensitiveFields(entry, nestedKey),
  ]));
}

export function sanitizeProviderDataField(key, value) {
  return redactSensitiveFields(value, key);
}

export function toProviderConnectionResponse(connection) {
  const safe = {};
  for (const [field, value] of Object.entries(connection || {})) {
    if (SAFE_CONNECTION_FIELDS.has(field) || field.startsWith("modelLock_")) {
      safe[field] = redactSensitiveFields(value);
    }
  }

  if (connection?.providerSpecificData && typeof connection.providerSpecificData === "object") {
    const providerSpecificData = {};
    for (const [field, value] of Object.entries(connection.providerSpecificData)) {
      if (!SAFE_PROVIDER_DATA_FIELDS.has(field)) continue;
      if (field === "tlsCa") continue;
      providerSpecificData[field] = sanitizeProviderDataField(field, value);
    }
    const tlsCaSummary = summarizeTlsCa(connection.providerSpecificData.tlsCa);
    if (tlsCaSummary) providerSpecificData.tlsCaSummary = tlsCaSummary;
    safe.providerSpecificData = providerSpecificData;
  }

  return safe;
}
