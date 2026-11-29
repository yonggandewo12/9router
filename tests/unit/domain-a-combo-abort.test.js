import { describe, expect, it, vi } from "vitest";

const { handleComboChat, handleFusionChat } = await import("../../open-sse/services/combo.js");

const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

function jsonResponse(content, status = 200) {
  return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content } }] }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("combo request-scoped cancellation", () => {
  it("aborts a timed-out fusion panel instead of leaving it billed in the background", async () => {
    const signals = new Map();
    const handleSingleModel = vi.fn((_body, model, _isPanel, signal) => {
      signals.set(model, signal);
      if (model === "p/slow") {
        return new Promise((resolve) => setTimeout(() => resolve(jsonResponse("late")), 120));
      }
      return Promise.resolve(jsonResponse(model === "p/judge" ? "FINAL" : `answer-${model}`));
    });

    const result = await handleFusionChat({
      body: { messages: [{ role: "user", content: "Q" }] },
      models: ["p/a", "p/b", "p/slow"],
      handleSingleModel,
      log,
      judgeModel: "p/judge",
      tuning: { minPanel: 2, stragglerGraceMs: 10, panelHardTimeoutMs: 30 },
    });

    expect(result.status).toBe(200);
    expect(signals.get("p/slow")?.aborted).toBe(true);
    expect(signals.get("p/a")).not.toBe(signals.get("p/b"));
  });

  it("cancels fusion stragglers when quorum grace ends", async () => {
    const signals = new Map();
    const handleSingleModel = vi.fn((_body, model, _isPanel, signal) => {
      signals.set(model, signal);
      if (model === "p/slow") return new Promise(() => {});
      return Promise.resolve(jsonResponse(model === "p/judge" ? "FINAL" : `answer-${model}`));
    });

    await handleFusionChat({
      body: { messages: [{ role: "user", content: "Q" }] },
      models: ["p/a", "p/b", "p/slow"],
      handleSingleModel,
      log,
      judgeModel: "p/judge",
      tuning: { minPanel: 2, stragglerGraceMs: 10, panelHardTimeoutMs: 1000 },
    });

    expect(signals.get("p/slow")?.aborted).toBe(true);
    expect(signals.get("p/a")?.aborted).toBe(false);
    expect(signals.get("p/b")?.aborted).toBe(false);
  });

  it("uses and cancels a distinct controller for each fallback attempt", async () => {
    const signals = [];
    const handleSingleModel = vi.fn((_body, model, _isPanel, signal) => {
      signals.push({ model, signal });
      return Promise.resolve(model === "p/a" ? jsonResponse("failed", 500) : jsonResponse("ok"));
    });

    const result = await handleComboChat({
      body: { messages: [{ role: "user", content: "Q" }] },
      models: ["p/a", "p/b"],
      handleSingleModel,
      log,
      comboName: "abort-test",
      comboStrategy: "fallback",
    });

    expect(result.status).toBe(200);
    expect(signals).toHaveLength(2);
    expect(signals[0].signal).not.toBe(signals[1].signal);
    expect(signals[0].signal?.aborted).toBe(true);
    expect(signals[1].signal?.aborted).toBe(false);
  });

  it("keeps the parent cancellation chain alive until a committed stream ends", async () => {
    const parent = new AbortController();
    let upstreamSignal;
    const handleSingleModel = vi.fn((_body, _model, _isPanel, signal) => {
      upstreamSignal = signal;
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: partial\n\n"));
        },
      }), { headers: { "content-type": "text/event-stream" } }));
    });

    const response = await handleComboChat({
      body: { stream: true, messages: [{ role: "user", content: "Q" }] },
      models: ["p/only"],
      handleSingleModel,
      log,
      comboStrategy: "fallback",
      signal: parent.signal,
    });
    expect(upstreamSignal.aborted).toBe(false);
    parent.abort(new Error("client closed"));
    expect(upstreamSignal.aborted).toBe(true);
    await response.body.cancel();
  });

  it("gives each fallback attempt a deep clone so media stripping cannot pollute later attempts", async () => {
    const body = {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "describe this" },
          { type: "image_url", image_url: { url: "data:image/png;base64,cGljdHVyZQ==" } },
        ],
      }],
    };
    const original = structuredClone(body);
    let secondBody;
    const handleSingleModel = vi.fn((attemptBody, model) => {
      if (model === "p/a") {
        attemptBody.messages[0].content = attemptBody.messages[0].content.filter((part) => part.type !== "image_url");
        return Promise.resolve(jsonResponse("failed", 500));
      }
      secondBody = attemptBody;
      return Promise.resolve(jsonResponse("ok"));
    });

    const result = await handleComboChat({
      body,
      models: ["p/a", "p/b"],
      handleSingleModel,
      log,
      comboStrategy: "fallback",
    });

    expect(result.status).toBe(200);
    expect(secondBody.messages[0].content).toEqual(original.messages[0].content);
    expect(body).toEqual(original);
    expect(handleSingleModel.mock.calls[0][0]).not.toBe(body);
    expect(handleSingleModel.mock.calls[1][0]).not.toBe(body);
    expect(handleSingleModel.mock.calls[0][0]).not.toBe(handleSingleModel.mock.calls[1][0]);
  });

  it("clones fusion panel bodies independently and keeps the original media for the judge", async () => {
    const body = {
      stream: true,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "describe this" },
          { type: "image_url", image_url: { url: "data:image/png;base64,cGljdHVyZQ==" } },
        ],
      }],
    };
    const original = structuredClone(body);
    const seen = {};
    const handleSingleModel = vi.fn((attemptBody, model, isPanel) => {
      seen[model] = structuredClone(attemptBody);
      if (isPanel && model === "p/a") {
        attemptBody.messages[0].content = [{ type: "text", text: "stripped" }];
      }
      return Promise.resolve(jsonResponse(model === "p/judge" ? "FINAL" : `answer-${model}`));
    });

    const result = await handleFusionChat({
      body,
      models: ["p/a", "p/b"],
      judgeModel: "p/judge",
      handleSingleModel,
      log,
    });

    expect(result.status).toBe(200);
    expect(seen["p/a"].messages[0].content).toEqual(original.messages[0].content);
    expect(seen["p/b"].messages[0].content).toEqual(original.messages[0].content);
    expect(seen["p/judge"].messages[0].content).toEqual(original.messages[0].content);
    expect(seen["p/judge"].messages.at(-1).content).toContain("JUDGE");
    expect(seen["p/a"].stream).toBe(false);
    expect(seen["p/judge"].stream).toBe(true);
    expect(body).toEqual(original);
    expect(handleSingleModel.mock.calls[0][0]).not.toBe(handleSingleModel.mock.calls[1][0]);
  });

  it("removes stale compression headers when replaying a decoded request-scoped error", async () => {
    const errorJson = JSON.stringify({ error: { message: "Request validation failed" } });
    // fetch() has already decoded the upstream body, but these wire headers remain.
    const failure = new Response(errorJson, {
      status: 400,
      statusText: "Bad Request",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": "987654",
        "x-upstream": "preserved",
      },
    });
    const handleSingleModel = vi.fn(async () => failure.clone());

    const result = await handleComboChat({
      body: { messages: [{ role: "user", content: "Q" }] },
      models: ["p/a", "p/b"],
      handleSingleModel,
      log,
      comboStrategy: "fallback",
    });

    expect(result.status).toBe(400);
    expect(result.headers.get("content-encoding")).toBeNull();
    expect(result.headers.get("content-length")).toBeNull();
    expect(result.headers.get("content-type")).toBe("application/json");
    expect(result.headers.get("x-upstream")).toBe("preserved");
    expect(await result.json()).toEqual({ error: { message: "Request validation failed" } });
  });
});
