import { describe, expect, it } from "vitest";

import { FORMATS } from "../../open-sse/translator/formats.js";
import { createSSETransformStreamWithLogger } from "../../open-sse/utils/stream.js";

async function runTransform(chunks) {
  const input = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(input));
      controller.close();
    },
  });
  const output = stream.pipeThrough(createSSETransformStreamWithLogger(
    FORMATS.OPENAI,
    FORMATS.CLAUDE,
    "openai-compatible",
    null,
    null,
    "test-model",
  ));
  const reader = output.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

describe("OpenAI to Claude usage trailer", () => {
  it("waits for a usage-only trailer instead of emitting estimated usage at finish_reason", async () => {
    const output = await runTransform([
      { id: "c1", choices: [{ index: 0, delta: { content: "Hi" } }] },
      { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: "c1", choices: [], usage: { prompt_tokens: 1234, completion_tokens: 7, total_tokens: 1241 } },
    ]);
    const events = output.split("\n")
      .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
      .map((line) => JSON.parse(line.slice(6)));
    const delta = events.find((event) => event.type === "message_delta");
    expect(delta?.usage).toEqual({ input_tokens: 1234, output_tokens: 7 });
    expect(events.filter((event) => event.type === "message_stop")).toHaveLength(1);
  });
});
