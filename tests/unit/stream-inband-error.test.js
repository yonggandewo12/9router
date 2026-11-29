/**
 * An upstream that fails after HTTP 200 was already committed says so in-band
 * (`data: {"error":…}`, `{type:"error",…}`, `response.failed`). The stream used to
 * forward that frame and then file the request as a success with
 * "[Empty streaming response]", so every free-tier gate and mid-stream refusal was
 * invisible in the request detail, the failure stats and the monitor's error badge.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
}));

const { createSSEStream } = await import("open-sse/utils/stream.js");
const { buildOnStreamComplete } = await import("open-sse/handlers/chatCore/streamingHandler.js");
const { saveRequestDetail, saveRequestUsage } = await import("@/lib/usageDb.js");
// Translators self-register on import; without this a translate-mode stream yields
// nothing at all and the content assertions below would pass vacuously.
await import("../translator/registerAll.js");

const encoder = new TextEncoder();

function attachReader(stream) {
  const reader = stream.readable.getReader();
  const decoder = new TextDecoder();
  const chunks = [];
  const drain = (async () => {
    for (;;) {
      try {
        const { done, value } = await reader.read();
        if (done) return;
        chunks.push(decoder.decode(value, { stream: true }));
      } catch {
        return;
      }
    }
  })();
  return { drain, text: () => chunks.join("") };
}

async function tick() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

// Drive a passthrough stream (OpenAI client + OpenAI provider, what the OpenCode CLI
// transport produces) and return what the tail callback saw.
async function passthrough(lines) {
  const completed = [];
  const stream = createSSEStream({
    mode: "passthrough",
    provider: "opencode",
    model: "muse-spark-1.3-contributor-free",
    body: { model: "muse-spark-1.3-contributor-free", messages: [{ role: "user", content: "hi" }] },
    onStreamComplete: (payload, usage, _ttft, meta) => completed.push({ payload, usage, meta }),
  });
  const { drain, text } = attachReader(stream);
  const writer = stream.writable.getWriter();
  for (const line of lines) await writer.write(encoder.encode(`${line}\n\n`));
  // A Responses terminal frame terminates the transform's writable side too.
  await writer.close().catch((error) => {
    if (!String(error?.message).includes("WritableStream is closed")) throw error;
  });
  await drain;
  await tick();
  return { completed: completed[0], clientSaw: text() };
}

const content = (t) => `data: ${JSON.stringify({
  id: "chatcmpl-abcdef0123456", object: "chat.completion.chunk",
  choices: [{ index: 0, delta: { content: t }, finish_reason: null }],
})}`;

describe("SSE comment frames (the CLI batch heartbeat)", () => {
  it("forwards a comment verbatim without counting it as content", async () => {
    const { completed, clientSaw } = await passthrough([
      ": opencode is generating",
      content("real"),
      ": opencode is generating",
    ]);
    expect(clientSaw.split(": opencode is generating").length - 1).toBe(2);
    expect(completed.payload.content).toBe("real");
    expect(completed.meta.streamError).toBeFalsy();
  });

  it("drops a comment in translate mode and keeps the translated stream clean", async () => {
    const stream = createSSEStream({
      mode: "translate",
      targetFormat: "openai", // provider wire format
      sourceFormat: "claude", // client wire format
      provider: "opencode",
      model: "big-pickle",
      body: { model: "big-pickle", messages: [] },
    });
    const { drain, text } = attachReader(stream);
    const writer = stream.writable.getWriter();
    await writer.write(encoder.encode(": opencode is generating\n\n"));
    await writer.write(encoder.encode(`${content("hello")}\n\n`));
    await writer.write(encoder.encode("data: [DONE]\n\n"));
    await writer.close().catch((error) => {
      if (!String(error?.message).includes("WritableStream is closed")) throw error;
    });
    await drain;
    const out = text();
    expect(out).not.toContain("opencode is generating");
    expect(out).toContain("hello");
    expect(out).toContain("event: content_block_delta");
  });

  it("is ignored by the SSE→JSON aggregator used for non-stream clients", async () => {
    const { parseSSEToOpenAIResponse } = await import("open-sse/handlers/chatCore/sseToJsonHandler.js");
    const raw = [
      ": opencode is generating",
      `data: ${JSON.stringify({ id: "chatcmpl-abcdef0123456", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] })}`,
      `data: ${JSON.stringify({ id: "chatcmpl-abcdef0123456", choices: [{ index: 0, delta: { content: "answer" }, finish_reason: "stop" }] })}`,
      ": opencode is generating",
      "data: [DONE]",
    ].join("\n\n");
    const parsed = parseSSEToOpenAIResponse(raw, "big-pickle");
    expect(parsed.error).toBeUndefined();
    expect(parsed.choices[0].message.content).toBe("answer");
  });
});

describe("in-band stream error detection", () => {
  it("records the message and the upstream status instead of a success", async () => {
    const { completed, clientSaw } = await passthrough([
      content("partial"),
      `data: ${JSON.stringify({ error: { message: "This model is not available in your country [RegionError]", type: "opencode_cli_error", code: "403", status: 403 } })}`,
    ]);
    expect(completed.meta.streamError).toEqual({
      message: "This model is not available in your country [RegionError]",
      status: 403,
    });
    // The client keeps receiving the frame verbatim; only the bookkeeping changes.
    expect(clientSaw).toContain("RegionError");
    expect(completed.payload.content).toBe("partial");
  });

  it("keeps usage billing for a turn that failed in-band", async () => {
    const { completed } = await passthrough([
      `data: ${JSON.stringify({ id: "chatcmpl-abcdef0123456", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "x".repeat(400) } }] })}`,
      `data: ${JSON.stringify({ error: { message: "free tier rejected" } })}`,
    ]);
    expect(completed.meta.streamError.message).toBe("free tier rejected");
    expect(completed.meta.streamError.status).toBeNull();
    expect(completed.usage).toBeTruthy();
  });

  it("treats a Responses response.failed terminal and a string error as failures", async () => {
    const failed = await passthrough([
      `data: ${JSON.stringify({ type: "response.failed", response: { id: "r1", status: "failed", error: { code: "server_error", message: "upstream exploded" } } })}`,
    ]);
    expect(failed.completed.meta.streamError.message).toBe("upstream exploded");
    const str = await passthrough([`data: ${JSON.stringify({ error: "quota exceeded" })}`]);
    expect(str.completed.meta.streamError.message).toBe("quota exceeded");
  });

  it("does not invent a failure out of an inert error field", async () => {
    for (const line of [
      `data: ${JSON.stringify({ error: null })}`,
      `data: ${JSON.stringify({ error: {} })}`,
      `data: ${JSON.stringify({ response: { id: "r1", status: "completed", error: null } })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }], error: undefined })}`,
    ]) {
      const { completed } = await passthrough([line]);
      expect(completed.meta.streamError).toBeFalsy();
    }
  });

  it("flags the same failure in translate mode (claude client, openai provider)", async () => {
    const completed = [];
    const stream = createSSEStream({
      mode: "translate",
      // createSSEStream names these from the REQUEST point of view: targetFormat is
      // what the provider speaks, sourceFormat what the client asked for.
      targetFormat: "openai",
      sourceFormat: "claude",
      provider: "opencode",
      model: "big-pickle",
      body: { model: "big-pickle", messages: [] },
      onStreamComplete: (payload, usage, _ttft, meta) => completed.push(meta),
    });
    const { drain } = attachReader(stream);
    const writer = stream.writable.getWriter();
    await writer.write(encoder.encode(`${content("hi")}\n\n`));
    await writer.write(encoder.encode(`data: ${JSON.stringify({ error: { message: "FreeTierError", status: 403 } })}\n\n`));
    await writer.close();
    await drain;
    await tick();
    expect(completed[0].streamError).toEqual({ message: "FreeTierError", status: 403 });
  });

  it("files the request detail as an error, keeping the tokens that were spent", () => {
    const { onStreamComplete } = buildOnStreamComplete({
      provider: "opencode", model: "muse-spark-1.3-contributor-free", connectionId: "conn-1",
      requestStartTime: Date.now(), body: { messages: [] }, stream: true,
      translatedBody: null, finalBody: null, perf: {},
    });
    saveRequestDetail.mockClear();
    onStreamComplete({ content: "partial" }, { prompt_tokens: 100, completion_tokens: 5 }, Date.now(), {
      aborted: false, streamError: { message: "Session not found", status: null },
    });
    const row = saveRequestDetail.mock.calls[0][0];
    expect(row.status).toBe("error");
    expect(row.response.error).toBe("Session not found");
    expect(row.response.status).toBe(502);
    expect(row.tokens).toEqual({ prompt_tokens: 100, completion_tokens: 5 });

    saveRequestDetail.mockClear();
    onStreamComplete({ content: "done" }, { prompt_tokens: 1, completion_tokens: 1 }, Date.now(), { aborted: false });
    expect(saveRequestDetail.mock.calls[0][0].status).toBe("success");
    expect(saveRequestDetail.mock.calls[0][0].response.error).toBeUndefined();
  });

  it("carries the failure into the usage row the recent-logs line reads", () => {
    // Nothing else records a streamed turn's status: there is no separate request
    // log, so the usage row is the only place it is stored — without this the Usage
    // panel's dot stays green for every gated turn.
    const { onStreamComplete } = buildOnStreamComplete({
      provider: "opencode", model: "muse-spark-1.3-contributor-free", connectionId: "conn-1",
      requestStartTime: Date.now(), body: { messages: [] }, stream: true,
      translatedBody: null, finalBody: null, perf: {},
    });
    const tokens = { prompt_tokens: 100, completion_tokens: 5 };

    saveRequestUsage.mockClear();
    onStreamComplete({ content: "partial" }, tokens, Date.now(), { aborted: false, streamError: { message: "FreeTierError", status: 403 } });
    expect(saveRequestUsage.mock.calls[0][0].status).toBe("FAILED 403");

    saveRequestUsage.mockClear();
    onStreamComplete({ content: "done" }, tokens, Date.now(), { aborted: false });
    expect(saveRequestUsage.mock.calls[0][0].status).toBeUndefined();
  });

  it("files the failure even when the turn produced no usage at all", () => {
    // The live shape of a region-gated opencode 2.x turn: one error frame, no usage
    // object. The empty-usage filter used to swallow exactly this row.
    const { onStreamComplete } = buildOnStreamComplete({
      provider: "opencode", model: "muse-spark-1.3-contributor-free", connectionId: "conn-1",
      requestStartTime: Date.now(), body: { messages: [] }, stream: true,
      translatedBody: null, finalBody: null, perf: {},
    });
    saveRequestUsage.mockClear();
    onStreamComplete({ content: "" }, null, Date.now(), {
      aborted: false, streamError: { message: "This model is not available in your country [RegionError]", status: 403 },
    });
    const row = saveRequestUsage.mock.calls[0][0];
    expect(row.status).toBe("FAILED 403");
    expect(row.tokens).toEqual({ prompt_tokens: 0, completion_tokens: 0 });
  });

  it("files a 499 in-band frame as an abort, not a provider error", () => {
    const { onStreamComplete } = buildOnStreamComplete({
      provider: "opencode", model: "big-pickle", connectionId: "conn-1",
      requestStartTime: Date.now(), body: { messages: [] }, stream: true,
      translatedBody: null, finalBody: null, perf: {},
    });
    saveRequestDetail.mockClear();
    saveRequestUsage.mockClear();
    onStreamComplete({ content: "" }, { prompt_tokens: 10, completion_tokens: 0 }, Date.now(), {
      aborted: false, streamError: { message: "Aborted by client", status: 499 },
    });
    const row = saveRequestDetail.mock.calls[0][0];
    expect(row.status).toBe("aborted");
    expect(row.response.error).toBeUndefined();
    expect(saveRequestUsage.mock.calls[0][0].status).toBeUndefined();
  });
});
