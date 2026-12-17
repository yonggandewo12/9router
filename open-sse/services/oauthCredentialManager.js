import { AsyncLocalStorage } from "node:async_hooks";
import {
  getRefreshLeadMs,
  isUnrecoverableRefreshError,
  refreshTokenByProvider,
} from "./tokenRefresh.js";
import { PROVIDER_OAUTH } from "../providers/index.js";

// Re-export so callers that already depend on this module can classify refresh
// errors without a second import from tokenRefresh.js.
export { isUnrecoverableRefreshError } from "./tokenRefresh.js";

// Single source: codex.oauth.maxRefreshAgeMs (8 days) — proactive refresh window
export const CODEX_MAX_REFRESH_AGE_MS = PROVIDER_OAUTH["codex"]?.maxRefreshAgeMs;

const refreshLocks = new Map();

// Locks held by the current async chain. A provider's refreshCredentials() may
// itself take the same lock (codearts, deveco); without this the inner call would
// be handed the outer promise it is supposed to resolve and deadlock the refresh.
const heldLocks = new AsyncLocalStorage();

function parseTimeMs(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    return value < 1e12 ? value * 1000 : value;
  }

  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function toExpiresAt(expiresIn, nowMs = Date.now()) {
  if (!expiresIn) return null;
  return new Date(nowMs + expiresIn * 1000).toISOString();
}

export function getCredentialExpiryMs(credentials) {
  return parseTimeMs(credentials?.expiresAt ?? credentials?.tokenExpiresAt);
}

export function getCredentialLastRefreshMs(credentials) {
  return parseTimeMs(
    credentials?.lastRefreshAt ??
    credentials?.lastRefresh ??
    credentials?.providerSpecificData?.lastRefreshAt
  );
}

export function isCodexRefreshStale(credentials, nowMs = Date.now(), maxAgeMs = CODEX_MAX_REFRESH_AGE_MS) {
  const lastRefreshMs = getCredentialLastRefreshMs(credentials);
  return !lastRefreshMs || nowMs - lastRefreshMs >= maxAgeMs;
}

export function shouldRefreshCredentials(provider, credentials, nowMs = Date.now()) {
  if (!credentials) return false;

  const expiresAtMs = getCredentialExpiryMs(credentials);
  if (expiresAtMs !== null && expiresAtMs - nowMs < getRefreshLeadMs(provider)) {
    return true;
  }

  // Proactive stale refresh for providers declaring oauth.maxRefreshAgeMs (e.g. codex)
  const maxAgeMs = PROVIDER_OAUTH[provider]?.maxRefreshAgeMs;
  if (maxAgeMs && credentials.refreshToken && isCodexRefreshStale(credentials, nowMs, maxAgeMs)) {
    return true;
  }

  return false;
}

export function mergeProviderSpecificData(existing, next) {
  if (!next || typeof next !== "object") return existing;
  return {
    ...(existing || {}),
    ...next,
  };
}

export function mergeRefreshedCredentials(provider, currentCredentials, refreshedCredentials, nowMs = Date.now()) {
  if (!refreshedCredentials) return null;
  if (isUnrecoverableRefreshError(refreshedCredentials)) return refreshedCredentials;
  // "Still valid, not yet refreshable" (e.g. ChatGPT before earliest_refresh_at):
  // an explicit no-op. Return an empty patch so callers neither re-persist the
  // unchanged credentials nor stamp a fake lastRefreshAt.
  if (refreshedCredentials.noop) return {};

  const next = {};
  const nowIso = new Date(nowMs).toISOString();

  if (refreshedCredentials.accessToken) next.accessToken = refreshedCredentials.accessToken;
  if (refreshedCredentials.apiKey) next.apiKey = refreshedCredentials.apiKey;
  if (refreshedCredentials.token) next.token = refreshedCredentials.token;

  const refreshToken = refreshedCredentials.refreshToken ?? currentCredentials?.refreshToken;
  if (refreshToken) next.refreshToken = refreshToken;

  const idToken = refreshedCredentials.idToken ?? currentCredentials?.idToken;
  if (idToken) next.idToken = idToken;

  if (refreshedCredentials.expiresIn) {
    next.expiresIn = refreshedCredentials.expiresIn;
    next.expiresAt = toExpiresAt(refreshedCredentials.expiresIn, nowMs);
  } else if (refreshedCredentials.expiresAt) {
    next.expiresAt = refreshedCredentials.expiresAt;
  } else if (next.accessToken) {
    // A fresh access token with no expiry hint: the old expiresAt describes the
    // previous token and is usually already past. Inheriting it would make
    // shouldRefreshCredentials fire on every request forever (a refresh storm).
    // Clear it and let the reactive 401 path handle the real expiry.
    next.expiresAt = null;
    next.expiresIn = null;
  }

  if (refreshedCredentials.projectId) next.projectId = refreshedCredentials.projectId;

  if (refreshedCredentials.providerSpecificData) {
    next.providerSpecificData = mergeProviderSpecificData(
      currentCredentials?.providerSpecificData,
      refreshedCredentials.providerSpecificData
    );
  }

  if (refreshedCredentials.copilotToken) next.copilotToken = refreshedCredentials.copilotToken;
  if (refreshedCredentials.copilotTokenExpiresAt) {
    next.copilotTokenExpiresAt = refreshedCredentials.copilotTokenExpiresAt;
  }

  // trackRefreshAt providers (e.g. codex) always stamp lastRefreshAt for staleness tracking
  if (
    PROVIDER_OAUTH[provider]?.trackRefreshAt ||
    next.accessToken ||
    next.apiKey ||
    next.token ||
    next.refreshToken ||
    next.copilotToken
  ) {
    // A "still valid, not yet refreshable" result can echo the SAME access token
    // (ChatGPT before earliest_refresh_at). That is a no-op, not a refresh: stamping
    // lastRefreshAt would make every request look refreshed and trigger a redundant
    // DB write while expiresAt never moves. Only stamp when something actually changed.
    const accessTokenUnchanged =
      next.accessToken && next.accessToken === currentCredentials?.accessToken;
    const refreshTokenUnchanged =
      !refreshedCredentials.refreshToken ||
      next.refreshToken === currentCredentials?.refreshToken;
    const nothingRotated =
      accessTokenUnchanged &&
      refreshTokenUnchanged &&
      !next.apiKey &&
      !next.token &&
      !next.copilotToken;
    if (!nothingRotated || PROVIDER_OAUTH[provider]?.trackRefreshAt) {
      next.lastRefreshAt = refreshedCredentials.lastRefreshAt || nowIso;
    }
  }

  return next;
}

function getRefreshLockKey(provider, credentials) {
  const stableId =
    credentials?.connectionId ||
    credentials?.id ||
    credentials?.email ||
    credentials?.name ||
    credentials?.refreshToken?.slice?.(-16) ||
    "default";
  return `${provider}:${stableId}`;
}

export async function withCredentialRefreshLock(provider, credentials, refreshFn) {
  const key = getRefreshLockKey(provider, credentials);
  const held = heldLocks.getStore();
  // Re-entrant: this chain already owns the lock for this account, so run the
  // refresh directly instead of waiting on the promise we are resolving.
  if (held?.has(key)) return refreshFn();

  const existing = refreshLocks.get(key);
  if (existing) return existing;

  const pending = Promise.resolve()
    .then(() => heldLocks.run(new Set([...(held || []), key]), refreshFn))
    .finally(() => {
      refreshLocks.delete(key);
    });

  refreshLocks.set(key, pending);
  return pending;
}

export async function refreshProviderCredentials(provider, credentials, log, proxyOptions = null) {
  if (!credentials) return null;

  return withCredentialRefreshLock(provider, credentials, async () => {
    const refreshed = await refreshTokenByProvider(provider, credentials, log, proxyOptions);
    return mergeRefreshedCredentials(provider, credentials, refreshed);
  });
}
