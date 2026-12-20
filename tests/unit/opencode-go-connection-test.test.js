import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  testProxyUrl: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.getProviderConnectionById,
  updateProviderConnection: mocks.updateProviderConnection,
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
}));
vi.mock("@/lib/network/proxyTest", () => ({
  testProxyUrl: mocks.testProxyUrl,
}));

const { testSingleConnection } = await import("../../src/app/api/providers/[id]/test/testUtils.js");
const originalFetch = global.fetch;

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = vi.fn();
  mocks.getProviderConnectionById.mockResolvedValue({
    id: "ocg-test",
    provider: "opencode-go",
    authType: "apikey",
    apiKey: "go-key",
    providerSpecificData: {},
  });
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.testProxyUrl.mockResolvedValue({ ok: true });
  mocks.updateProviderConnection.mockResolvedValue(undefined);
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe("OpenCode Go saved API-key connection test", () => {
  it("validates through the authenticated catalog endpoint (no chat turn or session header)", async () => {
    global.fetch.mockResolvedValueOnce(Response.json({ data: [] }, { status: 200 }));

    const result = await testSingleConnection("ocg-test");

    expect(result.valid).toBe(true);
    const [url, options] = global.fetch.mock.calls.at(-1);
    expect(url).toBe("https://opencode.ai/inference/go/v1/models");
    expect(options.method).toBeUndefined();
    expect(options.headers).toMatchObject({
      Authorization: "Bearer go-key",
      Accept: "application/json",
    });
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "ocg-test",
      expect.objectContaining({ testStatus: "active", lastError: null }),
    );
  });

  it("marks a 401 key invalid instead of treating a chat 400 as success", async () => {
    global.fetch.mockResolvedValueOnce(Response.json({ error: { type: "authentication_error" } }, { status: 401 }));

    const result = await testSingleConnection("ocg-test");

    expect(result.valid).toBe(false);
    expect(result.error).toBe("Invalid API key");
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith(
      "ocg-test",
      expect.objectContaining({ testStatus: "error" }),
    );
  });
});
