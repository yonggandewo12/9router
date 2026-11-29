import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { convertResponsesStreamToJson } = await import("../../open-sse/transformer/streamToJsonConverter.js");
const { handleForcedSSEToJson, parseSSEToOpenAIResponse } = await import("../../open-sse/handlers/chatCore/sseToJsonHandler.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { saveRequestDetail, saveRequestUsage } = await import("@/lib/usageDb.js");

const encoder = new TextEncoder();
const responseEvent = (type, response) => `event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`;

function streamOf(text, chunkSize = 17) {
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < text.length; i += chunkSize) controller.enqueue(encoder.encode(text.slice(i, i + chunkSize)));
      controller.close();
    },
  });
}

function context(raw, sourceFormat = FORMATS.OPENAI, targetFormat = FORMATS.OPENAI, extra = {}) {
  return {
    providerResponse: new Response(raw, { headers: { "content-type": "text/event-stream" } }),
    provider: targetFormat === FORMATS.OPENAI_RESPONSES ? "codex" : "test-chat",
    model: "test-model",
    sourceFormat,
    targetFormat,
    body: { model: "test-model", stream: false, messages: [] },
    stream: false,
    requestStartTime: Date.now(),
    connectionId: "conn-1",
    clientRawRequest: { endpoint: "/v1/chat/completions" },
    trackDone: vi.fn(),
    onRequestSuccess: vi.fn(async () => {}),
    ...extra,
  };
}

beforeEach(() => vi.clearAllMocks());

describe("Responses SSE-to-JSON failure preservation", () => {
  it("keeps response.failed error and usage instead of returning a success body", async () => {
    const raw = responseEvent("response.created", { id: "resp_failed", created_at: 1700000000 })
      + responseEvent("response.failed", {
        id: "resp_failed",
        status: "failed",
        error: { code: "server_error", message: "upstream exploded" },
        usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19, input_tokens_details: { cached_tokens: 5 } },
      });
    const result = await convertResponsesStreamToJson(streamOf(raw));
    expect(result).toMatchObject({
      id: "resp_failed",
      status: "failed",
      error: { code: "server_error", message: "upstream exploded" },
      usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19, input_tokens_details: { cached_tokens: 5 } },
    });
  });

  it("preserves response.incomplete details", async () => {
    const raw = responseEvent("response.incomplete", {
      id: "resp_incomplete",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 },
    });
    const result = await convertResponsesStreamToJson(streamOf(raw));
    expect(result.status).toBe("incomplete");
    expect(result.incomplete_details).toEqual({ reason: "max_output_tokens" });
    expect(result.usage).toMatchObject({ input_tokens: 3, output_tokens: 4 });
  });

  it("cancels an upstream that stays open after a terminal Responses event", async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(responseEvent("response.completed", { id: "resp_done", status: "completed" })));
      },
      cancel() { cancelled = true; },
    });
    const result = await convertResponsesStreamToJson(stream);
    expect(result.status).toBe("completed");
    expect(cancelled).toBe(true);
  });

  it("maps an unterminated Responses stream to incomplete", async () => {
    const result = await convertResponsesStreamToJson(streamOf(responseEvent("response.created", { id: "resp_open" })));
    expect(result.status).toBe("incomplete");
  });

  it.each(["failed", "incomplete"])("returns an HTTP error for response.%s and bills the reported usage", async (status) => {
    const raw = responseEvent("response.failed" === status ? "response.failed" : "response.incomplete", {
      id: `resp_${status}`,
      status,
      error: { message: `${status} upstream`, status: status === "failed" ? 429 : undefined },
      incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : undefined,
      usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
    });
    const ctx = context(raw, FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI_RESPONSES);
    const result = await handleForcedSSEToJson(ctx);

    expect(result.success).toBe(false);
    expect(result.status).toBe(status === "failed" ? 429 : 502);
    expect(ctx.onRequestSuccess).not.toHaveBeenCalled();
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      tokens: expect.objectContaining({ prompt_tokens: 12, completion_tokens: 7 }),
      status: `FAILED ${status === "failed" ? 429 : 502}`,
    }));
    expect(saveRequestDetail).toHaveBeenCalledWith(expect.objectContaining({
      status: "error",
      tokens: expect.objectContaining({ prompt_tokens: 12, completion_tokens: 7 }),
    }));
  });

  it("keeps normalized Responses usage when post-conversion success handling throws", async () => {
    const raw = responseEvent("response.completed", {
      id: "resp_done",
      status: "completed",
      usage: {
        input_tokens: 103000,
        output_tokens: 640,
        total_tokens: 103640,
        input_tokens_details: { cached_tokens: 98000 },
      },
    });
    const ctx = context(raw, FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI_RESPONSES, {
      onRequestSuccess: vi.fn(async () => { throw new Error("success bookkeeping failed"); }),
    });

    const result = await handleForcedSSEToJson(ctx);

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      status: "FAILED 502",
      tokens: expect.objectContaining({
        prompt_tokens: 103000,
        completion_tokens: 640,
        cached_tokens: 98000,
      }),
    }));
  });
});

describe("bounded incremental Chat SSE-to-JSON", () => {
  it("joins multi-line data events", async () => {
    const raw = 'data: {"id":"chatcmpl_test","choices":[{"index":0,\n'
      + 'data: "delta":{"content":"joined"},"finish_reason":"stop"}],\n'
      + 'data: "usage":{"prompt_tokens":3,"completion_tokens":1}}\n\n';
    const result = await handleForcedSSEToJson(context(raw));
    expect(result.success).toBe(true);
    expect((await result.response.json())).toMatchObject({
      choices: [{ message: { content: "joined" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1 },
    });
  });

  it("cancels an upstream that stays open after [DONE]", async () => {
    let cancelled = false;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
      },
      cancel() { cancelled = true; },
    });
    const result = await handleForcedSSEToJson(context("", FORMATS.OPENAI, FORMATS.OPENAI, {
      providerResponse: new Response(stream, { headers: { "content-type": "text/event-stream" } }),
    }));
    expect(result.success).toBe(true);
    expect(cancelled).toBe(true);
  });

  it("returns an error when malformed data follows partial text", async () => {
    const raw = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {truncated\n\n';
    expect(parseSSEToOpenAIResponse(raw, "test-model").error).toBeTruthy();
    const result = await handleForcedSSEToJson(context(raw));
    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
  });

  it("stops reading when the configured SSE-to-JSON byte cap is exceeded", async () => {
    const raw = `data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(512) } }] })}\n\n`;
    const result = await handleForcedSSEToJson(context(raw, FORMATS.OPENAI, FORMATS.OPENAI, { maxSSEBytes: 64 }));
    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
  });

  it("preserves usage on a structured Chat SSE error", async () => {
    const raw = `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: "partial" } }],
      usage: {
        prompt_tokens: 103000,
        completion_tokens: 640,
        prompt_tokens_details: { cached_tokens: 98000, cache_creation_tokens: 1912 },
      },
    })}\n\n`
      + `data: ${JSON.stringify({ error: { status: 429, message: "quota exhausted" } })}\n\n`;

    const result = await handleForcedSSEToJson(context(raw));

    expect(result.success).toBe(false);
    expect(result.status).toBe(429);
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      status: "FAILED 429",
      tokens: expect.objectContaining({
        prompt_tokens: 103000,
        completion_tokens: 640,
        cached_tokens: 98000,
        cache_creation_input_tokens: 1912,
      }),
    }));
  });

  it("does not fold Kiro cache tokens twice on a structured Chat SSE error", async () => {
    const raw = `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: "partial" } }],
      usage: {
        prompt_tokens: 103000,
        completion_tokens: 640,
        cache_read_input_tokens: 98000,
        cache_creation_input_tokens: 1912,
      },
    })}\n\n`
      + `data: ${JSON.stringify({ error: { status: 429, message: "quota exhausted" } })}\n\n`;

    const result = await handleForcedSSEToJson(context(raw, FORMATS.OPENAI, FORMATS.OPENAI, { provider: "kiro" }));

    expect(result.success).toBe(false);
    expect(result.status).toBe(429);
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      status: "FAILED 429",
      tokens: expect.objectContaining({
        prompt_tokens: 103000,
        completion_tokens: 640,
        cached_tokens: 98000,
        cache_creation_input_tokens: 1912,
      }),
    }));
  });

  it("normalizes Kiro usage once when post-conversion success handling throws", async () => {
    const raw = `data: ${JSON.stringify({
      choices: [{ index: 0, delta: { content: "partial" }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 103000,
        completion_tokens: 640,
        cache_read_input_tokens: 98000,
        cache_creation_input_tokens: 1912,
      },
    })}\n\n`;
    const ctx = context(raw, FORMATS.OPENAI, FORMATS.OPENAI, {
      provider: "kiro",
      onRequestSuccess: vi.fn(async () => { throw new Error("success bookkeeping failed"); }),
    });

    const result = await handleForcedSSEToJson(ctx);

    expect(result.success).toBe(false);
    expect(result.status).toBe(502);
    expect(saveRequestUsage).toHaveBeenCalledWith(expect.objectContaining({
      status: "FAILED 502",
      tokens: expect.objectContaining({
        prompt_tokens: 103000,
        completion_tokens: 640,
        cached_tokens: 98000,
        cache_creation_input_tokens: 1912,
      }),
    }));
  });
});
