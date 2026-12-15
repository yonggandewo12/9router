import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getProxyPools: vi.fn(),
  pickProxyPoolId: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  getProxyPools: mocks.getProxyPools,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: mocks.pickProxyPoolId,
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
}));

const { resolveOAuthProxySelection } = await import("../../src/lib/oauth/utils/server.js");

const PROXY_OPTIONS = {
  connectionProxyEnabled: true,
  connectionProxyUrl: "http://127.0.0.1:7890",
  connectionNoProxy: "",
  vercelRelayUrl: "",
  strictProxy: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.getProxyPools.mockResolvedValue([]);
  mocks.resolveConnectionProxyConfig.mockResolvedValue(PROXY_OPTIONS);
});

describe("resolveOAuthProxySelection", () => {
  it("binds the configured fixed proxy pool and builds proxyOptions", async () => {
    mocks.getSettings.mockResolvedValue({ providerStrategies: { chatgpt: { proxyPoolId: "pool-1" } } });

    const selected = await resolveOAuthProxySelection("chatgpt");

    expect(selected).toEqual({ proxyPoolId: "pool-1", proxyOptions: PROXY_OPTIONS });
    expect(mocks.resolveConnectionProxyConfig).toHaveBeenCalledWith({ proxyPoolId: "pool-1" });
  });

  it("rotates across active proxy pools when a rotateStrategy is configured", async () => {
    mocks.getSettings.mockResolvedValue({ providerStrategies: { "google-ai-plan": { rotateStrategy: "round-robin" } } });
    mocks.getProxyPools.mockResolvedValue([
      { id: "pool-a", proxyUrl: "http://a" },
      { id: "pool-b", proxyUrl: "" },
      { id: "pool-c", proxyUrl: "http://c" },
    ]);
    mocks.pickProxyPoolId.mockReturnValue("pool-c");

    const selected = await resolveOAuthProxySelection("google-ai-plan");

    expect(mocks.pickProxyPoolId).toHaveBeenCalledWith(["pool-a", "pool-c"], "round-robin", "google-ai-plan");
    expect(selected.proxyPoolId).toBe("pool-c");
    expect(selected.proxyOptions).toEqual(PROXY_OPTIONS);
  });

  it("returns no proxy when the provider has none configured", async () => {
    const selected = await resolveOAuthProxySelection("chatgpt");
    expect(selected).toEqual({ proxyPoolId: null, proxyOptions: null });
    expect(mocks.resolveConnectionProxyConfig).not.toHaveBeenCalled();
  });
});
