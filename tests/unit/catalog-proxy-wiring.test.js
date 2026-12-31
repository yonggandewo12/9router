import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  connections: [],
  connection: null,
  combos: [],
  proxy: {
    connectionProxyEnabled: true,
    connectionProxyUrl: "socks5://127.0.0.1:9050",
    connectionNoProxy: "",
    strictProxy: true,
  },
  codebuddy: vi.fn(),
  qoder: vi.fn(),
  cursor: vi.fn(),
  kiro: vi.fn(),
  commandcode: vi.fn(),
  opencodeGo: vi.fn(),
  proxyFetch: vi.fn(),
  refreshCn: vi.fn(),
  refreshIntl: vi.fn(),
  refreshOpencode: vi.fn(),
  updateCredentials: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => mocks.connections,
  getCombos: async () => mocks.combos,
  createCombo: vi.fn(),
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/models", () => ({ getProviderConnectionById: async () => mocks.connection }));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: async () => mocks.proxy,
}));
vi.mock("@/sse/services/tokenRefresh", () => ({
  updateProviderCredentials: mocks.updateCredentials,
}));
vi.mock("open-sse/services/tokenRefresh/providers.js", () => ({
  refreshCodebuddyToken: mocks.refreshCn,
  refreshCodebuddyIntlToken: mocks.refreshIntl,
  refreshOpencodeToken: mocks.refreshOpencode,
}));
vi.mock("open-sse/services/opencodeGoModels.js", () => ({
  resolveOpencodeGoModels: mocks.opencodeGo,
}));
vi.mock("open-sse/services/codebuddyModels.js", () => ({
  resolveCodeBuddyModels: mocks.codebuddy,
  // The metadata source hook installed by the route calls this on every lookup;
  // a null result keeps the static capability table in these wiring tests.
  getCodeBuddyModelMetadata: () => null,
  clearCodeBuddyModelCache: () => {},
}));
vi.mock("open-sse/services/qoderModels.js", () => ({
  resolveQoderModels: mocks.qoder,
  routableQoderModels: (catalog) => catalog?.models || [],
}));
vi.mock("open-sse/services/commandcodeModels.js", () => ({
  resolveCommandCodeModels: mocks.commandcode,
}));
vi.mock("open-sse/services/cursorModels.js", () => ({
  resolveCursorModels: mocks.cursor,
}));
vi.mock("open-sse/services/kiroModels.js", () => ({
  resolveKiroModels: mocks.kiro,
}));
vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: mocks.proxyFetch,
}));

import { buildModelsList } from "@/app/api/v1/models/route.js";
import { GET } from "@/app/api/providers/[id]/models/route.js";
import { GET as getComboPresets } from "@/app/api/combos/presets/route.js";
import { __resetCatalogBackoffForTest } from "open-sse/services/catalogBackoff.js";
import { clearLiveCapabilities, setLiveCapabilities } from "open-sse/providers/liveCapabilities.js";

beforeEach(() => {
  vi.clearAllMocks();
  __resetCatalogBackoffForTest();
  clearLiveCapabilities();
  mocks.connections = [];
  mocks.connection = null;
  mocks.combos = [];
  mocks.proxyFetch.mockResolvedValue(Response.json({ ok: true }));
  mocks.commandcode.mockResolvedValue({ models: [] });
  mocks.cursor.mockResolvedValue({ models: [] });
  mocks.kiro.mockResolvedValue({ models: [] });
  mocks.opencodeGo.mockResolvedValue(null);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ models: [] })));
});

afterEach(() => vi.unstubAllGlobals());

describe("live catalog connection-proxy wiring", () => {
  it("threads the Qoder proxy through /v1/models", async () => {
    mocks.connections = [{
      id: "qoder-proxy-v1",
      provider: "qoder",
      isActive: true,
      accessToken: "jt-test",
      providerSpecificData: { userId: "u" },
    }];
    mocks.qoder.mockResolvedValue({ models: [{ id: "qmodel_latest", name: "Latest" }] });

    await buildModelsList(["llm"]);

    expect(mocks.qoder).toHaveBeenCalledTimes(1);
    expect(mocks.qoder.mock.calls[0][0].proxyOptions).toEqual(mocks.proxy);
  });

  it("threads the Cursor proxy through /v1/models", async () => {
    mocks.connections = [{
      id: "cursor-proxy-v1",
      provider: "cursor",
      isActive: true,
      accessToken: "cursor-test",
      providerSpecificData: { machineId: "machine" },
    }];
    mocks.cursor.mockResolvedValue({ models: [{ id: "sonnet", name: "Sonnet" }] });

    await buildModelsList(["llm"]);

    expect(mocks.cursor).toHaveBeenCalledTimes(1);
    expect(mocks.cursor.mock.calls[0][1]).toMatchObject({ proxyOptions: mocks.proxy });
  });

  it("threads the Kiro proxy through /v1/models", async () => {
    mocks.connections = [{
      id: "kiro-proxy-v1",
      provider: "kiro",
      isActive: true,
      accessToken: "kiro-test",
      providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/p" },
    }];
    mocks.kiro.mockResolvedValue({ models: [{ id: "auto", name: "Auto" }] });

    await buildModelsList(["llm"]);

    expect(mocks.kiro).toHaveBeenCalledTimes(1);
    expect(mocks.kiro.mock.calls[0][1]).toMatchObject({ proxyOptions: mocks.proxy });
  });

  it("threads the CodeBuddy proxy through catalog fetch and probes in /v1/models", async () => {
    mocks.connections = [{
      id: "codebuddy-proxy-v1",
      provider: "codebuddy-cn",
      isActive: true,
      accessToken: "cb-test",
    }];
    mocks.codebuddy.mockResolvedValue({ models: [{ id: "glm-5.3", name: "GLM 5.3" }] });

    await buildModelsList(["llm"]);

    const options = mocks.codebuddy.mock.calls[0][0];
    expect(typeof options.fetchFn).toBe("function");
    await options.fetchFn("https://copilot.tencent.com/v3/config", { method: "GET" });
    expect(mocks.proxyFetch).toHaveBeenCalledWith(
      "https://copilot.tencent.com/v3/config",
      { method: "GET" },
      mocks.proxy,
    );
  });

  it("refreshes an expired CodeBuddy token once in /v1/models", async () => {
    mocks.connections = [{
      id: "codebuddy-refresh-v1",
      provider: "codebuddy-intl",
      isActive: true,
      accessToken: "expired",
      refreshToken: "refresh",
    }];
    mocks.codebuddy
      .mockResolvedValueOnce({ models: [], warning: "codebuddy-intl catalog HTTP 401" })
      .mockResolvedValueOnce({ models: [{ id: "gpt-6-sol", name: "GPT-6 Sol" }] });
    mocks.refreshIntl.mockResolvedValue({ accessToken: "fresh", refreshToken: "rotated", expiresIn: 3600 });

    await buildModelsList(["llm"]);

    expect(mocks.refreshIntl).toHaveBeenCalledTimes(1);
    expect(mocks.updateCredentials).toHaveBeenCalledWith("codebuddy-refresh-v1", {
      accessToken: "fresh",
      refreshToken: "rotated",
      expiresIn: 3600,
    });
    expect(mocks.codebuddy.mock.calls[1][0].accessToken).toBe("fresh");
  });

  it("threads the OpenCode Go proxy, keeps live kinds and drops systemone rows from the LLM list", async () => {
    mocks.connections = [{
      id: "opencode-go-proxy-v1",
      provider: "opencode-go",
      isActive: true,
      apiKey: "go-test",
      providerSpecificData: {},
    }];
    mocks.opencodeGo.mockResolvedValue({
      models: [
        {
          id: "beam-contributor",
          name: "Beam Contributor",
          kind: "llm",
          capabilities: { contextWindow: 1048576, maxOutput: 131072, reasoning: true, tools: true },
        },
        {
          id: "jev-1.14",
          name: "Jev 1.14",
          kind: "systemone",
          capabilities: { contextWindow: 64000, reasoning: false, tools: false },
        },
      ],
    });

    const llmModels = await buildModelsList(["llm"]);

    expect(mocks.opencodeGo).toHaveBeenCalledTimes(1);
    expect(mocks.opencodeGo.mock.calls[0][1]).toMatchObject({ proxyOptions: mocks.proxy });
    expect(typeof mocks.opencodeGo.mock.calls[0][1].refreshAccessToken).toBe("function");
    expect(typeof mocks.opencodeGo.mock.calls[0][1].onCredentialsRefreshed).toBe("function");
    const beam = llmModels.find((m) => m.id.endsWith("/beam-contributor"));
    expect(beam).toMatchObject({
      context_length: 1048576,
      max_completion_tokens: 131072,
      capabilities: { contextWindow: 1048576, reasoning: true, tools: true },
    });
    expect(llmModels.some((m) => m.id.endsWith("/jev-1.14"))).toBe(false);

    const systemoneModels = await buildModelsList(["systemone"]);
    expect(systemoneModels.some((m) => m.id.endsWith("/jev-1.14"))).toBe(true);
    expect(systemoneModels.some((m) => m.id.endsWith("/beam-contributor"))).toBe(false);
  });

  it("refreshes and persists an expired OpenCode Go token through the route options", async () => {
    const connection = {
      id: "opencode-go-refresh-v1",
      provider: "opencode-go",
      isActive: true,
      accessToken: "expired-go",
      refreshToken: "go-refresh",
      providerSpecificData: { server: "https://opencode.ai/console" },
    };
    mocks.connections = [connection];
    mocks.opencodeGo.mockResolvedValue({ models: [{ id: "beam-contributor", name: "Beam", kind: "llm" }] });
    mocks.refreshOpencode.mockResolvedValue({ accessToken: "fresh-go", refreshToken: "go-refresh-2", expiresIn: 3600 });

    await buildModelsList(["llm"]);
    const options = mocks.opencodeGo.mock.calls[0][1];
    const refreshed = await options.refreshAccessToken("go-refresh");
    expect(refreshed).toMatchObject({ accessToken: "fresh-go" });
    expect(mocks.refreshOpencode).toHaveBeenCalledWith("go-refresh", console, mocks.proxy);

    await options.onCredentialsRefreshed({
      accessToken: "fresh-go",
      refreshToken: "go-refresh-2",
      expiresIn: 3600,
      providerSpecificData: { orgId: "org-9" },
    });
    expect(mocks.updateCredentials).toHaveBeenCalledWith("opencode-go-refresh-v1", {
      accessToken: "fresh-go",
      refreshToken: "go-refresh-2",
      expiresIn: 3600,
      providerSpecificData: { orgId: "org-9" },
      existingProviderSpecificData: { server: "https://opencode.ai/console" },
    });
    expect(connection.accessToken).toBe("fresh-go");
    expect(connection.refreshToken).toBe("go-refresh-2");
    expect(connection.providerSpecificData).toEqual({
      server: "https://opencode.ai/console",
      orgId: "org-9",
    });
  });

  it("keeps curated non-LLM live rows out of the LLM list when the row carries no kind", async () => {
    mocks.connections = [{
      id: "opencode-go-kindless-v1",
      provider: "opencode-go",
      isActive: true,
      apiKey: "go-kindless",
      providerSpecificData: {},
    }];
    mocks.opencodeGo.mockResolvedValue({ models: [{ id: "jev-1.14", name: "Jev 1.14" }] });

    const llmModels = await buildModelsList(["llm"]);
    expect(llmModels.some((m) => m.id.endsWith("/jev-1.14"))).toBe(false);

    const systemoneModels = await buildModelsList(["systemone"]);
    expect(systemoneModels.some((m) => m.id.endsWith("/jev-1.14"))).toBe(true);
  });

  it("resolves combo limits from live-only seats on the first /v1/models call", async () => {
    mocks.connections = [{
      id: "opencode-go-combo-v1",
      provider: "opencode-go",
      isActive: true,
      apiKey: "go-combo",
      providerSpecificData: {},
    }];
    mocks.combos = [{
      id: "combo-free",
      name: "free-models",
      models: ["ocg/iceman-contributor-free", "ocg/subq-savant-1.4-free"],
    }];
    const liveModels = [
      {
        id: "iceman-contributor-free",
        name: "Iceman Contributor Free",
        kind: "llm",
        capabilities: { contextWindow: 1048576, maxOutput: 131072, reasoning: true, tools: true },
      },
      {
        id: "subq-savant-1.4-free",
        name: "SubQ Savant 1.4 Free",
        kind: "llm",
        capabilities: { contextWindow: 4194304, maxOutput: 4194304, reasoning: true, tools: true },
      },
    ];
    mocks.opencodeGo.mockImplementation(async (conn) => {
      setLiveCapabilities(
        "opencode-go",
        liveModels.map((m) => ({ id: m.id, capabilities: m.capabilities })),
        { accountId: conn.id },
      );
      return { models: liveModels };
    });

    const models = await buildModelsList(["llm"]);

    const combo = models.find((m) => m.id === "free-models");
    expect(combo).toMatchObject({
      context_length: 1048576,
      max_completion_tokens: 131072,
    });
  });

  it("backs off a live catalog that returns null instead of re-polling it", async () => {
    mocks.connections = [{
      id: "opencode-go-backoff-v1",
      provider: "opencode-go",
      isActive: true,
      apiKey: "go-bad",
      providerSpecificData: {},
    }];
    mocks.opencodeGo.mockResolvedValue(null);

    await buildModelsList(["llm"]);
    await buildModelsList(["llm"]);

    expect(mocks.opencodeGo).toHaveBeenCalledTimes(1);
  });
});

describe("dashboard catalog refresh and proxy wiring", () => {
  it("uses Qoder's cache on page open and bypasses it only for an explicit refresh", async () => {
    mocks.connection = {
      id: "qoder-dashboard",
      provider: "qoder",
      accessToken: "jt-test",
      providerSpecificData: { userId: "u" },
    };
    mocks.qoder.mockResolvedValue({ models: [{ id: "qmodel_latest", name: "Latest" }] });

    const open = await GET(new Request("http://localhost/api/providers/qoder-dashboard/models"), {
      params: Promise.resolve({ id: "qoder-dashboard" }),
    });
    expect(open.status).toBe(200);
    expect(mocks.qoder.mock.calls[0][1]).toMatchObject({ forceRefresh: false, proxyOptions: mocks.proxy });

    const refresh = await GET(new Request("http://localhost/api/providers/qoder-dashboard/models?forceRefresh=1"), {
      params: Promise.resolve({ id: "qoder-dashboard" }),
    });
    expect(refresh.status).toBe(200);
    expect(mocks.qoder.mock.calls[1][1]).toMatchObject({ forceRefresh: true, proxyOptions: mocks.proxy });
  });

  it("threads the Cursor proxy through the dashboard catalog", async () => {
    mocks.connection = {
      id: "cursor-dashboard",
      provider: "cursor",
      accessToken: "cursor-test",
      providerSpecificData: { machineId: "machine" },
    };
    mocks.cursor.mockResolvedValue({ models: [{ id: "sonnet", name: "Sonnet" }] });

    const response = await GET(new Request("http://localhost/api/providers/cursor-dashboard/models"), {
      params: Promise.resolve({ id: "cursor-dashboard" }),
    });

    expect(response.status).toBe(200);
    expect(mocks.cursor.mock.calls[0][1]).toMatchObject({ forceRefresh: true, proxyOptions: mocks.proxy });
  });

  it("threads the Kiro proxy through the dashboard catalog", async () => {
    mocks.connection = {
      id: "kiro-dashboard",
      provider: "kiro",
      accessToken: "kiro-test",
      providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/p" },
    };
    mocks.kiro.mockResolvedValue({ models: [{ id: "auto", name: "Auto" }] });

    const response = await GET(new Request("http://localhost/api/providers/kiro-dashboard/models"), {
      params: Promise.resolve({ id: "kiro-dashboard" }),
    });

    expect(response.status).toBe(200);
    expect(mocks.kiro.mock.calls[0][1]).toMatchObject({ proxyOptions: mocks.proxy });
  });

  it("threads the Cursor proxy through combo presets", async () => {
    mocks.connections = [{
      id: "cursor-presets",
      provider: "cursor",
      isActive: true,
      accessToken: "cursor-test",
      providerSpecificData: { machineId: "machine" },
    }];
    mocks.cursor.mockResolvedValue({ models: [{ id: "sonnet", name: "Sonnet" }] });

    const response = await getComboPresets(new Request("http://localhost/api/combos/presets?source=cursor"));

    expect(response.status).toBe(200);
    expect(mocks.cursor).toHaveBeenCalledTimes(1);
    expect(mocks.cursor.mock.calls[0][1]).toMatchObject({ proxyOptions: mocks.proxy });
  });

  it("serves the dashboard catalog for OpenCode Go with live kinds and forceRefresh", async () => {
    mocks.connection = {
      id: "opencode-go-dashboard",
      provider: "opencode-go",
      apiKey: "go-dash",
      providerSpecificData: {},
    };
    mocks.opencodeGo.mockResolvedValue({
      models: [
        {
          id: "beam-contributor",
          name: "Beam Contributor",
          kind: "llm",
          capabilities: { contextWindow: 1048576, maxOutput: 131072, reasoning: true, tools: true },
        },
        {
          id: "jev-1.14",
          name: "Jev 1.14",
          kind: "systemone",
          capabilities: { contextWindow: 64000, reasoning: false, tools: false },
        },
      ],
    });

    const response = await GET(new Request("http://localhost/api/providers/opencode-go-dashboard/models?forceRefresh=1"), {
      params: Promise.resolve({ id: "opencode-go-dashboard" }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(mocks.opencodeGo.mock.calls[0][1]).toMatchObject({ forceRefresh: true, proxyOptions: mocks.proxy });
    expect(body.models[0]).toMatchObject({
      id: "beam-contributor",
      name: "Beam Contributor",
      contextLength: 1048576,
      maxTokens: 131072,
      capabilities: { contextWindow: 1048576, maxOutput: 131072, reasoning: true, tools: true },
    });
    expect(body.models[0]).not.toHaveProperty("kind");
    expect(body.models[1]).toMatchObject({ id: "jev-1.14", kind: "systemone", contextLength: 64000 });
  });
});
