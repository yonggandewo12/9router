import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));
vi.mock("../../open-sse/services/qoderModels.js", () => ({
  getQoderModelConfig: async () => ({ key: "auto", is_reasoning: false, max_output_tokens: 16 }),
  resolveQoderModels: vi.fn(),
  resolveQoderCredentials: vi.fn(),
  isQoderPat: () => false,
  QoderAuthError: class extends Error {},
}));

import { QoderExecutor, __test__ } from "../../open-sse/executors/qoder.js";

const credentials = { accessToken: "jt-test", providerSpecificData: { userId: "u", machineId: "m" } };
const frame = (body, statusCodeValue = 200) => `data: ${JSON.stringify({ statusCodeValue, body: JSON.stringify(body) })}\n\n`;
const queuedFrame = frame({ code: "10605", isQueued: true, modelKey: "auto", queueType: "p3", retryAfterSeconds: 0 }, 429);
const success = () => new Response(frame({ choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n", {
  headers: { "Content-Type": "text/event-stream" },
});

beforeEach(() => { mocks.fetch.mockReset(); });
afterEach(() => vi.useRealTimers());

describe("Qoder first-frame and status deadlines", () => {
  it("returns a provider error when the first SSE frame never arrives", async () => {
    vi.useFakeTimers();
    mocks.fetch.mockResolvedValue(new Response(new ReadableStream({ start() {} }), {
      headers: { "Content-Type": "text/event-stream" },
    }));
    const pending = new QoderExecutor().execute({
      model: "auto",
      body: { messages: [{ role: "user", content: "hi" }] },
      credentials,
    });
    await vi.advanceTimersByTimeAsync(15_001);
    const result = await pending;
    expect(result.response.status).toBe(504);
  });

  it("bounds a hung queue-status request and continues recovery", async () => {
    vi.useFakeTimers();
    let inference = 0;
    mocks.fetch.mockImplementation(async (url) => {
      if (String(url).includes("/queue/status")) return new Promise(() => {});
      inference++;
      return inference === 1 ? new Response(queuedFrame) : success();
    });
    const pending = new QoderExecutor().execute({
      model: "auto",
      body: { messages: [{ role: "user", content: "hi" }] },
      credentials,
    });
    await vi.advanceTimersByTimeAsync(30_001);
    const result = await pending;
    expect(result.response.status, await result.response.clone().text()).toBe(200);
    expect(await result.response.text()).toContain("OK");
    expect(inference).toBe(2);
  });
});

describe("Qoder stream stall and cancellation", () => {
  it("ends a stalled stream instead of holding the client forever", async () => {
    vi.useFakeTimers();
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: { content: "partial" } }] })));
        // Then go silent, after the first-frame peek has succeeded.
      },
    }), {
      headers: { "Content-Type": "text/event-stream" },
    });
    const wrapped = await __test__.wrapQoderSSE(response, "qoder/auto");
    let settled = false;
    const text = wrapped.text().then((value) => { settled = true; return value; });
    await vi.advanceTimersByTimeAsync(60_001);
    await text;
    expect(settled).toBe(true);
  });

  it("flushes a final frame that arrives without a trailing newline", async () => {
    const encoder = new TextEncoder();
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(frame({ choices: [{ delta: { content: "first" } }] })));
        controller.enqueue(encoder.encode(frame({ choices: [{ delta: { content: "tail" } }] }).trimEnd()));
        controller.close();
      },
    }), { headers: { "Content-Type": "text/event-stream" } });

    const wrapped = await __test__.wrapQoderSSE(response, "qoder/auto");
    const text = await wrapped.text();
    expect(text).toContain("first");
    expect(text).toContain("tail");
  });

  it("cancels the upstream reader when the caller disconnects", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const response = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame({ choices: [{ delta: { content: "partial" } }] })));
      },
      cancel() { cancelled = true; },
    }));
    const wrapped = await __test__.wrapQoderSSE(response, "qoder/auto", null, { signal: controller.signal });
    controller.abort(new Error("client disconnected"));
    await wrapped.text();
    expect(cancelled).toBe(true);
  });
});
