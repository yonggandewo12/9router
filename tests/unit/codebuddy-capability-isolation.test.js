import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearCodeBuddyCatalogCache,
  resolveCodeBuddyModels,
} from "../../open-sse/services/codebuddyModels.js";
import {
  clearLiveCapabilities,
  getLiveCapabilities,
  setLiveCapabilities,
} from "../../open-sse/providers/liveCapabilities.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getThinkingLevels } from "../../open-sse/providers/thinkingLevels.js";
import REGISTRY from "../../open-sse/providers/registry/index.js";
import { applyThinking } from "../../open-sse/translator/concerns/thinkingUnified.js";

const row = (id, extra = {}) => ({
  id,
  name: id,
  supportsReasoning: true,
  supportsImages: false,
  supportsToolCall: true,
  maxInputTokens: 200000,
  maxOutputTokens: 32000,
  ...extra,
});
const config = (models) => ({
  ok: true,
  status: 200,
  json: async () => ({ data: { models, agents: [] } }),
  text: async () => "",
});
const answer = () => ({
  ok: true,
  status: 200,
  text: async () => `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`,
});

beforeEach(() => {
  clearCodeBuddyCatalogCache();
  clearLiveCapabilities();
});
afterEach(() => {
  clearCodeBuddyCatalogCache();
  clearLiveCapabilities();
  vi.useRealTimers();
});

describe("account-scoped capability overlay", () => {
  it("never lets one account overwrite conflicting fields from another", async () => {
    await resolveCodeBuddyModels({
      providerId: "codebuddy-cn",
      accessToken: "account-a",
      fetchFn: async (url) => url.endsWith("/v3/config")
        ? config([row("glm-5.3", { maxOutputTokens: 8192 })])
        : answer(),
    });
    await resolveCodeBuddyModels({
      providerId: "codebuddy-cn",
      accessToken: "account-b",
      fetchFn: async (url) => url.endsWith("/v3/config")
        ? config([row("glm-5.3", { maxOutputTokens: 64000 })])
        : answer(),
    });
    const caps = getCapabilitiesForModel("codebuddy-cn", "glm-5.3");
    expect(caps.maxOutput).toBe(8192);
    // Account-independent facts still merge.
    expect(caps.reasoning).toBe(true);
    expect(caps.tools).toBe(true);
  });

  it("replaces the same connection's capabilities after its token rotates", async () => {
    await resolveCodeBuddyModels({
      providerId: "codebuddy-cn",
      accessToken: "account-a-old",
      accountId: "connection-1",
      fetchFn: async (url) => url.endsWith("/v3/config")
        ? config([row("glm-5.3", { maxOutputTokens: 8192 })])
        : answer(),
    });
    await resolveCodeBuddyModels({
      providerId: "codebuddy-cn",
      accessToken: "account-a-new",
      accountId: "connection-1",
      fetchFn: async (url) => url.endsWith("/v3/config")
        ? config([row("glm-5.3", { maxOutputTokens: 64000 })])
        : answer(),
    });
    expect(getLiveCapabilities("codebuddy-cn", "glm-5.3")).toMatchObject({ maxOutput: 64000 });
  });

  it("publishes conservative limits and false capabilities instead of reviving static values", () => {
    setLiveCapabilities("merge-test", [{
      id: "m",
      capabilities: { contextWindow: 8192, maxOutput: 64000, reasoning: true, tools: true, thinkingFormat: "openai" },
    }], { accountId: "a" });
    setLiveCapabilities("merge-test", [{
      id: "m",
      capabilities: { contextWindow: 64000, maxOutput: 8192, reasoning: false, tools: false, thinkingFormat: "claude" },
    }], { accountId: "b" });

    expect(getLiveCapabilities("merge-test", "m")).toEqual({
      contextWindow: 8192,
      maxOutput: 8192,
      reasoning: false,
      tools: false,
    });
  });

  it("does not advertise an account-only model to other accounts", () => {
    setLiveCapabilities("codebuddy-cn", [{ id: "only-a", capabilities: { maxOutput: 10 } }], { accountId: "a" });
    setLiveCapabilities("codebuddy-cn", [{ id: "only-b", capabilities: { maxOutput: 20 } }], { accountId: "b" });
    expect(getLiveCapabilities("codebuddy-cn", "only-a")).toBeNull();
    expect(getLiveCapabilities("codebuddy-cn", "only-b")).toBeNull();

    setLiveCapabilities("codebuddy-cn", [{ id: "only-a", capabilities: { maxOutput: 10 } }], { accountId: "b" });
    expect(getLiveCapabilities("codebuddy-cn", "only-a")).toMatchObject({ maxOutput: 10 });
    expect(getLiveCapabilities("codebuddy-cn", "only-b")).toBeNull();
  });

  it("supports legacy provider-wide replacement", () => {
    setLiveCapabilities("legacy", [{ id: "m", capabilities: { maxOutput: 10 } }]);
    setLiveCapabilities("legacy", [{ id: "n", capabilities: { maxOutput: 20 } }]);
    expect(getCapabilitiesForModel("legacy", "m").maxOutput).not.toBe(10);
    expect(getCapabilitiesForModel("legacy", "n").maxOutput).toBe(20);
  });
});

describe("CodeBuddy verification generations", () => {
  it("does not let an older background probe overwrite a newer forced result", async () => {
    const oldChat = [];
    const old = resolveCodeBuddyModels({
      providerId: "codebuddy-cn",
      accessToken: "generation-token",
      fetchFn: async (url, opts) => {
        if (url.endsWith("/v3/config")) return config([row("race-model")]);
        oldChat.push(JSON.parse(opts.body).model);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { ok: false, status: 400, text: async () => `data: ${JSON.stringify({ code: "11102" })}` };
      },
    });
    await old;
    const fresh = await resolveCodeBuddyModels({
      providerId: "codebuddy-cn",
      accessToken: "generation-token",
      forceRefresh: true,
      fetchFn: async (url, opts) => {
        if (url.endsWith("/v3/config")) return config([row("race-model")]);
        JSON.parse(opts.body);
        return answer();
      },
    });
    expect(fresh.models.map((m) => m.id)).toContain("race-model");
    await new Promise((resolve) => setTimeout(resolve, 50));
    const after = await resolveCodeBuddyModels({
      providerId: "codebuddy-cn",
      accessToken: "generation-token",
      fetchFn: async () => { throw new Error("cached read expected"); },
    });
    expect(after.models.map((m) => m.id)).toContain("race-model");
    expect(oldChat.length).toBeGreaterThan(0);
  });
});

describe("CodeBuddy intl reasoning transport", () => {
  it("resolves glm-5.1 as OpenAI reasoning rather than z.ai on/off", () => {
    expect(getCapabilitiesForModel("codebuddy-intl", "glm-5.1")).toMatchObject({
      reasoning: true,
      thinkingFormat: "openai",
      thinkingRequired: true,
    });
    expect(getThinkingLevels("codebuddy-intl", "glm-5.1")).toEqual([
      "none", "minimal", "low", "medium", "high", "xhigh",
    ]);
  });

  it("uses the OpenAI reasoning wire for every published intl model", () => {
    const intl = REGISTRY.find((entry) => entry.id === "codebuddy-intl");
    for (const model of intl.models) {
      expect(getCapabilitiesForModel("codebuddy-intl", model.id).thinkingFormat, model.id).toBe("openai");
    }
  });

  it("emits reasoning_effort and keeps transport-specific levels", () => {
    const out = applyThinking("openai", "glm-5.1", { model: "glm-5.1", messages: [], reasoning_effort: "high" }, "codebuddy-intl");
    expect(out.reasoning_effort).toBe("high");
    expect(out.thinking).toBeUndefined();
    expect(getThinkingLevels("codebuddy-intl", "deepseek-v4.1-flash")).toEqual(["low", "high", "max"]);
  });
});
