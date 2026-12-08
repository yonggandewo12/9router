import { describe, expect, it, vi } from "vitest";
import { setCatalogSource } from "../../open-sse/providers/capabilities.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getCombos: vi.fn(),
  getCustomModels: vi.fn(async () => []),
  getModelAliases: vi.fn(async () => ({})),
}));

vi.mock("@/lib/localDb", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({
  getDisabledModels: vi.fn(async () => ({})),
}));

const { buildModelsList } = await import("../../src/app/api/v1/models/route.js");

const syncedLimits = { contextWindow: 180000, maxOutput: 16000 };

async function modelsWithCombo(providerId, modelId, combos) {
  db.getProviderConnections.mockResolvedValue([{
    id: 1,
    provider: providerId,
    isActive: true,
    providerSpecificData: { enabledModels: [modelId] },
  }]);
  db.getCombos.mockResolvedValue(combos);
  setCatalogSource({
    getModalities: () => null,
    getLimits: (provider, model) =>
      provider === providerId && model === modelId ? syncedLimits : null,
  });
  try {
    return await buildModelsList(["llm"], { skipDynamicFetch: true });
  } finally {
    setCatalogSource(null);
  }
}

describe("/v1/models combo limits", () => {
  it("uses the catalog gateway prefix for custom connection models", async () => {
    const modelId = "glm-5-3-flash";
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "openai-compatible-custom-node",
      isActive: true,
      providerSpecificData: { prefix: "kenari", enabledModels: [modelId] },
    }]);
    db.getCombos.mockResolvedValue([]);
    setCatalogSource({
      getModalities: () => null,
      getLimits: (provider, model) => provider === "kenari" && model === modelId ? syncedLimits : null,
    });
    try {
      const models = await buildModelsList(["llm"]);
      expect(models.find((model) => model.id === `kenari/${modelId}`)).toMatchObject({
        context_length: 180000, max_completion_tokens: 16000,
      });
    } finally {
      setCatalogSource(null);
    }
  });

  it.each([
    ["ocg", "opencode-go", "mimo-v2.5"],
    ["xmtp", "xiaomi-tokenplan", "mimo-v2.5"],
    ["ps", "poolside", "custom-model"],
    ["ds", "deepseek", "deepseek-chat"],
  ])("uses the real provider for a %s UI-alias seat", async (uiAlias, providerId, modelId) => {
    const combo = { name: "ui-alias-combo", models: [`${uiAlias}/${modelId}`] };
    const models = await modelsWithCombo(providerId, modelId, [combo]);
    const published = models.find((model) => model.id === combo.name);

    expect(published).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("carries provider-scoped limits through a nested combo", async () => {
    const models = await modelsWithCombo("opencode-go", "mimo-v2.5", [
      { name: "inner-combo", models: ["ocg/mimo-v2.5"] },
      { name: "outer-combo", models: ["inner-combo"] },
    ]);
    const outer = models.find((model) => model.id === "outer-combo");

    expect(outer).toMatchObject({
      context_length: 180000,
      max_completion_tokens: 16000,
      capabilities: { contextWindow: 180000, maxOutput: 16000 },
    });
  });

  it("publishes Devin CLI's 200k limit for a devin combo seat", async () => {
    const models = await modelsWithCombo("devin-cli", "gpt-5.5-high", [
      { name: "devin-combo", models: ["devin/gpt-5.5-high"] },
    ]);
    const combo = models.find((model) => model.id === "devin-combo");

    expect(combo).toMatchObject({
      context_length: 200000,
      capabilities: { contextWindow: 200000 },
    });
  });
});

// /v1/models used to read an empty serviceKinds as "LLM", so a parked provider
// (perplexity-web) kept advertising a catalog the picker had already hidden.
// Both now go through providerSupportsKind().
describe("/v1/models provider kind rule", () => {
  it("skips live catalogs when dynamic fetch is disabled", async () => {
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: "opencode",
      isActive: true,
      providerSpecificData: {},
    }]);
    db.getCombos.mockResolvedValue([]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected live catalog fetch"));
    try {
      await buildModelsList(["llm"], { skipDynamicFetch: true });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  const listFor = async (providerId, kindFilter) => {
    db.getProviderConnections.mockResolvedValue([{
      id: 1,
      provider: providerId,
      isActive: true,
      providerSpecificData: {},
    }]);
    db.getCombos.mockResolvedValue([]);
    return (await buildModelsList(kindFilter, { skipDynamicFetch: true })).map((model) => model.id);
  };

  it("lists a parked provider's catalog nowhere (serviceKinds: [])", async () => {
    const ids = await listFor("perplexity-web", ["llm"]);
    expect(ids.filter((id) => id.includes("pplx-"))).toEqual([]);
  });

  it("keeps a media-only provider out of the LLM list but in its own kind", async () => {
    const llm = await listFor("muse-web", ["llm"]);
    expect(llm.filter((id) => id.startsWith("muse-web/"))).toEqual([]);
    const image = await listFor("muse-web", ["image"]);
    expect(image).toContain("muse-web/muse-image");
  });

  it("still lists a normal web provider's chat models", async () => {
    const ids = await listFor("deepseek-web", ["llm"]);
    expect(ids).toContain("deepseek-web/deepseek-v4-pro");
  });
});
