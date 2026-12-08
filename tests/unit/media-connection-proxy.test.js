import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));
vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({ noAuth: true })),
  hasSpecializedExecutor: vi.fn(() => false),
}));

import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";
import { handleEmbeddingsCore } from "../../open-sse/handlers/embeddingsCore.js";
import { handleImageGenerationCore } from "../../open-sse/handlers/imageGenerationCore.js";
import { handleTtsCore } from "../../open-sse/handlers/ttsCore.js";
import { handleSttCore } from "../../open-sse/handlers/sttCore.js";
import { handleVideoProxyCore } from "../../open-sse/handlers/videoCore.js";
import { handleFetchCore } from "../../open-sse/handlers/fetch/index.js";
import { handleSearchCore } from "../../open-sse/handlers/search/index.js";
import falAi from "../../open-sse/handlers/imageProviders/falAi.js";

const proxyOptions = {
  connectionProxyEnabled: true,
  connectionProxyUrl: "http://127.0.0.1:8080",
  strictProxy: true,
};

beforeEach(() => {
  proxyAwareFetch.mockReset();
});

describe("media lanes honor the connection proxy", () => {
  it("routes embeddings through proxyAwareFetch", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({
      object: "list",
      data: [{ object: "embedding", index: 0, embedding: [0.1] }],
      usage: { prompt_tokens: 1, total_tokens: 1 },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const result = await handleEmbeddingsCore({
      body: { input: "hello" },
      modelInfo: { provider: "openai", model: "text-embedding-3-small" },
      credentials: { apiKey: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch.mock.calls[0][2]).toBe(proxyOptions);
  });

  it("routes TTS through proxyAwareFetch", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(new Uint8Array(256), {
      status: 200,
      headers: { "Content-Type": "audio/mpeg" },
    }));

    const result = await handleTtsCore({
      provider: "openai",
      model: "tts-1",
      input: "hello",
      credentials: { apiKey: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch.mock.calls[0][2]).toBe(proxyOptions);
  });

  it("routes STT through proxyAwareFetch", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({ text: "hello" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    const formData = new FormData();
    formData.set("model", "whisper-1");
    formData.set("file", new File([new Uint8Array([0, 1, 2])], "audio.wav", { type: "audio/wav" }));

    const result = await handleSttCore({
      provider: "openai",
      model: "whisper-1",
      formData,
      credentials: { apiKey: "test" },
      sttConfig: { baseUrl: "https://api.openai.com/v1/audio/transcriptions", authType: "bearer", format: "openai" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch.mock.calls[0][2]).toBe(proxyOptions);
  });

  it("fetches the admin-configured internal search endpoint, which is the trust boundary", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    // providerConfig comes from the registry's searchConfig only — a request body
    // cannot steer it — so a loopback endpoint here means the operator pointed the
    // deployment at a self-hosted SearXNG, which is exactly what must work.
    const result = await handleSearchCore({
      body: { query: "hello" },
      provider: { id: "tavily" },
      providerConfig: {
        baseUrl: "http://127.0.0.1/search",
        authType: "bearer",
        searchTypes: ["web"],
        defaultMaxResults: 5,
        maxMaxResults: 20,
      },
      credentials: { apiKey: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it("still blocks a private redirect out of the trusted search endpoint", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(null, {
      status: 302,
      headers: { location: "http://169.254.169.254/latest/meta-data/" },
    }));

    const result = await handleSearchCore({
      body: { query: "hello" },
      provider: { id: "tavily" },
      providerConfig: {
        baseUrl: "http://127.0.0.1/search",
        authType: "bearer",
        searchTypes: ["web"],
        defaultMaxResults: 5,
        maxMaxResults: 20,
      },
      credentials: { apiKey: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(false);
    // The trusted hop was fetched; the private redirect target was never requested.
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
  });

  it("routes dedicated search calls through proxyAwareFetch", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    const result = await handleSearchCore({
      body: { query: "hello" },
      provider: { id: "tavily" },
      providerConfig: {
        baseUrl: "https://93.184.216.34/search",
        authType: "bearer",
        searchTypes: ["web"],
        defaultMaxResults: 5,
        maxMaxResults: 20,
      },
      credentials: { apiKey: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch.mock.calls[0][2]).toBe(proxyOptions);
  });

  it("routes web-fetch provider calls through proxyAwareFetch", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({
      data: { markdown: "hello", metadata: { title: "Example" } },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const result = await handleFetchCore({
      url: "https://example.com",
      provider: "firecrawl",
      providerConfig: { formats: ["markdown"], timeoutMs: 1000 },
      credentials: { apiKey: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch.mock.calls[0][2]).toBe(proxyOptions);
  });

  it("routes video job requests through proxyAwareFetch", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({ request_id: "job-1", status: "queued" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));

    const result = await handleVideoProxyCore({
      provider: "xai",
      action: "generations",
      rawBody: JSON.stringify({ prompt: "a cat" }),
      contentType: "application/json",
      credentials: { apiKey: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch.mock.calls[0][2]).toBe(proxyOptions);
  });

  it("routes MiniMax TTS through the injected proxy fetch", async () => {
    proxyAwareFetch.mockResolvedValue(new Response(JSON.stringify({
      base_resp: { status_code: 0 },
      data: { audio: "0011" },
      extra_info: { audio_format: "mp3" },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const result = await handleTtsCore({
      provider: "minimax",
      model: "speech-2.8-hd",
      input: "hello",
      credentials: { apiKey: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(1);
    expect(proxyAwareFetch.mock.calls[0][2]).toBe(proxyOptions);
  });

  it("routes every AssemblyAI upload, submit and poll through the proxy fetch", async () => {
    let call = 0;
    proxyAwareFetch.mockImplementation(async () => {
      call++;
      if (call === 1) return Response.json({ upload_url: "https://upload.example.test/audio" });
      if (call === 2) return Response.json({ id: "job-1" });
      return Response.json({ status: "completed", text: "hello" });
    });
    const formData = new FormData();
    formData.set("model", "universal");
    formData.set("file", new File([new Uint8Array([0, 1, 2])], "audio.wav", { type: "audio/wav" }));

    const result = await handleSttCore({
      provider: "assemblyai",
      model: "universal",
      formData,
      credentials: { apiKey: "test" },
      sttConfig: { baseUrl: "https://api.assemblyai.com/v2", authType: "bearer", format: "assemblyai" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(3);
    expect(proxyAwareFetch.mock.calls.every((call) => call[2] === proxyOptions)).toBe(true);
    expect(proxyAwareFetch.mock.calls.every((call) => call[1].signal instanceof AbortSignal)).toBe(true);
  });

  it("cancels async image polling before it opens a poll request", async () => {
    const controller = new AbortController();
    controller.abort(new Error("client cancelled"));
    await expect(falAi.parseResponse(Response.json({
      status_url: "https://queue.example.test/status",
      response_url: "https://queue.example.test/result",
    }), { headers: {}, proxyOptions, signal: controller.signal })).rejects.toThrow("client cancelled");
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("keeps the Codex image fallback on the proxy and releases the rejected response", async () => {
    const cancel = vi.fn(async () => {});
    const rejected = {
      ok: false,
      status: 400,
      body: { cancel },
      clone: () => ({ text: async () => JSON.stringify({ error: { message: "model is not supported when using Codex with a ChatGPT account" } }) }),
    };
    const sse = [
      'event: response.output_item.done\ndata: {"item":{"type":"image_generation_call","result":"aGVsbG8="}}\n\n',
      'event: response.completed\ndata: {"response":{"output":[]}}\n\n',
    ].join("");
    proxyAwareFetch
      .mockResolvedValueOnce(rejected)
      .mockResolvedValueOnce(new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } }));

    const result = await handleImageGenerationCore({
      body: { prompt: "a cat", model: "gpt-image-2", size: "1024x1024" },
      modelInfo: { provider: "codex", model: "gpt-image-2" },
      credentials: { accessToken: "test" },
      proxyOptions,
    });

    expect(result.success).toBe(true);
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
    expect(proxyAwareFetch.mock.calls.every((call) => call[2] === proxyOptions)).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
