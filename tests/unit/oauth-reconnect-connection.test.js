/**
 * Reconnect from the Edit Connection modal: a fresh OAuth login posted with
 * reconnectConnectionId must refresh the tokens of THAT connection — same id,
 * name, priority, isActive and settings — instead of adding a new account.
 * Runs the real /exchange and /poll routes against a real SQLite DB; only the
 * upstream token exchange is mocked.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";

const oauthTestState = vi.hoisted(() => ({ xiaomiSession: null }));

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init) => ({ status: init?.status || 200, body, json: async () => body }),
  },
}));

vi.mock("@/lib/oauth/providers", () => ({
  getProvider: vi.fn(),
  generateAuthData: vi.fn(),
  exchangeTokens: vi.fn(async () => ({
    accessToken: "new-access",
    refreshToken: "new-refresh",
    expiresIn: 3600,
    scope: "user:inference",
  })),
  requestDeviceCode: vi.fn(),
  pollForToken: vi.fn(async () => ({
    success: true,
    // github mapTokens returns its own name; reconnect must not rename the connection
    tokens: { accessToken: "gh-new-access", refreshToken: "gh-new-refresh", expiresIn: 3600, name: "octocat" },
  })),
}));

vi.mock("@/lib/oauth/utils/server", async (importOriginal) => ({
  ...await importOriginal(),
  getXiaomiMimoSessionStatus: vi.fn(() => oauthTestState.xiaomiSession),
  clearXiaomiMimoSession: vi.fn(),
  stopXiaomiMimoProxy: vi.fn(),
}));

vi.mock("@/models", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createProviderConnection: vi.fn(actual.createProviderConnection) };
});

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let models;
let providers;
let lease;
let GET;
let POST;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-reconnect-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  models = await import("@/models");
  providers = await import("@/lib/oauth/providers");
  lease = await import("open-sse/services/minimaxCodeLease.js");
  await db.initDb();
  ({ GET, POST } = await import("../../src/app/api/oauth/[provider]/[action]/route.js"));
});

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  oauthTestState.xiaomiSession = null;
});

afterAll(async () => {
  if (db) {
    const { getAdapter } = await import("@/lib/db/driver.js");
    (await getAdapter()).close();
  }
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const get = (provider, action) =>
  GET(
    new Request(`http://localhost/api/oauth/${provider}/${action}`),
    { params: Promise.resolve({ provider, action }) },
  );

const post = (provider, action, body) =>
  POST(
    new Request(`http://localhost/api/oauth/${provider}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider, action }) },
  );

const exchangeBody = { code: "c", redirectUri: "http://localhost/callback", codeVerifier: "v", state: "s" };

async function seedExpired(provider, name, priority) {
  const conn = await db.createProviderConnection({
    provider,
    authType: "oauth",
    name,
    priority,
    accessToken: "old-access",
    refreshToken: "old-refresh",
    expiresAt: "2026-11-30T00:00:00.000Z",
    testStatus: "unavailable",
    lastError: "OAuth access token has expired",
    providerSpecificData: { proxyPoolId: "pool-1" },
  });
  await db.updateProviderConnection(conn.id, { isActive: false });
  return conn;
}

describe("OAuth reconnect keeps the existing connection", () => {
  it("/exchange with reconnectConnectionId refreshes tokens in place", async () => {
    const old = await seedExpired("claude", "QUI21 - work", 3);
    const before = (await db.getProviderConnections({ provider: "claude" })).length;

    const res = await post("claude", "exchange", { ...exchangeBody, reconnectConnectionId: old.id });
    expect(res.status).toBe(200);
    expect(res.body.connection.id).toBe(old.id);

    const list = await db.getProviderConnections({ provider: "claude" });
    expect(list).toHaveLength(before);
    const after = await db.getProviderConnectionById(old.id);
    expect(after).toMatchObject({
      name: "QUI21 - work",
      priority: 3,
      isActive: false,
      accessToken: "new-access",
      refreshToken: "new-refresh",
      testStatus: "active",
      lastError: null,
      providerSpecificData: { proxyPoolId: "pool-1" },
    });
    expect(new Date(after.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("/poll (device code) with reconnectConnectionId refreshes tokens in place", async () => {
    const old = await seedExpired("github", "my-copilot", 2);

    const res = await post("github", "poll", { deviceCode: "d", reconnectConnectionId: old.id });
    expect(res.status).toBe(200);
    expect(res.body.connection.id).toBe(old.id);

    const after = await db.getProviderConnectionById(old.id);
    expect(after).toMatchObject({ name: "my-copilot", priority: 2, accessToken: "gh-new-access" });
    expect(await db.getProviderConnections({ provider: "github" })).toHaveLength(1);
  });

  it("rejects a reconnect id that belongs to another provider", async () => {
    const other = await seedExpired("gemini-cli", "g", 1);
    const res = await post("claude", "exchange", { ...exchangeBody, reconnectConnectionId: other.id });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: "Connection to reconnect not found for this provider",
      code: "RECONNECT_NOT_FOUND",
    });
    expect((await db.getProviderConnectionById(other.id)).accessToken).toBe("old-access");
  });

  it("without reconnectConnectionId still adds a new connection", async () => {
    const before = (await db.getProviderConnections({ provider: "claude" })).length;
    const res = await post("claude", "exchange", exchangeBody);
    expect(res.status).toBe(200);
    expect(await db.getProviderConnections({ provider: "claude" })).toHaveLength(before + 1);
  });

  it("rejects a Google AI Ultra code without a registered attempt", async () => {
    const res = await post("google-ai-plan", "exchange", exchangeBody);
    expect(res.status).toBe(400);
  });

  it("shares the Google AI Ultra exchange between manual and loopback callbacks", async () => {
    const { startGoogleAiPlanProxy, registerGoogleAiPlanSession, clearGoogleAiPlanSession, stopGoogleAiPlanProxy } =
      await import("@/lib/oauth/utils/server");
    const { exchangeTokens } = await import("@/lib/oauth/providers");
    const old = await seedExpired("google-ai-plan", "Ultra", 3);
    const state = "google-ai-plan-test-state";
    const proxy = await startGoogleAiPlanProxy();
    try {
      expect(proxy.success).toBe(true);
      expect(registerGoogleAiPlanSession({
        state, codeVerifier: "registered-verifier", redirectUri: proxy.callbackUrl, reconnectConnectionId: old.id,
      })).toBe(true);
      exchangeTokens.mockClear();
      let releaseExchange;
      const exchangeGate = new Promise((resolve) => { releaseExchange = resolve; });
      exchangeTokens.mockImplementationOnce(async () => {
        await exchangeGate;
        return { accessToken: "new-access", refreshToken: "new-refresh", expiresIn: 3600 };
      });
      const loopbackRequest = fetch(`${proxy.callbackUrl}?code=c&state=${state}`);
      await vi.waitFor(() => expect(exchangeTokens).toHaveBeenCalledTimes(1));
      const manualRequest = post("google-ai-plan", "exchange", { code: "c", state, redirectUri: "untrusted", codeVerifier: "untrusted" });
      releaseExchange();
      const [manual, loopback] = await Promise.all([manualRequest, loopbackRequest]);
      expect(manual.status).toBe(200);
      expect(manual.body.connection.id).toBe(old.id);
      expect(await loopback.text()).toContain("You can close this window");
      expect(exchangeTokens).toHaveBeenCalledTimes(1);
      expect(exchangeTokens).toHaveBeenCalledWith("google-ai-plan", "c", proxy.callbackUrl, "registered-verifier", state);
      expect(await db.getProviderConnectionById(old.id)).toMatchObject({ accessToken: "new-access", name: "Ultra", priority: 3 });
      expect(await db.getProviderConnections({ provider: "google-ai-plan" })).toHaveLength(1);
    } finally {
      clearGoogleAiPlanSession(state);
      stopGoogleAiPlanProxy();
    }
  });

  it("completes a Google AI Ultra attempt from a pasted code with no loopback request", async () => {
    const { startGoogleAiPlanProxy, registerGoogleAiPlanSession, clearGoogleAiPlanSession, stopGoogleAiPlanProxy } =
      await import("@/lib/oauth/utils/server");
    const { exchangeTokens } = await import("@/lib/oauth/providers");
    const state = "remote-google-ai-plan-test";
    const proxy = await startGoogleAiPlanProxy();
    try {
      expect(registerGoogleAiPlanSession({ state, codeVerifier: "remote-verifier", redirectUri: proxy.callbackUrl })).toBe(true);
      exchangeTokens.mockClear();
      const manual = await post("google-ai-plan", "exchange", { code: "remote-code", state });
      expect(manual.status).toBe(200);
      expect(exchangeTokens).toHaveBeenCalledExactlyOnceWith("google-ai-plan", "remote-code", proxy.callbackUrl, "remote-verifier", state);
      expect(await db.getProviderConnectionById(manual.body.connection.id)).toMatchObject({ provider: "google-ai-plan", accessToken: "new-access" });
    } finally {
      clearGoogleAiPlanSession(state);
      stopGoogleAiPlanProxy();
    }
  });
});

function sensitiveError() {
  return new Error("upstream failed token=FAKE_TOKEN path=/Users/private/secret");
}

async function expectSafeInternalError(res, error) {
  expect(res.status).toBe(500);
  expect(res.body).toEqual({ error: "OAuth request failed", code: "INTERNAL_ERROR" });
  const serialized = JSON.stringify(res.body);
  expect(serialized).not.toContain("FAKE_TOKEN");
  expect(serialized).not.toContain("/Users/private/secret");
  expect(console.error).toHaveBeenCalledWith("OAuth request error:", "Error", "INTERNAL_ERROR");
}

describe("OAuth error responses do not expose internal exceptions", () => {
  it("sanitizes GET outer-catch errors", async () => {
    const error = sensitiveError();
    vi.mocked(providers.generateAuthData).mockRejectedValueOnce(error);

    await expectSafeInternalError(await get("claude", "authorize"), error);
  });

  it("sanitizes POST outer-catch errors", async () => {
    const error = sensitiveError();
    vi.mocked(providers.exchangeTokens).mockRejectedValueOnce(error);

    await expectSafeInternalError(
      await post("claude", "exchange", exchangeBody),
      error,
    );
  });

  it.each(["trae", "windsurf"])("sanitizes the %s inner exchange catch", async (provider) => {
    const error = sensitiveError();
    vi.mocked(providers.exchangeTokens).mockRejectedValueOnce(error);

    await expectSafeInternalError(
      await post(provider, "exchange", { code: "FAKE_TOKEN", state: "s" }),
      error,
    );
  });

  it("sanitizes the Xiaomi inner exchange catch", async () => {
    const error = sensitiveError();
    oauthTestState.xiaomiSession = {
      status: "done",
      result: { uid: "user", accessToken: "FAKE_TOKEN", baseUrl: "https://api.xiaomimimo.com/v1" },
    };
    vi.mocked(models.createProviderConnection).mockRejectedValueOnce(error);

    await expectSafeInternalError(
      await post("xiaomi-mimo", "exchange", { state: "xiaomi-state" }),
      error,
    );
  });

  it("preserves the safe AuthLeaseError message and code", async () => {
    const error = new lease.AuthLeaseError("AUTH_REQUIRED");
    vi.mocked(providers.exchangeTokens).mockRejectedValueOnce(error);

    const res = await post("claude", "exchange", exchangeBody);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "Desktop authentication is required.",
      code: "AUTH_REQUIRED",
    });
    expect(console.error).toHaveBeenCalledWith("OAuth request error:", "AuthLeaseError", "AUTH_REQUIRED");
  });

  it("sanitizes dynamic AuthLeaseError messages", async () => {
    const error = new lease.AuthLeaseError(
      "BROKER_UNAVAILABLE",
      "Cannot read capability file /Users/private/secret (ENOENT)",
    );
    vi.mocked(providers.exchangeTokens).mockRejectedValueOnce(error);

    const res = await post("claude", "exchange", exchangeBody);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "Desktop authentication integration is unavailable.",
      code: "BROKER_UNAVAILABLE",
    });
    expect(JSON.stringify(res.body)).not.toContain("/Users/private/secret");
  });
});
