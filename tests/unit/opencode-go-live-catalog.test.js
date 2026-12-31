import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
}));

vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));

import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { applyThinking } from "open-sse/translator/concerns/thinkingUnified.js";
import {
  clearLiveCapabilities,
  getLiveCapabilities,
  pruneLiveCapabilitiesAccounts,
  setLiveCapabilities,
} from "open-sse/providers/liveCapabilities.js";
import {
  clearOpencodeGoModelCache,
  resolveOpencodeGoModels,
} from "open-sse/services/opencodeGoModels.js";
import opencodeGoProvider from "open-sse/providers/registry/opencode-go.js";

const CATALOG_URL = "https://opencode.ai/inference/go/v1/models";
const CACHE_TTL_MS = 10 * 60 * 1000;

const ok = (payload) => ({ ok: true, status: 200, json: async () => payload });
const unauthorized = () => ({ ok: false, status: 401, json: async () => ({}) });

// Shape taken from the live response (2026-12-20): rows carry `type`, MIME
// `modalities.input`, `limit` and nested `capabilities.*.supported`.
const livePayload = {
  object: "list",
  data: [
    {
      id: "beam-contributor",
      name: "Beam Contributor",
      type: "chat",
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        reasoning: { supported: true, effort: ["low", "medium", "high", "xhigh", "max"] },
        tools: { supported: true },
        structured_output: true,
      },
      limit: { context: 1048576, output: 131072 },
    },
    {
      id: "glm-5.3-flash",
      name: "GLM-5.3-Flash",
      type: "chat",
      modalities: {
        input: ["text", "image/jpeg", "image/png", "audio/mpeg", "video/mp4", "application/pdf"],
        output: ["text"],
      },
      capabilities: { reasoning: { supported: true }, tools: { supported: true } },
      limit: { context: 1000000, output: 131072 },
    },
    {
      id: "jev-1.14",
      name: "Jev 1.14",
      type: "decision",
      modalities: { input: ["text", "image/png"], output: ["decision"] },
      capabilities: { reasoning: { supported: false }, tools: { supported: false } },
      limit: { context: 64000 },
    },
    {
      id: "text-embedding-3-small",
      name: "text-embedding-3-small",
      type: "embedding",
      modalities: { input: ["text"], output: ["embedding"] },
      limit: { context: 8192, output: 0 },
    },
    // Duplicate after trim, an unsupported item type and an empty id: all dropped.
    { id: "  beam-contributor  ", name: "Duplicate", type: "chat" },
    { id: "image-only", name: "Image Only", type: "image" },
    { id: "   ", name: "Blank", type: "chat" },
  ],
};

beforeEach(() => {
  mocks.fetch.mockReset();
  clearOpencodeGoModelCache();
  clearLiveCapabilities("opencode-go");
});

afterEach(() => {
  vi.restoreAllMocks();
  clearOpencodeGoModelCache();
  clearLiveCapabilities("opencode-go");
});

describe("opencode-go live model catalog", () => {
  it("maps the live limits, MIME modalities and kinds and publishes the overlay", async () => {
    mocks.fetch.mockResolvedValueOnce(ok(livePayload));
    const result = await resolveOpencodeGoModels({ id: "conn-1", apiKey: "go-key" });

    expect(CATALOG_URL).toBe(opencodeGoProvider.modelsFetcher.url);
    expect(mocks.fetch.mock.calls[0][0]).toBe(CATALOG_URL);
    expect(mocks.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer go-key");
    expect(mocks.fetch.mock.calls[0][2]).toBeNull();
    expect(result.models.map((m) => m.id)).toEqual(["beam-contributor", "glm-5.3-flash", "jev-1.14"]);
    expect(result.models[0]).toMatchObject({
      name: "Beam Contributor",
      kind: "llm",
      capabilities: {
        contextWindow: 1048576,
        maxOutput: 131072,
        vision: false,
        pdf: false,
        audioInput: false,
        videoInput: false,
        reasoning: true,
        tools: true,
        thinkingLevels: ["low", "medium", "high", "xhigh", "max"],
      },
    });
    expect(result.models[1].capabilities).toMatchObject({
      contextWindow: 1000000,
      maxOutput: 131072,
      vision: true,
      pdf: true,
      audioInput: true,
      videoInput: true,
    });
    expect(result.models[2]).toMatchObject({
      kind: "systemone",
      capabilities: {
        contextWindow: 64000,
        vision: true,
        pdf: false,
        audioInput: false,
        videoInput: false,
        reasoning: false,
        tools: false,
      },
    });
    expect(result.models[2].capabilities).not.toHaveProperty("maxOutput");
    // Embedding rows have no transport on this provider and never enter the lists.
    expect(result.models.some((m) => m.id === "text-embedding-3-small")).toBe(false);

    // Routing sees the same live truth as the catalog listing, for both the
    // provider id and its wire alias.
    for (const provider of ["opencode-go", "ocg"]) {
      expect(getCapabilitiesForModel(provider, "beam-contributor")).toMatchObject({
        contextWindow: 1048576,
        maxOutput: 131072,
        vision: false,
        reasoning: true,
        tools: true,
      });
      expect(getCapabilitiesForModel(provider, "jev-1.14")).toMatchObject({
        contextWindow: 64000,
        reasoning: false,
        tools: false,
      });
    }
    expect(getLiveCapabilities("opencode-go", "jev-1.14")).toMatchObject({ contextWindow: 64000 });
    expect(getLiveCapabilities("opencode-go", "text-embedding-3-small")).toBeNull();
  });

  it("publishes live reasoning effort levels and clamps unsupported OpenAI efforts", async () => {
    mocks.fetch.mockResolvedValueOnce(ok({
      data: [
        {
          id: "gpt-5.6-luna",
          name: "GPT-5.6 Luna",
          type: "chat",
          modalities: { input: ["text", "image/png"] },
          capabilities: {
            reasoning: { supported: true, effort: ["none", "low", "medium", "high", "xhigh", "max"] },
            tools: { supported: true },
          },
          limit: { context: 1050000, output: 128000 },
        },
        {
          id: "qwen4-max",
          name: "Qwen4 Max",
          type: "chat",
          modalities: { input: ["text"] },
          capabilities: {
            reasoning: { supported: true, effort: ["low", "high", "xhigh"], toggle: true },
            tools: { supported: true },
          },
          limit: { context: 1000000, output: 262144 },
        },
        {
          id: "minimax-m3.1-flash",
          name: "MiniMax M3.1 Flash",
          type: "chat",
          modalities: { input: ["text"] },
          capabilities: {
            reasoning: { supported: true, effort: ["low", "medium", "high", "xhigh", "max"] },
            tools: { supported: true },
          },
          limit: { context: 1000000, output: 524288 },
        },
      ],
    }));
    await resolveOpencodeGoModels({ apiKey: "levels-key" });

    expect(getThinkingLevels("opencode-go", "gpt-5.6-luna")).toEqual([
      "none", "low", "medium", "high", "xhigh", "max",
    ]);
    // toggle:true exposes "none" ahead of the catalog's explicit effort list.
    expect(getThinkingLevels("ocg", "qwen4-max")).toEqual(["none", "low", "high", "xhigh"]);
    expect(getThinkingLevels("opencode-go", "minimax-m3.1-flash")).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
    const minimaxBody = applyThinking("openai", "minimax-m3.1-flash", {
      model: "minimax-m3.1-flash",
      reasoning_effort: "high",
      max_tokens: 100,
    }, "opencode-go");
    expect(minimaxBody).toMatchObject({
      thinking: { type: "adaptive" },
      reasoning_effort: "high",
      reasoning_split: true,
    });

    // Live catalog says gpt-5.6-luna rejects "minimal" (400 live) but accepts "max".
    const clamped = applyThinking("openai-responses", "gpt-5.6-luna", {
      model: "gpt-5.6-luna",
      reasoning_effort: "minimal",
    }, "opencode-go");
    expect(clamped.reasoning).toEqual({ effort: "low", summary: "auto" });

    const keptMax = applyThinking("openai-responses", "gpt-5.6-luna", {
      model: "gpt-5.6-luna",
      reasoning_effort: "max",
    }, "opencode-go");
    expect(keptMax.reasoning).toEqual({ effort: "max", summary: "auto" });

    // Qwen rejects max_completion_tokens <= thinking_budget; clamp below the cap.
    // opencode-go's curated qwen4-max now rides the Anthropic /messages lane
    // (claude-adaptive), so exercise the qwen chat-lane clamp on the provider that
    // still publishes the qwen thinkingFormat for this id.
    const qwenBody = applyThinking("openai", "qwen4-max", {
      model: "qwen4-max",
      reasoning_effort: "high",
      max_tokens: 1024,
    }, "qwencloud");
    expect(qwenBody).toMatchObject({
      enable_thinking: true,
      thinking_budget: 1023,
      max_tokens: 1024,
    });
  });

  it("does not publish rows without capabilities and never leaks the row id as a capability", async () => {
    mocks.fetch.mockResolvedValueOnce(ok({
      data: [{ id: "bare-model", name: "Bare Model", type: "chat" }],
    }));
    const result = await resolveOpencodeGoModels({ apiKey: "bare-key" });

    expect(result.models).toEqual([{ id: "bare-model", name: "Bare Model", kind: "llm" }]);
    expect(result.models[0]).not.toHaveProperty("capabilities");
    expect(getLiveCapabilities("opencode-go", "bare-model")).toBeNull();
    expect(getCapabilitiesForModel("opencode-go", "bare-model")).not.toHaveProperty("id");
  });

  it("clears stale overlay rows when a refreshed catalog row has no capabilities", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    mocks.fetch.mockResolvedValueOnce(ok({
      data: [{
        id: "stale-model",
        type: "chat",
        limit: { context: 123456, output: 4321 },
      }],
    }));
    await resolveOpencodeGoModels({ apiKey: "stale-key" }, { now });
    expect(getCapabilitiesForModel("opencode-go", "stale-model")).toMatchObject({ contextWindow: 123456 });

    clock += CACHE_TTL_MS + 1;
    mocks.fetch.mockResolvedValueOnce(ok({
      data: [{ id: "stale-model", type: "chat" }],
    }));
    await resolveOpencodeGoModels({ apiKey: "stale-key" }, { now });
    expect(getLiveCapabilities("opencode-go", "stale-model")).toBeNull();
    expect(getCapabilitiesForModel("opencode-go", "stale-model")).not.toHaveProperty("id");
  });

  it("ignores non-positive limits and accepts models-wrapper and top-level array payloads", async () => {
    mocks.fetch.mockResolvedValueOnce(ok({
      models: [{ id: "zero-limit", name: "Zero", type: "chat", limit: { context: 0, output: -5 } }],
    }));
    const wrapped = await resolveOpencodeGoModels({ apiKey: "wrapper-key" });
    expect(wrapped.models).toEqual([{ id: "zero-limit", name: "Zero", kind: "llm" }]);

    mocks.fetch.mockResolvedValueOnce(ok([
      { id: "array-model", type: "chat", limit: { context: 4096, output: 1024 } },
    ]));
    const array = await resolveOpencodeGoModels({ apiKey: "array-key" });
    expect(array.models).toEqual([{
      id: "array-model",
      name: "array-model",
      kind: "llm",
      capabilities: { contextWindow: 4096, maxOutput: 1024 },
    }]);
    expect(getCapabilitiesForModel("opencode-go", "array-model")).toMatchObject({
      contextWindow: 4096,
      maxOutput: 1024,
    });
  });

  it("returns null without a credential and maps every upstream failure to null", async () => {
    expect(await resolveOpencodeGoModels({})).toBeNull();
    expect(await resolveOpencodeGoModels({ apiKey: "   " })).toBeNull();
    expect(mocks.fetch).not.toHaveBeenCalled();

    mocks.fetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    expect(await resolveOpencodeGoModels({ apiKey: "server-error" })).toBeNull();

    mocks.fetch.mockResolvedValueOnce(unauthorized());
    expect(await resolveOpencodeGoModels({ accessToken: "expired-no-refresh" })).toBeNull();

    mocks.fetch.mockResolvedValueOnce(ok({ data: [] }));
    expect(await resolveOpencodeGoModels({ apiKey: "empty-catalog" })).toBeNull();

    mocks.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } });
    expect(await resolveOpencodeGoModels({ apiKey: "bad-json" })).toBeNull();

    mocks.fetch.mockRejectedValueOnce(new Error("network down"));
    expect(await resolveOpencodeGoModels({ apiKey: "offline" })).toBeNull();
  });

  it("refreshes an expired OAuth token once, persists it and retries with the fresh token", async () => {
    const conn = { id: "conn-oauth", accessToken: "expired-token", refreshToken: "old-refresh" };
    const refreshAccessToken = vi.fn().mockResolvedValue({
      accessToken: "fresh-token",
      refreshToken: "rotated-refresh",
      expiresIn: 3600,
      providerSpecificData: { orgId: "org-1" },
    });
    const onCredentialsRefreshed = vi.fn(async (refreshed) => {
      conn.accessToken = refreshed.accessToken;
      conn.refreshToken = refreshed.refreshToken;
      conn.providerSpecificData = { ...(conn.providerSpecificData || {}), ...(refreshed.providerSpecificData || {}) };
    });
    mocks.fetch
      .mockResolvedValueOnce(unauthorized())
      .mockResolvedValueOnce(ok(livePayload));

    const result = await resolveOpencodeGoModels(conn, { refreshAccessToken, onCredentialsRefreshed });

    expect(result.models.map((m) => m.id)).toEqual(["beam-contributor", "glm-5.3-flash", "jev-1.14"]);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(refreshAccessToken).toHaveBeenCalledWith("old-refresh");
    expect(onCredentialsRefreshed).toHaveBeenCalledWith(expect.objectContaining({
      accessToken: "fresh-token",
      refreshToken: "rotated-refresh",
    }));
    expect(mocks.fetch.mock.calls[0][1].headers.Authorization).toBe("Bearer expired-token");
    expect(mocks.fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer fresh-token");
    expect(getCapabilitiesForModel("opencode-go", "beam-contributor")).toMatchObject({
      contextWindow: 1048576,
      reasoning: true,
    });

    // The refreshed catalog is cached under the rotated token.
    await resolveOpencodeGoModels(conn, { refreshAccessToken, onCredentialsRefreshed });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
  });

  it("surfaces a rejected refresh as null without retrying the catalog", async () => {
    const conn = { id: "conn-invalid", accessToken: "expired", refreshToken: "dead-refresh" };
    const refreshAccessToken = vi.fn().mockResolvedValue({ error: "invalid_grant" });
    const onCredentialsRefreshed = vi.fn();
    mocks.fetch.mockResolvedValueOnce(unauthorized());

    expect(await resolveOpencodeGoModels(conn, { refreshAccessToken, onCredentialsRefreshed })).toBeNull();
    expect(refreshAccessToken).toHaveBeenCalledWith("dead-refresh");
    expect(onCredentialsRefreshed).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("caches successful catalogs per credential, honors the TTL and forceRefresh", async () => {
    let clock = 5_000_000;
    const now = () => clock;
    mocks.fetch.mockImplementation(async () => ok(livePayload));

    const first = await resolveOpencodeGoModels({ apiKey: "cache-token" }, { now });
    expect(first.models).toHaveLength(3);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    clock += 60_000;
    await resolveOpencodeGoModels({ apiKey: "cache-token" }, { now });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    await resolveOpencodeGoModels({ apiKey: "cache-token" }, { now, forceRefresh: true });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);

    clock += CACHE_TTL_MS + 1;
    await resolveOpencodeGoModels({ apiKey: "cache-token" }, { now });
    expect(mocks.fetch).toHaveBeenCalledTimes(3);

    await resolveOpencodeGoModels({ apiKey: "other-token" }, { now });
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
  });

  it("shares one in-flight fetch between concurrent polls", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    mocks.fetch.mockReturnValueOnce(gate);

    const p1 = resolveOpencodeGoModels({ apiKey: "shared-token" });
    const p2 = resolveOpencodeGoModels({ apiKey: "shared-token" });
    release(ok(livePayload));
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(r1.models.map((m) => m.id)).toEqual(r2.models.map((m) => m.id));
    expect(r1.models.map((m) => m.id)).toEqual(["beam-contributor", "glm-5.3-flash", "jev-1.14"]);
  });

  it("threads the resolved proxy options into proxyAwareFetch", async () => {
    const proxyOptions = {
      connectionProxyEnabled: true,
      connectionProxyUrl: "socks5://127.0.0.1:9050",
      connectionNoProxy: "",
      strictProxy: true,
    };
    mocks.fetch.mockResolvedValueOnce(ok(livePayload));

    await resolveOpencodeGoModels({ apiKey: "proxy-token" }, { proxyOptions, timeoutMs: 4321 });

    expect(mocks.fetch).toHaveBeenCalledWith(
      CATALOG_URL,
      expect.objectContaining({
        headers: { Authorization: "Bearer proxy-token", Accept: "application/json" },
        signal: expect.any(AbortSignal),
      }),
      proxyOptions,
    );
  });

  it("intersects live thinking levels across observed accounts", () => {
    setLiveCapabilities("opencode-go", [{
      id: "m",
      capabilities: { thinkingLevels: ["low", "high", "max"] },
    }], { accountId: "a" });
    setLiveCapabilities("opencode-go", [{
      id: "m",
      capabilities: { thinkingLevels: ["high", "max", "xhigh"] },
    }], { accountId: "b" });
    expect(getLiveCapabilities("opencode-go", "m")).toEqual({
      thinkingLevels: ["high", "max"],
    });
  });

  it("prunes vanished accounts from the account-scoped overlay", async () => {
    setLiveCapabilities("opencode-go", [{ id: "shared", capabilities: { contextWindow: 10 } }], { accountId: "gone" });
    setLiveCapabilities("opencode-go", [{ id: "shared", capabilities: { contextWindow: 10 } }], { accountId: "gone-2" });
    setLiveCapabilities("opencode-go", [{ id: "shared", capabilities: { contextWindow: 10 } }], { accountId: "current" });
    expect(getLiveCapabilities("opencode-go", "shared")).toMatchObject({ contextWindow: 10 });

    // A deleted connection's rows keep narrowing the intersection until pruned.
    setLiveCapabilities("opencode-go", [
      { id: "shared", capabilities: { contextWindow: 10 } },
      { id: "only-current", capabilities: { contextWindow: 1048576 } },
    ], { accountId: "current" });
    expect(getLiveCapabilities("opencode-go", "only-current")).toBeNull();

    expect(pruneLiveCapabilitiesAccounts("opencode-go", new Set(["current"]))).toBe(true);
    expect(getLiveCapabilities("opencode-go", "only-current")).toMatchObject({ contextWindow: 1048576 });
    expect(getLiveCapabilities("opencode-go", "shared")).toMatchObject({ contextWindow: 10 });
    expect(pruneLiveCapabilitiesAccounts("opencode-go", new Set(["current"]))).toBe(false);
  });
});
