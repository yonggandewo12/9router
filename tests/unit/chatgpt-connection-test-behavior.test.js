// Behavior-level coverage for the ChatGPT plan connection test (Issue: a refresh
// error object / bare { refreshToken } was truthy and marked dead connections
// "active"). Exercises the real testSingleConnection with mocked DB + refresh.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getById,
  updateProviderConnection: mocks.update,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({}),
}));
vi.mock("@/lib/network/tlsConfig", () => ({
  tlsPolicyForProvider: () => ({ tlsCa: "", tlsInsecure: false }),
}));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: vi.fn(async () => ({ ok: true })) }));
vi.mock("open-sse/services/oauthCredentialManager.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // Force the "expired → refresh" branch so the refresh result is what decides validity.
    shouldRefreshCredentials: () => true,
    refreshProviderCredentials: mocks.refresh,
  };
});

const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");

const PLAN_SCOPES = ["chatgpt.tokens.use.direct"];
const connection = (over = {}) => ({
  id: "conn-1",
  provider: "chatgpt",
  authType: "oauth",
  accessToken: "at-old",
  refreshToken: "rt-old",
  expiresAt: new Date(Date.now() - 1000).toISOString(),
  providerSpecificData: { clientId: "oaiapp_test", scopes: PLAN_SCOPES },
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.update.mockResolvedValue({ id: "conn-1" });
});

describe("testSingleConnection — ChatGPT plan refresh outcomes", () => {
  it("marks invalid when refresh returns an unrecoverable error object", async () => {
    mocks.getById.mockResolvedValue(connection());
    mocks.refresh.mockResolvedValue({ error: "unrecoverable_refresh_error", code: "invalid_client" });
    const res = await testSingleConnection("conn-1");
    expect(res.valid).toBe(false);
    expect(res.refreshed).toBe(false);
    expect(mocks.update).toHaveBeenCalledWith("conn-1", expect.objectContaining({ testStatus: "error" }));
  });

  it("marks invalid when refresh returns a bare { refreshToken } (transient failure)", async () => {
    mocks.getById.mockResolvedValue(connection());
    mocks.refresh.mockResolvedValue({ refreshToken: "rt-old", lastRefreshAt: new Date().toISOString() });
    const res = await testSingleConnection("conn-1");
    expect(res.valid).toBe(false);
    expect(res.refreshed).toBe(false);
  });

  it("marks invalid when refresh returns a temporary_refresh_error object", async () => {
    mocks.getById.mockResolvedValue(connection());
    mocks.refresh.mockResolvedValue({ error: "temporary_refresh_error", status: 503 });
    const res = await testSingleConnection("conn-1");
    expect(res.valid).toBe(false);
  });

  it("keeps a valid token valid when refresh is temporarily gated", async () => {
    mocks.getById.mockResolvedValue(connection({ expiresAt: new Date(Date.now() + 120_000).toISOString() }));
    mocks.refresh.mockResolvedValue({ error: "temporary_refresh_error", code: "refresh_not_ready", status: 503 });
    const res = await testSingleConnection("conn-1");
    expect(res.valid).toBe(true);
    expect(res.refreshed).toBe(false);
  });

  it("accepts the issuer no-op while the existing access token remains valid", async () => {
    mocks.getById.mockResolvedValue(connection({ expiresAt: new Date(Date.now() + 120_000).toISOString() }));
    mocks.refresh.mockResolvedValue({ noop: true });
    const res = await testSingleConnection("conn-1");
    expect(res.valid).toBe(true);
    expect(res.refreshed).toBe(false);
  });

  it("marks the test invalid when refresh removes the plan scope", async () => {
    mocks.getById.mockResolvedValue(connection());
    mocks.refresh.mockResolvedValue({
      accessToken: "at-new",
      refreshToken: "rt-new",
      expiresIn: 3600,
      providerSpecificData: { clientId: "oaiapp_test", scopes: [] },
    });
    const res = await testSingleConnection("conn-1");
    expect(res.valid).toBe(false);
    expect(res.refreshed).toBe(true);
    expect(res.error).toMatch(/plan usage/i);
    expect(mocks.update).toHaveBeenCalledWith("conn-1", expect.objectContaining({
      isActive: false,
      accessToken: "at-new",
      refreshToken: "rt-new",
      testStatus: "error",
    }));
  });

  it("marks valid and persists tokens when refresh returns a real access token", async () => {
    mocks.getById.mockResolvedValue(connection());
    mocks.refresh.mockResolvedValue({ accessToken: "at-new", refreshToken: "rt-new", expiresIn: 3600 });
    const res = await testSingleConnection("conn-1");
    expect(res.valid).toBe(true);
    expect(res.refreshed).toBe(true);
    expect(mocks.update).toHaveBeenCalledWith("conn-1", expect.objectContaining({
      testStatus: "active",
      accessToken: "at-new",
      refreshToken: "rt-new",
    }));
  });

  it("marks invalid when the plan scope is missing even with a non-expired token", async () => {
    mocks.getById.mockResolvedValue(connection({
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      providerSpecificData: { clientId: "oaiapp_test", scopes: [] },
    }));
    const res = await testSingleConnection("conn-1");
    expect(res.valid).toBe(false);
    expect(res.error).toMatch(/plan usage/i);
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
