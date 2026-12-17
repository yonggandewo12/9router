// Behavior-level coverage for the ChatGPT (SIWC) plan refresh contract:
//  - earliest_refresh_at parsing (epoch seconds / ms / numeric string / ISO)
//  - the "still valid, not yet refreshable" window is a no-op (no faked token,
//    no redundant lastRefreshAt / DB write)
//  - invalid_client / invalid_grant surface as unrecoverable errors
//  - a 5xx is transient (retryable), not a success
// open-sse patches globalThis.fetch, so the transport is stubbed at the global.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { refreshChatgptToken } from "../../open-sse/services/tokenRefresh/providers.js";
import {
  refreshProviderCredentials,
  mergeRefreshedCredentials,
  isUnrecoverableRefreshError,
} from "../../open-sse/services/oauthCredentialManager.js";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });

const baseCreds = (over = {}) => ({
  accessToken: "at-old",
  refreshToken: "rt-old",
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  providerSpecificData: { clientId: "oaiapp_test", scopes: ["chatgpt.tokens.use.direct"] },
  ...over,
});

let fetchMock;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("refreshChatgptToken — earliest_refresh_at gate", () => {
  it("returns a no-op (no token fields) when the token is valid but not yet refreshable", async () => {
    const creds = baseCreds({
      providerSpecificData: {
        clientId: "oaiapp_test",
        earliestRefreshAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    });
    const out = await refreshChatgptToken(creds, null);
    expect(out).toEqual({ noop: true });
    expect(out.accessToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("mergeRefreshedCredentials turns the no-op into an empty patch (no lastRefreshAt)", () => {
    const merged = mergeRefreshedCredentials("chatgpt", baseCreds(), { noop: true });
    expect(merged).toEqual({});
    expect(merged.lastRefreshAt).toBeUndefined();
    expect(merged.accessToken).toBeUndefined();
  });

  it("accepts epoch seconds for earliestRefreshAt", async () => {
    const futureSec = Math.floor((Date.now() + 3600_000) / 1000);
    const out = await refreshChatgptToken(
      baseCreds({ providerSpecificData: { clientId: "oaiapp_test", earliestRefreshAt: futureSec } }),
      null
    );
    expect(out).toEqual({ noop: true });
  });

  it("accepts epoch milliseconds for earliestRefreshAt (does not multiply by 1000)", async () => {
    const out = await refreshChatgptToken(
      baseCreds({ providerSpecificData: { clientId: "oaiapp_test", earliestRefreshAt: Date.now() + 3600_000 } }),
      null
    );
    expect(out).toEqual({ noop: true });
  });

  it("accepts a numeric string for earliestRefreshAt", async () => {
    const out = await refreshChatgptToken(
      baseCreds({ providerSpecificData: { clientId: "oaiapp_test", earliestRefreshAt: String(Math.floor((Date.now() + 3600_000) / 1000)) } }),
      null
    );
    expect(out).toEqual({ noop: true });
  });

  it("returns refresh_not_ready when expired but the issuer still forbids refreshing", async () => {
    const out = await refreshChatgptToken(
      baseCreds({
        expiresAt: new Date(Date.now() - 1000).toISOString(),
        providerSpecificData: { clientId: "oaiapp_test", earliestRefreshAt: new Date(Date.now() + 3600_000).toISOString() },
      }),
      null
    );
    expect(out).toMatchObject({ error: "temporary_refresh_error", code: "refresh_not_ready", status: 503 });
  });
});

describe("refreshChatgptToken — error classification", () => {
  it("invalid client id is unrecoverable without a network call", async () => {
    const out = await refreshChatgptToken(baseCreds({ providerSpecificData: { clientId: "not-issued" } }), null);
    expect(isUnrecoverableRefreshError(out)).toBe(true);
    expect(out.code).toBe("invalid_client");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("invalid_grant from the token endpoint is unrecoverable", async () => {
    fetchMock.mockResolvedValue(json({ error: "invalid_grant" }, 400));
    const out = await refreshChatgptToken(baseCreds({ expiresAt: new Date(Date.now() - 1000).toISOString() }), null);
    expect(isUnrecoverableRefreshError(out)).toBe(true);
    expect(out.code).toBe("invalid_grant");
  });

  it("a 503 is transient (retryable), not a success", async () => {
    fetchMock.mockResolvedValue(json({ error: "temporarily_unavailable" }, 503));
    const out = await refreshChatgptToken(baseCreds({ expiresAt: new Date(Date.now() - 1000).toISOString() }), null);
    expect(out).toMatchObject({ error: "temporary_refresh_error", status: 503 });
    expect(isUnrecoverableRefreshError(out)).toBe(false);
    expect(out.accessToken).toBeUndefined();
  });

  it("a successful refresh rotates tokens and stamps a fresh expiry", async () => {
    fetchMock.mockResolvedValue(json({ access_token: "at-new", refresh_token: "rt-new", expires_in: 3600, scope: "chatgpt.tokens.use.direct" }));
    const out = await refreshChatgptToken(baseCreds({ expiresAt: new Date(Date.now() - 1000).toISOString() }), null);
    expect(out.accessToken).toBe("at-new");
    expect(out.refreshToken).toBe("rt-new");
    expect(out.providerSpecificData.scopes).toEqual(["chatgpt.tokens.use.direct"]);
    expect(new Date(out.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });
});

describe("refreshProviderCredentials — ChatGPT error objects stay errors", () => {
  it("invalid_client propagates as an unrecoverable error object (truthy, but not a credential)", async () => {
    const out = await refreshProviderCredentials("chatgpt", baseCreds({ providerSpecificData: { clientId: "bad" } }), null);
    expect(isUnrecoverableRefreshError(out)).toBe(true);
    expect(out.accessToken).toBeUndefined();
  });

  it("the not-yet-refreshable window yields an empty patch, not a fake refreshed credential", async () => {
    const out = await refreshProviderCredentials(
      "chatgpt",
      baseCreds({ providerSpecificData: { clientId: "oaiapp_test", earliestRefreshAt: new Date(Date.now() + 3600_000).toISOString() } }),
      null
    );
    expect(out).toEqual({});
    expect(out.accessToken).toBeUndefined();
    expect(out.lastRefreshAt).toBeUndefined();
  });
});
