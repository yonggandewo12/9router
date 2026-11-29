import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  handleChatCore: vi.fn(),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: true })),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback" }) }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
  clearAccountError: vi.fn(async () => {}),
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: async () => ({ provider: "openai", model: "test-model" }),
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

function request(signal, stream = false) {
  return new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "openai/test-model", stream, messages: [{ role: "user", content: "hi" }] }),
    signal,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderCredentials.mockResolvedValue({ connectionId: "conn-1", connectionName: "one" });
  mocks.handleChatCore.mockResolvedValue({ success: true, response: new Response("ok") });
});

describe("chat request signal propagation", () => {
  it("keeps the provider attempt linked while a streaming response is unconsumed", async () => {
    const controller = new AbortController();
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response("data: partial\n\n", { headers: { "content-type": "text/event-stream" } }),
    });
    const response = await handleChat(request(controller.signal, true));
    const signal = mocks.handleChatCore.mock.calls[0][0].signal;
    expect(signal).toBeDefined();
    expect(signal.aborted).toBe(false);
    controller.abort(new Error("client disconnected"));
    expect(signal.aborted).toBe(true);
    await response.body.cancel();
  });

  it("keeps an implicit SSE response linked even when the client did not request streaming", async () => {
    const controller = new AbortController();
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response("data: partial\n\n", { headers: { "content-type": "text/event-stream" } }),
    });
    const response = await handleChat(request(controller.signal, false));
    const signal = mocks.handleChatCore.mock.calls[0][0].signal;
    controller.abort(new Error("client disconnected"));
    expect(signal.aborted).toBe(true);
    await response.body.cancel();
  });

  it("creates independent signals for account retries and cancels the failed attempt", async () => {
    mocks.getProviderCredentials
      .mockResolvedValueOnce({ connectionId: "conn-1", connectionName: "one" })
      .mockResolvedValueOnce({ connectionId: "conn-2", connectionName: "two" });
    mocks.handleChatCore
      .mockResolvedValueOnce({ success: false, status: 500, error: "failed", response: new Response("failed", { status: 500 }) })
      .mockResolvedValueOnce({ success: true, response: new Response("ok") });

    await handleChat(request());
    const first = mocks.handleChatCore.mock.calls[0][0].signal;
    const second = mocks.handleChatCore.mock.calls[1][0].signal;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(first).not.toBe(second);
    expect(first.aborted).toBe(true);
    expect(second.aborted).toBe(false);
  });

  it("removes the parent abort listener immediately for a non-streaming success", async () => {
    const parent = new AbortController();
    const req = request(parent.signal);
    // Request creates a dependent signal; observe the signal actually passed to handlers.
    const remove = vi.spyOn(req.signal, "removeEventListener");

    await handleChat(req);

    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(parent.signal.aborted).toBe(false);
  });

  it("keeps a streaming success linked until its body is fully read and preserves response metadata", async () => {
    const parent = new AbortController();
    const req = request(parent.signal, true);
    const remove = vi.spyOn(req.signal, "removeEventListener");
    const encoder = new TextEncoder();
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode("first"));
          controller.enqueue(encoder.encode("second"));
          controller.close();
        },
      }), {
        status: 201,
        statusText: "Created",
        headers: { "content-type": "text/event-stream", "x-attempt": "kept" },
      }),
    });

    const response = await handleChat(req);
    expect(response.status).toBe(201);
    expect(response.statusText).toBe("Created");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-attempt")).toBe("kept");
    expect(remove).not.toHaveBeenCalled();

    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first");
    expect(remove).not.toHaveBeenCalled();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("second");
    expect((await reader.read()).done).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(parent.signal.aborted).toBe(false);
  });

  it.each(["error", "cancel"])("cleans up the parent listener when a streaming body ends by %s", async (ending) => {
    const parent = new AbortController();
    const req = request(parent.signal, true);
    const remove = vi.spyOn(req.signal, "removeEventListener");
    const failure = new Error("upstream body failed");
    let sent = false;
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response(new ReadableStream({
        pull(controller) {
          if (sent && ending === "error") {
            controller.error(failure);
          } else {
            sent = true;
            controller.enqueue(new TextEncoder().encode("partial"));
          }
        },
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }),
    });

    const response = await handleChat(req);
    const reader = response.body.getReader();
    await reader.read();
    if (ending === "error") {
      await expect(reader.read()).rejects.toBe(failure);
    } else {
      await reader.cancel(new Error("client closed"));
    }
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("does not prefetch a streaming body beyond downstream demand", async () => {
    const parent = new AbortController();
    let pulls = 0;
    mocks.handleChatCore.mockResolvedValue({
      success: true,
      response: new Response(new ReadableStream({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(`chunk-${++pulls}`));
        },
      }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } }),
    });

    const response = await handleChat(request(parent.signal, true));
    expect(pulls).toBe(0);
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("chunk-1");
    expect(pulls).toBe(1);
    await reader.cancel();
    expect(pulls).toBe(1);
  });
});
