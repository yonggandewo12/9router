// Behavior-level coverage for ChatGptExecutor:
//  - missing plan scope → 403 with x-auth-refresh-skip (no refresh/retry burn)
//  - no refreshToken → refreshCredentials answers false (no 1s+2s retry sleep)
//  - stateful continuation fields (previous_response_id / conversation) are rejected
//  - request preparation happens once per execute() and is reused on retry
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Mock the transport BEFORE importing the executor (proxyAwareFetch captures the
// original fetch at module load, so a post-import global stub would not reach it).
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));

import { ChatGptExecutor, prepareChatGptRequest } from "../../open-sse/executors/chatgpt.js";
import { refreshWithRetry } from "../../open-sse/services/tokenRefresh.js";

const PLAN_SCOPES = ["chatgpt.tokens.use.direct"];
const creds = (over = {}) => ({
  accessToken: "at",
  refreshToken: "rt",
  providerSpecificData: { clientId: "oaiapp_test", scopes: PLAN_SCOPES },
  ...over,
});

const sseOk = () =>
  new Response("data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[]}}\n\n", {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.fetch.mockResolvedValue(sseOk());
});
afterEach(() => vi.restoreAllMocks());

describe("ChatGptExecutor.execute — scope gate", () => {
  it("returns 403 with x-auth-refresh-skip when the plan scope is missing", async () => {
    const exec = new ChatGptExecutor();
    const result = await exec.execute({
      model: "gpt-6-luna",
      body: { input: "hi" },
      credentials: creds({ providerSpecificData: { clientId: "oaiapp_test", scopes: [] } }),
    });
    expect(result.response.status).toBe(403);
    expect(result.response.headers.get("x-auth-refresh-skip")).toBe("1");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("sends the request when the plan scope is present", async () => {
    const exec = new ChatGptExecutor();
    const result = await exec.execute({ model: "gpt-6-luna", body: { input: "hi" }, credentials: creds() });
    expect(result.response.status).toBe(200);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(mocks.fetch.mock.calls[0][1].body);
    expect(sent.store).toBe(false);
    expect(sent.stream).toBe(true);
  });
});

describe("ChatGptExecutor.refreshCredentials — no material short-circuit", () => {
  it("answers false (not null) when there is no refresh token", async () => {
    const exec = new ChatGptExecutor();
    expect(await exec.refreshCredentials({ accessToken: "at" }, null)).toBe(false);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("a dead ChatGPT token costs one refresh attempt, not three sleeps", async () => {
    const exec = new ChatGptExecutor();
    const t0 = Date.now();
    const out = await refreshWithRetry(() => exec.refreshCredentials({ accessToken: "at" }, null), 3, null);
    expect(out).toBeNull();
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe("prepareChatGptRequest — stateful continuation rejected", () => {
  it("throws on previous_response_id instead of silently dropping it", () => {
    expect(() => prepareChatGptRequest("gpt-6-luna", { input: "hi", previous_response_id: "resp_old" }))
      .toThrow(/previous_response_id/);
  });

  it("throws on conversation", () => {
    expect(() => prepareChatGptRequest("gpt-6-luna", { input: "hi", conversation: "conv_1" }))
      .toThrow(/conversation/);
  });

  it("drops null/empty continuation fields", () => {
    const out = prepareChatGptRequest("gpt-6-luna", { input: "hi", previous_response_id: null, conversation: "" });
    expect(out.previous_response_id).toBeUndefined();
    expect(out.conversation).toBeUndefined();
  });

  it("execute surfaces a 400 for a stateful request", async () => {
    const exec = new ChatGptExecutor();
    const result = await exec.execute({ model: "gpt-6-luna", body: { input: "hi", previous_response_id: "resp_old" }, credentials: creds() });
    expect(result.response.status).toBe(400);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("still strips unsupported sampling params and moves client tools to additional_tools", () => {
    const out = prepareChatGptRequest("gpt-6-luna", {
      input: "hi",
      temperature: 0.2,
      top_p: 0.9,
      max_output_tokens: 100,
      tools: [{ type: "function", name: "f", parameters: { type: "object", properties: {} } }],
    });
    expect(out.temperature).toBeUndefined();
    expect(out.top_p).toBeUndefined();
    expect(out.max_output_tokens).toBeUndefined();
    expect(out.tools).toEqual([]);
    expect(out.input[0]).toMatchObject({ type: "additional_tools", role: "developer" });
    expect(out.input[0].tools[0].name).toBe("f");
  });
});

describe("ChatGptExecutor — single-pass preparation reused on retry", () => {
  it("prepares the body once even when BaseExecutor retries a 503", async () => {
    const exec = new ChatGptExecutor();
    // Speed up the retry delay so the test stays fast; keep attempts > 1.
    exec.config = { ...exec.config, retry: { 503: { attempts: 2, delayMs: 0 } } };
    mocks.fetch
      .mockResolvedValueOnce(new Response("busy", { status: 503 }))
      .mockResolvedValueOnce(sseOk());

    const spy = vi.spyOn(exec, "transformRequest");
    const result = await exec.execute({ model: "gpt-6-luna", body: { input: "hi" }, credentials: creds() });

    expect(result.response.status).toBe(200);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    // transformRequest runs per attempt, but prepareChatGptRequest runs once:
    // the second call returns the cached hookCtx body (same reference).
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.results[1].value).toBe(spy.mock.results[0].value);
  });
});
