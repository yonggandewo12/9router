import { beforeEach, describe, expect, it, vi } from "vitest";

// MiniMax desktop-lease connections store no token: the usage handler borrows one
// from the broker. The route must let them through instead of answering
// "Usage not available".
const mocks = vi.hoisted(() => ({ getConnection: vi.fn(), getUsage: vi.fn(), updateConnection: vi.fn(), getExecutor: vi.fn() }));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("../../src/lib/localDb.js", () => ({ getProviderConnectionById: mocks.getConnection, updateProviderConnection: mocks.updateConnection }));
vi.mock("open-sse/services/usage.js", () => ({ getUsageForProvider: mocks.getUsage }));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}) }));
vi.mock("@/lib/auth/dashboardPrivacy", () => ({ sanitizeDashboardResponse: async (value) => value }));
vi.mock("open-sse/executors/index.js", () => ({ getExecutor: mocks.getExecutor }));
vi.mock("open-sse/services/tokenRefresh.js", () => ({ isUnrecoverableRefreshError: () => false }));
vi.mock("@/lib/network/tlsConfig", () => ({ tlsPolicyForProvider: () => ({}) }));
vi.mock("open-sse/services/minimaxCodeLease.js", () => ({ isLeaseConnection: (connection) => connection?.authType === "mcode-lease" }));
vi.mock("@/sse/services/auth.js", () => ({ releaseRateLimitFromUsage: vi.fn() }));
vi.mock("@/shared/constants/providers", () => ({ USAGE_APIKEY_PROVIDERS: [] }));

const { refreshAndUpdateCredentials } = await import("../../src/app/api/usage/[connectionId]/route.js");

const { GET } = await import("../../src/app/api/usage/[connectionId]/route.js");
const call = () => GET(new Request("http://localhost/api/usage/c1"), { params: Promise.resolve({ connectionId: "c1" }) });

beforeEach(() => vi.resetAllMocks());

describe("refreshAndUpdateCredentials no-op contract", () => {
  it("does not write or report a refresh when ChatGPT refresh is not ready", async () => {
    const connection = {
      id: "c1",
      provider: "chatgpt",
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      providerSpecificData: {},
    };
    mocks.getConnection.mockResolvedValue(connection);
    mocks.getExecutor.mockReturnValue({
      needsRefresh: () => true,
      refreshCredentials: async () => ({ noop: true }),
    });

    const result = await refreshAndUpdateCredentials(connection);

    expect(result).toEqual({ connection, refreshed: false });
    expect(mocks.updateConnection).not.toHaveBeenCalled();
  });

  it("keeps a still-valid token usable when refresh is temporarily gated", async () => {
    const connection = {
      id: "c1",
      provider: "chatgpt",
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      providerSpecificData: {},
    };
    mocks.getConnection.mockResolvedValue(connection);
    mocks.getExecutor.mockReturnValue({
      needsRefresh: () => true,
      refreshCredentials: async () => ({ error: "temporary_refresh_error", code: "refresh_not_ready", status: 503 }),
    });

    const result = await refreshAndUpdateCredentials(connection);

    expect(result).toEqual({ connection, refreshed: false });
    expect(mocks.updateConnection).not.toHaveBeenCalled();
  });

  it("surfaces a structured refresh error when the token is expired", async () => {
    const connection = {
      id: "c1",
      provider: "chatgpt",
      accessToken: "at",
      refreshToken: "rt",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      providerSpecificData: {},
    };
    mocks.getConnection.mockResolvedValue(connection);
    mocks.getExecutor.mockReturnValue({
      needsRefresh: () => true,
      refreshCredentials: async () => ({ error: "temporary_refresh_error", code: "refresh_not_ready", status: 503 }),
    });

    await expect(refreshAndUpdateCredentials(connection)).rejects.toThrow(/refresh_not_ready/);
    expect(mocks.updateConnection).not.toHaveBeenCalled();
  });
});

describe("usage route for MiniMax lease connections", () => {
  it("fetches usage for an mcode-lease connection", async () => {
    mocks.getConnection.mockResolvedValue({ id: "c1", provider: "minimax-code", authType: "mcode-lease", providerSpecificData: {} });
    mocks.getUsage.mockResolvedValue({ quotas: { Credits: { used: 0, total: 5 } } });

    const body = await (await call()).json();

    expect(mocks.getUsage).toHaveBeenCalledOnce();
    expect(body).toEqual({ quotas: { Credits: { used: 0, total: 5 } } });
  });

  it("still refuses connections with no usage path", async () => {
    mocks.getConnection.mockResolvedValue({ id: "c1", provider: "minimax-code", authType: "cookie" });

    const body = await (await call()).json();

    expect(mocks.getUsage).not.toHaveBeenCalled();
    expect(body.message).toBe("Usage not available for this connection");
  });
});
