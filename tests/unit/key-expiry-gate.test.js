// Key expiry / quota denials must be typed (401 key_expired, 429 quota_exceeded)
// even when requireApiKey is on — validateApiKey() reports an expired key as
// plainly invalid, which used to swallow the reason before the gate ran.
import { beforeEach, describe, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({ keys: {} }));
const mocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(async () => null),
}));

const extractKey = (request) => {
  const auth = request.headers.get("Authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) return xApiKey;
  const goog = request.headers.get("x-goog-api-key");
  if (goog) return goog;
  try { return new URL(request.url).searchParams.get("key") || null; } catch { return null; }
};

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: true, comboStrategy: "fallback" }),
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
  getCombos: async () => [],
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({
  getApiKeyByKey: async (key) => fx.keys[key] || null,
  getApiKeyPeriodUsage: async () => ({ cost: 0, tokens: 0 }),
}));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: extractKey,
  isValidApiKey: async (key) => {
    const record = fx.keys[key];
    return !!record && record.isActive === true && !(record.expiresAt && new Date(record.expiresAt) <= new Date());
  },
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { handleTts } = await import("../../src/sse/handlers/tts.js");
const { handleVideoGet } = await import("../../src/sse/handlers/videoGeneration.js");
const geminiRoute = await import("../../src/app/api/v1beta/models/[...path]/route.js");
const modelsRoute = await import("../../src/app/api/v1/models/route.js");
const modelDetailRoute = await import("../../src/app/api/v1/models/[...model]/route.js");
const { enforceKeyAccessVideoPoll } = await import("../../src/sse/services/keyAccess.js");

const post = (path, body, key, extra = {}) => new Request(`http://localhost${path}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...extra },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  fx.keys = {
    "sk-expired": { id: "old", name: "old-key", isActive: true, expiresAt: "2020-01-01T00:00:00.000Z", access: { restricted: false, allow: [] } },
    "sk-expired-restricted": { id: "old-r", name: "old-restricted", isActive: true, expiresAt: "2020-01-01T00:00:00.000Z", access: { restricted: true, allow: ["xai"] } },
    "sk-live": { id: "live", name: "live-key", isActive: true, expiresAt: "2099-01-01T00:00:00.000Z", access: { restricted: false, allow: [] } },
  };
});

const expectKeyExpired = async (response) => {
  expect(response.status).toBe(401);
  const body = await response.json();
  expect(body).toMatchObject({ type: "error", error: { type: "authentication_error", code: "key_expired" } });
  expect(response.headers.get("x-should-retry")).toBe("false");
};

describe("typed key expiry answers under requireApiKey=true", () => {
  it("chat: an expired key gets 401 key_expired, not the generic invalid message", async () => {
    const res = await handleChat(post("/v1/chat/completions", {
      model: "openai/gpt-4o", stream: true, messages: [{ role: "user", content: "hi" }],
    }, "sk-expired"));
    await expectKeyExpired(res);
    expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("tts: an expired key gets 401 key_expired", async () => {
    const res = await handleTts(post("/v1/audio/speech", { model: "openai/tts-1", input: "x" }, "sk-expired"));
    await expectKeyExpired(res);
  });

  it("video poll: an expired restricted key gets 401 key_expired", async () => {
    const res = await handleVideoGet(new Request("http://localhost/v1/videos/job-1?provider=xai", {
      headers: { Authorization: "Bearer sk-expired-restricted" },
    }), "job-1");
    await expectKeyExpired(res);
  });

  it("gemini-native: an expired x-goog-api-key gets 401 key_expired", async () => {
    const res = await geminiRoute.POST(
      new Request("http://localhost/v1beta/models/gemini-2.5-flash:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": "sk-expired" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      }),
      { params: Promise.resolve({ path: ["gemini-2.5-flash:generateContent"] }) },
    );
    await expectKeyExpired(res);
  });

  it("/v1/models: an expired key gets 401 key_expired before listing models", async () => {
    const res = await modelsRoute.GET(new Request("http://localhost/v1/models", {
      headers: { Authorization: "Bearer sk-expired" },
    }));
    await expectKeyExpired(res);
  });

  it("/v1/models/{kind}: an expired key gets 401 key_expired", async () => {
    const res = await modelDetailRoute.GET(new Request("http://localhost/v1/models/tts", {
      headers: { Authorization: "Bearer sk-expired" },
    }), { params: Promise.resolve({ model: ["tts"] }) });
    await expectKeyExpired(res);
  });

  it("an unknown key keeps the generic 401 Invalid API key", async () => {
    const res = await handleChat(post("/v1/chat/completions", {
      model: "openai/gpt-4o", stream: true, messages: [{ role: "user", content: "hi" }],
    }, "sk-nope"));
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toMatchObject({ message: "Invalid API key" });
    expect(body.error.code).not.toBe("key_expired");
  });

  it("a live key still authenticates", async () => {
    const res = await handleChat(post("/v1/chat/completions", {
      model: "openai/gpt-4o", stream: true, messages: [{ role: "user", content: "hi" }],
    }, "sk-live"));
    // No provider credentials are mocked, so the request fails later — the point is
    // it is not rejected by the key gate.
    expect(res.status).not.toBe(401);
  });
});

describe("video poll gate honours a denied context", () => {
  it("returns the limit/expiry response before checking the provider allow-list", async () => {
    const denied = new Response("denied", { status: 401 });
    const result = await enforceKeyAccessVideoPoll({ denied, restricted: true, allow: ["xai"] }, "xai");
    expect(result).toBe(denied);
  });
});
