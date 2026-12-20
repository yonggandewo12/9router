import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connections: [],
  proxyFetch: vi.fn(),
  refreshOpencode: vi.fn(),
  updateCredentials: vi.fn(),
}));

vi.mock("@/models", () => ({
  getModelAliases: async () => ({}),
  setModelAlias: vi.fn(),
  getCustomModels: async () => [],
  getProviderConnections: async () => mocks.connections,
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => ({ connectionProxyEnabled: false, connectionProxyUrl: "" }),
}));
vi.mock("@/sse/services/tokenRefresh", () => ({
  updateProviderCredentials: mocks.updateCredentials,
}));
vi.mock("open-sse/services/tokenRefresh/providers.js", () => ({
  refreshOpencodeToken: mocks.refreshOpencode,
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: mocks.proxyFetch,
}));

import { GET } from "@/app/api/models/route.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { clearLiveCapabilities } from "open-sse/providers/liveCapabilities.js";
import { clearOpencodeGoModelCache } from "open-sse/services/opencodeGoModels.js";
import { __resetCatalogBackoffForTest } from "open-sse/services/catalogBackoff.js";

const livePayload = {
  object: "list",
  data: [
    {
      id: "iceman-contributor-free",
      name: "Iceman Contributor Free",
      type: "chat",
      modalities: { input: ["text"], output: ["text"] },
      capabilities: { reasoning: { supported: true }, tools: { supported: true } },
      limit: { context: 1048576, output: 131072 },
    },
    {
      id: "subq-savant-1.4-free",
      name: "SubQ Savant 1.4 Free",
      type: "chat",
      modalities: { input: ["text", "image/png"], output: ["text"] },
      capabilities: { reasoning: { supported: true }, tools: { supported: true } },
      limit: { context: 4194304, output: 4194304 },
    },
    {
      id: "jev-1.14",
      name: "Jev 1.14",
      type: "decision",
      modalities: { input: ["text", "image/png"], output: ["decision"] },
      capabilities: { reasoning: { supported: false }, tools: { supported: false } },
      limit: { context: 64000 },
    },
  ],
};

const ok = (payload) => ({ ok: true, status: 200, json: async () => payload });

beforeEach(() => {
  mocks.proxyFetch.mockReset();
  mocks.refreshOpencode.mockReset();
  mocks.updateCredentials.mockReset();
  mocks.connections = [];
  clearOpencodeGoModelCache();
  clearLiveCapabilities("opencode-go");
  __resetCatalogBackoffForTest();
});

afterEach(() => {
  clearOpencodeGoModelCache();
  clearLiveCapabilities("opencode-go");
});

describe("/api/models — OpenCode Go live catalog", () => {
  it("lists live-only models with live caps and replaces the static opencode-go rows", async () => {
    mocks.connections = [{
      id: "ocg-models-1",
      provider: "opencode-go",
      isActive: true,
      apiKey: "go-key",
      providerSpecificData: {},
    }];
    mocks.proxyFetch.mockResolvedValueOnce(ok(livePayload));

    const response = await GET();
    expect(response.status).toBe(200);
    const { models } = await response.json();

    const iceman = models.find((m) => m.fullModel === "opencode-go/iceman-contributor-free");
    expect(iceman).toMatchObject({
      routedModel: "ocg/iceman-contributor-free",
      name: "Iceman Contributor Free",
      caps: {
        contextWindow: 1048576,
        maxOutput: 131072,
        vision: false,
        reasoning: true,
      },
    });
    const subq = models.find((m) => m.fullModel === "opencode-go/subq-savant-1.4-free");
    expect(subq).toMatchObject({
      routedModel: "ocg/subq-savant-1.4-free",
      caps: {
        contextWindow: 4194304,
        maxOutput: 4194304,
        vision: true,
        reasoning: true,
      },
    });

    // Live catalog is the entitlement truth: retired static ids are gone and
    // no duplicate opencode-go row remains.
    expect(models.some((m) => m.fullModel === "opencode-go/glm-5.2")).toBe(false);
    expect(models.filter((m) => m.provider === "opencode-go")).toHaveLength(3);
    // Other providers stay in the list.
    expect(models.some((m) => m.provider !== "opencode-go")).toBe(true);

    // The same fetch populated the server-side capability overlay used by routing.
    expect(getCapabilitiesForModel("opencode-go", "subq-savant-1.4-free")).toMatchObject({
      contextWindow: 4194304,
      maxOutput: 4194304,
      reasoning: true,
    });
    expect(getCapabilitiesForModel("ocg", "iceman-contributor-free")).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 131072,
    });
  });

  it("falls back to static opencode-go rows on failure and backs the connection off", async () => {
    mocks.connections = [{
      id: "ocg-models-fail",
      provider: "opencode-go",
      isActive: true,
      apiKey: "bad-key",
      providerSpecificData: {},
    }];
    mocks.proxyFetch.mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });

    const first = await (await GET()).json();
    expect(first.models.some((m) => m.fullModel === "opencode-go/glm-5.3")).toBe(true);
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(1);

    const second = await (await GET()).json();
    expect(second.models.some((m) => m.fullModel === "opencode-go/glm-5.3")).toBe(true);
    expect(mocks.proxyFetch).toHaveBeenCalledTimes(1);
  });
});
