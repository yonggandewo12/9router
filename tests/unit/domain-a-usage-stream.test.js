import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  saveRequestDetail: vi.fn(async () => {}),
}));

const { canonicalizeUsage, extractUsage } = await import("../../open-sse/utils/usageTracking.js");
const { claudeToOpenAIResponse } = await import("../../open-sse/translator/response/claude-to-openai.js");
const { kiroToClaudeResponse } = await import("../../open-sse/translator/response/kiro-to-claude.js");
const { createSSEStream } = await import("../../open-sse/utils/stream.js");
const { createStreamController, pipeWithDisconnect } = await import("../../open-sse/utils/streamHandler.js");
const { buildStreamErrorBytes, createPendingReleaser } = await import("../../open-sse/utils/streamHelpers.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");
const { trackPendingRequest } = await import("@/lib/usageDb.js");
await import("../translator/registerAll.js");

const encoder = new TextEncoder();

async function drive(frames, options) {
  const stream = createSSEStream(options);
  const reader = stream.readable.getReader();
  const decoder = new TextDecoder();
  let output = "";
  const drained = (async () => {
    for (;;) {
      try {
        const { done, value } = await reader.read();
        if (done) break;
        output += decoder.decode(value, { stream: true });
      } catch {
        break;
      }
    }
  })();
  const writer = stream.writable.getWriter();
  for (const frame of frames) await writer.write(encoder.encode(frame)).catch(() => {});
  await writer.close().catch(() => {});
  await drained;
  return output;
}

function data(value) {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function openAIChunk(delta, extra = {}) {
  return {
    id: "chatcmpl-abcdef0123456",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, ...extra }],
  };
}

async function readUntilTerminal(source, transform, timeoutMs = 250) {
  const output = source.pipeThrough(transform);
  const reader = output.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let timer = null;
  try {
    while (true) {
      const next = await Promise.race([
        reader.read(),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs); }),
      ]);
      clearTimeout(timer);
      if (next.timedOut) return { text, timedOut: true };
      if (next.done) return { text, timedOut: false };
      text += decoder.decode(next.value, { stream: true });
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
}

function openUpstream(frames) {
  const cancel = vi.fn();
  const source = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
    },
    cancel,
  });
  return { source, cancel };
}

describe("A-domain canonical cached usage", () => {
  it("does not fold Claude cache twice between the client chunk and the ledger", () => {
    const state = {};
    claudeToOpenAIResponse({
      type: "message_start",
      message: {
        id: "msg_test",
        model: "claude-test",
        usage: { input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0 },
      },
    }, state);
    const events = claudeToOpenAIResponse({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 5 },
    }, state) || [];

    const clientUsage = events.find((event) => event.choices?.[0]?.finish_reason)?.usage;
    expect(clientUsage).toMatchObject({ prompt_tokens: 100012, completion_tokens: 5 });
    expect(canonicalizeUsage(clientUsage).prompt_tokens).toBe(100012);
    expect(canonicalizeUsage(state.usage).prompt_tokens).toBe(100012);
  });

  it("keeps top-level Kiro cache counters in the canonical ledger", () => {
    const usage = extractUsage({
      choices: [],
      usage: {
        prompt_tokens: 103000,
        completion_tokens: 640,
        cache_read_input_tokens: 98000,
        cache_creation_input_tokens: 1912,
      },
    });
    expect(canonicalizeUsage(usage)).toMatchObject({
      prompt_tokens: 103000,
      cached_tokens: 98000,
      cache_creation_input_tokens: 1912,
    });
  });

  it("keeps Kiro prompt inclusive while Claude input excludes its cache subsets", () => {
    const state = {};
    const usage = {
      prompt_tokens: 103000,
      completion_tokens: 640,
      cache_read_input_tokens: 98000,
      cache_creation_input_tokens: 1912,
    };
    kiroToClaudeResponse({ choices: [{ index: 0, delta: { content: "hi" } }], usage }, state);
    const events = kiroToClaudeResponse({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage,
    }, state) || [];
    const clientUsage = events.find((event) => event.type === "message_delta")?.usage;

    expect(clientUsage).toEqual({
      input_tokens: 3088,
      output_tokens: 640,
      cache_read_input_tokens: 98000,
      cache_creation_input_tokens: 1912,
    });
    expect(canonicalizeUsage({
      prompt_tokens: clientUsage.input_tokens,
      completion_tokens: clientUsage.output_tokens,
      cache_read_input_tokens: clientUsage.cache_read_input_tokens,
      cache_creation_input_tokens: clientUsage.cache_creation_input_tokens,
    }).prompt_tokens).toBe(103000);
  });
});

describe("A-domain normalized stream accounting", () => {
  it("counts translated openai-to-claude tool arguments when upstream omitted usage", async () => {
    let completed;
    const output = await drive([
      data(openAIChunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "x".repeat(400) } }] })),
      data(openAIChunk({}, { finish_reason: "tool_calls" })),
      "data: [DONE]\n\n",
    ], {
      mode: "translate",
      targetFormat: "openai",
      sourceFormat: "claude",
      provider: "test",
      model: "test-model",
      body: { messages: [] },
      onStreamComplete: (_payload, usage) => { completed = usage; },
    });

    expect(output).toContain('"partial_json"');
    expect(output).toContain('"output_tokens":100');
    expect(completed).toMatchObject({ estimated: true, completion_tokens: 100 });
  });

  it("keeps estimated Responses usage in the ledger without inventing client usage", async () => {
    let completed;
    const output = await drive([
      data(openAIChunk({ content: "x".repeat(400) })),
      data(openAIChunk({}, { finish_reason: "stop" })),
      "data: [DONE]\n\n",
    ], {
      mode: "translate",
      targetFormat: "openai",
      sourceFormat: "openai-responses",
      provider: "test",
      model: "test-model",
      body: { messages: [] },
      onStreamComplete: (_payload, usage) => { completed = usage; },
    });

    const completedEvent = output.split("\n").find((line) => line.startsWith("data: ") && line.includes('"type":"response.completed"'));
    expect(completedEvent).toBeDefined();
    expect(JSON.parse(completedEvent.slice(6)).response).not.toHaveProperty("usage");
    expect(completed).toMatchObject({ completion_tokens: 100, estimated: true });
  });

  it("turns a CommandCode translator exception into an error terminal and keeps spent usage", async () => {
    let completed;
    const output = await drive([
      data({ type: "text-delta", text: "x".repeat(400) }),
      data({ type: "error", error: { message: "upstream exploded" } }),
    ], {
      mode: "translate",
      targetFormat: "commandcode",
      sourceFormat: "openai",
      provider: "commandcode",
      model: "test-model",
      body: { messages: [] },
      onStreamComplete: (_payload, usage, _ttft, meta) => { completed = { usage, meta }; },
    });

    expect(output).toContain('"error"');
    expect(output).toContain("upstream exploded");
    expect(output).toContain("data: [DONE]");
    expect(completed?.meta.streamError.message).toContain("upstream exploded");
    expect(completed?.usage).toMatchObject({ estimated: true, completion_tokens: 100 });
  });

  it("releases pending usage once when an error terminal is followed by flush", async () => {
    // The pending handle belongs to chatCore; the stream reports its single
    // terminal release (with the failure flag) through onTerminal.
    const terminal = vi.fn();
    await drive([
      data({ type: "text-delta", text: "partial" }),
      data({ type: "error", error: "failed" }),
    ], {
      mode: "translate",
      targetFormat: "commandcode",
      sourceFormat: "openai",
      provider: "commandcode",
      model: "test-model",
      connectionId: "conn-1",
      body: { messages: [] },
      onTerminal: terminal,
    });
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(terminal).toHaveBeenLastCalledWith(true);
  });

  it("reports an incomplete Responses stream as a failed terminal release", async () => {
    const terminal = vi.fn();
    await drive([
      data({ type: "response.created", response: { id: "resp_test" } }),
      "data: [DONE]\n\n",
    ], {
      mode: "translate",
      targetFormat: "openai-responses",
      sourceFormat: "openai-responses",
      provider: "test",
      model: "test-model",
      connectionId: "conn-1",
      body: { messages: [] },
      onTerminal: terminal,
    });
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(terminal).toHaveBeenLastCalledWith(true);
  });

  it("calls onError before onFinish so handleError keeps the failure flag", () => {
    const calls = [];
    const controller = createStreamController({
      provider: "test",
      model: "test-model",
      onError: () => calls.push("error"),
      onFinish: () => calls.push("finish"),
    });
    controller.handleError(new Error("upstream broke"));
    expect(calls).toEqual(["error", "finish"]);
  });

  it("records CommandCode finish-step usage without a second conversion or estimation", async () => {
    let completed;
    const output = await drive([
      data({ type: "text-delta", text: "hello" }),
      data({
        type: "finish-step",
        finishReason: "stop",
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          inputTokenDetails: { cacheReadTokens: 80, cacheWriteTokens: 10 },
        },
      }),
      data({ type: "finish" }),
      "data: [DONE]\n\n",
    ], {
      mode: "translate",
      targetFormat: "commandcode",
      sourceFormat: "openai",
      provider: "commandcode",
      model: "test-model",
      body: { messages: [] },
      onStreamComplete: (_payload, usage) => { completed = usage; },
    });

    expect(output).toContain('"prompt_tokens":100');
    expect(completed).toMatchObject({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      cached_tokens: 80,
      cache_creation_input_tokens: 10,
    });
    expect(completed.estimated).not.toBe(true);
  });

  it.each([
    ["Chat DONE", "passthrough", "data: [DONE]\n\n"],
    ["Responses completed", "passthrough", `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_done", status: "completed" } })}\n\n`],
    ["translated Responses completed", "translate", `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_done", status: "completed" } })}\n\n`],
  ])("closes the pipeline and cancels an open upstream after %s", async (_label, mode, terminal) => {
    const completed = vi.fn();
    const upstream = openUpstream([terminal]);
    const options = mode === "passthrough"
      ? { mode: "passthrough", provider: "codex", model: "test-model", body: { messages: [] }, onStreamComplete: completed }
      : {
          mode: "translate",
          targetFormat: FORMATS.OPENAI_RESPONSES,
          sourceFormat: FORMATS.OPENAI_RESPONSES,
          provider: "codex",
          model: "test-model",
          body: { messages: [] },
          onStreamComplete: completed,
        };
    const result = await readUntilTerminal(upstream.source, createSSEStream(options));

    expect(result.timedOut).toBe(false);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.mock.calls[0][3].aborted).toBe(false);
    await vi.waitFor(() => expect(upstream.cancel).toHaveBeenCalledTimes(1));
    if (terminal.includes("response.completed")) {
      expect(result.text).toContain("event: response.completed");
      expect(result.text).not.toContain("event: response.failed");
    } else {
      expect(result.text.match(/data: \[DONE\]/g)).toHaveLength(1);
    }
  });

  it("shares one pending release across error and abort teardown owners", () => {
    const signal = new AbortController().signal;
    const release = vi.fn();
    const fromController = createPendingReleaser(signal, release);
    const fromTransform = createPendingReleaser(signal, release);
    fromController(true);
    fromTransform();
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(true);
  });

  it("releases a stalled attempt only once when abort and error teardown race", async () => {
    trackPendingRequest.mockClear();
    const completed = vi.fn();
    const terminal = vi.fn();
    const controller = createStreamController({ provider: "test", model: "test-model" });
    const upstream = new ReadableStream({
      start(streamController) {
        streamController.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        controller.signal.addEventListener("abort", () => {
          streamController.error(new Error("aborted"));
        }, { once: true });
      },
    });
    const transform = createSSEStream({
      mode: "passthrough",
      provider: "test",
      model: "test-model",
      connectionId: "conn-1",
      body: { messages: [] },
      abortSignal: controller.signal,
      onStreamComplete: completed,
      onTerminal: terminal,
    });
    const output = pipeWithDisconnect(
      { body: upstream },
      transform,
      controller,
      (message) => buildStreamErrorBytes(504, message, FORMATS.OPENAI),
      20,
    );
    const reader = output.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }

    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed.mock.calls[0][3].aborted).toBe(true);
    // Abort and error teardown race, but the terminal release fires exactly once.
    expect(terminal).toHaveBeenCalledTimes(1);
  });
});

describe("A-domain SSE event parsing", () => {
  it("joins legal multi-line data before JSON parsing", async () => {
    const output = await drive([
      'data: {"id":"chatcmpl-abcdef0123456","object":"chat.completion.chunk",\n'
      + 'data: "choices":[{"index":0,"delta":{"content":"joined"},"finish_reason":"stop"}]}\n\n',
    ], {
      mode: "passthrough",
      provider: "test",
      model: "test-model",
      body: { messages: [] },
    });
    expect(output).toContain("joined");
    expect(output).toContain('"finish_reason":"stop"');
  });

  it("fails a partial stream on malformed non-comment data instead of reporting success", async () => {
    let completed;
    const output = await drive([
      data(openAIChunk({ content: "partial" })),
      "data: {truncated\n\n",
    ], {
      mode: "passthrough",
      provider: "test",
      model: "test-model",
      body: { messages: [] },
      onStreamComplete: (_payload, _usage, _ttft, meta) => { completed = meta; },
    });
    expect(output).toContain('"error"');
    expect(completed.streamError.message).toMatch(/invalid|malformed|parse/i);
  });
});
