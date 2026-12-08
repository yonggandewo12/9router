import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: true })),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }),
}));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: vi.fn(async () => {}),
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async () => ({ provider: "claude", model: "test-model" }),
  getComboModels: async () => null,
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => ({}),
  enforceKeyAccess: async () => null,
  filterAdapterModels: async (_key, models) => models,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(async () => {}),
}));
vi.mock("@/sse/services/capacityAdapter.js", () => ({
  augmentModelsWithCapacityAdapter: async (models) => models,
  withCapacityAdapterStripping: (fn) => fn,
  getActiveAdapterStrategy: () => "fallback",
}));
vi.mock("@/sse/utils/logger.js", () => ({
  debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn(), maskKey: (key) => key,
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({
  handleChatCore: mocks.handleChatCore,
  isRoutableProvider: () => true,
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");

function request() {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude/test-model",
      stream: false,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
}

function failure(status, error, headers = {}) {
  return {
    success: false,
    status,
    error,
    response: new Response(error, { status, headers }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn-1", connectionName: "one" });
  mocks.handleChatCore.mockResolvedValue({ success: true, response: new Response("ok") });
});

describe("Claude rate-limit account fallback", () => {
  it("rotates to the next account for a 429 without unified headers", async () => {
    mocks.getProviderCredentials
      .mockResolvedValueOnce({ connectionId: "conn-1", connectionName: "one" })
      .mockResolvedValueOnce({ connectionId: "conn-2", connectionName: "two" });
    mocks.handleChatCore
      .mockResolvedValueOnce(failure(429, "rate limited"))
      .mockResolvedValueOnce({ success: true, response: new Response("ok") });

    const response = await handleChat(request());

    expect(response.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
    expect(mocks.markAccountUnavailable).toHaveBeenCalledWith(
      "conn-1",
      429,
      "rate limited",
      "claude",
      "test-model",
      undefined,
    );
  });

  it("does not rotate or cool down for an explicit entitlement refusal", async () => {
    mocks.handleChatCore.mockResolvedValue(
      failure(429, "fast request rejected: usage credits are required"),
    );

    const response = await handleChat(request());

    expect(response.status).toBe(429);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(1);
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
  });

  it("rotates without cooling down a healthy shared window for an overage-only rejection", async () => {
    mocks.getProviderCredentials
      .mockResolvedValueOnce({ connectionId: "conn-1", connectionName: "one" })
      .mockResolvedValueOnce({ connectionId: "conn-2", connectionName: "two" });
    mocks.handleChatCore
      .mockResolvedValueOnce(failure(429, "overage rejected", {
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-5h-status": "allowed",
        "anthropic-ratelimit-unified-7d-status": "allowed",
        "anthropic-ratelimit-unified-overage-status": "rejected",
      }))
      .mockResolvedValueOnce({ success: true, response: new Response("ok") });

    const response = await handleChat(request());

    expect(response.status).toBe(200);
    expect(mocks.handleChatCore).toHaveBeenCalledTimes(2);
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
  });

  it("passes the precise unified reset time to account locking", async () => {
    const reset = new Date(Date.now() + 60_000).toUTCString();
    mocks.getProviderCredentials
      .mockResolvedValueOnce({ connectionId: "conn-1", connectionName: "one" })
      .mockResolvedValueOnce({ connectionId: "conn-2", connectionName: "two" });
    mocks.handleChatCore
      .mockResolvedValueOnce(failure(429, "shared quota exhausted", {
        "anthropic-ratelimit-unified-5h-status": "rejected",
        "retry-after": reset,
      }))
      .mockResolvedValueOnce({ success: true, response: new Response("ok") });

    const response = await handleChat(request());

    expect(response.status).toBe(200);
    expect(mocks.markAccountUnavailable).toHaveBeenCalledWith(
      "conn-1",
      429,
      "shared quota exhausted",
      "claude",
      "test-model",
      Date.parse(reset),
    );
  });
});
