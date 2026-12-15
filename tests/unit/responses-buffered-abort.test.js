import { afterEach, describe, expect, it, vi } from "vitest";
import { BaseExecutor } from "../../open-sse/executors/base.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { convertResponsesStreamToJson } from "../../open-sse/transformer/streamToJsonConverter.js";
import { readResponsesJsonChunk } from "../../open-sse/utils/responsesJsonIdleTimeout.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

vi.mock("@/lib/usageDb.js", () => ({
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const encoder = new TextEncoder();
const created = 'event: response.created\ndata: {"response":{"id":"resp_test"}}\n\n';

function upstream() {
  let controller;
  const cancel = vi.fn();
  const body = new ReadableStream({ start(value) { controller = value; }, cancel });
  return {
    body, cancel,
    send: (event) => controller.enqueue(encoder.encode(event)),
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
  };
}

const settle = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("aborting a buffered Responses body", () => {
  it("readResponsesJsonChunk rejects with AbortError on abort and cancels the stream", async () => {
    const stream = upstream();
    const controller = new AbortController();
    const reader = stream.body.getReader();
    const pending = readResponsesJsonChunk(reader, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(stream.cancel).toHaveBeenCalled();
    expect(controller.signal.aborted).toBe(true);
  });

  it("convertResponsesStreamToJson rejects with AbortError when the client hangs up mid-buffer", async () => {
    const stream = upstream();
    stream.send(created);
    const controller = new AbortController();
    const pending = convertResponsesStreamToJson(stream.body, { signal: controller.signal });
    await settle();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(stream.cancel).toHaveBeenCalled();
  });

  it("answer a non-streaming Codex request with 499 when the client aborts during the queue hold", async () => {
    const stream = upstream();
    stream.send(created);
    vi.spyOn(BaseExecutor.prototype, "execute").mockResolvedValue({ response: stream.response });
    const controller = new AbortController();
    const pending = new CodexExecutor().execute({
      body: {},
      stream: true,
      clientRequestedStreaming: false,
      signal: controller.signal,
    });
    await settle();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(stream.cancel).toHaveBeenCalled();
  });

  it("handleForcedSSEToJson returns 499 instead of a 502 for an aborted buffer", async () => {
    const stream = upstream();
    stream.send(created);
    const controller = new AbortController();
    controller.abort();
    const result = await handleForcedSSEToJson({
      provider: "codex", model: "test", providerResponse: stream.response,
      sourceFormat: FORMATS.OPENAI, targetFormat: FORMATS.OPENAI_RESPONSES,
      body: { messages: [] }, onRequestSuccess: vi.fn(), trackDone: vi.fn(),
      signal: controller.signal,
    });
    expect(result).toMatchObject({ success: false, status: 499 });
    expect(result.response.status).toBe(499);
  });
});
