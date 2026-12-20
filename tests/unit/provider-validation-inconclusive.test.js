import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderNodeById: vi.fn(),
  fetchWebIdentity: vi.fn(),
}));
vi.mock("next/server", () => ({ NextResponse: { json: (body, init = {}) => Response.json(body, init) } }));
vi.mock("@/models", () => ({ getProviderNodeById: mocks.getProviderNodeById }));
// The route probes compatible nodes through proxyAwareFetch so per-node TLS
// settings apply. These tests assert routing/status handling, so delegate the
// transport to the stubbed global fetch.
vi.mock("open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (url, options) => fetch(url, options),
}));
vi.mock("open-sse/services/webIdentity.js", () => ({
  hasWebIdentityProbe: (provider) => provider === "muse-web",
  fetchWebIdentity: mocks.fetchWebIdentity,
}));
vi.mock("open-sse/config/providers.js", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    PROVIDERS: {
      ...actual.PROVIDERS,
      "test-generic": { format: "openai", baseUrl: "https://generic.example.test/chat/completions" },
    },
  };
});

const { POST } = await import("../../src/app/api/providers/validate/route.js");

function call(provider, extra = {}) {
  return POST(new Request("http://localhost/api/providers/validate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider, apiKey: "test-key", ...extra }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getProviderNodeById.mockResolvedValue({ baseUrl: "https://compatible.example.test/v1" });
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => vi.unstubAllGlobals());

describe("provider validation inconclusive responses", () => {
  it.each([429, 500, 503])("does not mark custom embedding HTTP %s as valid", async (status) => {
    fetch.mockResolvedValueOnce(new Response("", { status: 404 })).mockResolvedValueOnce(new Response("", { status }));
    const payload = await (await call("custom-embedding-test")).json();
    expect(payload).toMatchObject({ valid: false, inconclusive: true });
    expect(payload.error).toMatch(/unable to verify/i);
  });

  it.each([429, 500, 503])("does not mark generic fallback HTTP %s as valid", async (status) => {
    fetch.mockImplementation(async (url) => new Response("", {
      status: String(url).endsWith("/models") ? 503 : status,
    }));
    const payload = await (await call("test-generic")).json();
    expect(payload).toMatchObject({ valid: false, inconclusive: true });
    expect(payload.error).toMatch(/unable to verify/i);
  });

  it("treats an Anthropic-compatible server error as inconclusive", async () => {
    fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
    const payload = await (await call("anthropic-compatible-test")).json();
    expect(payload).toMatchObject({ valid: false, inconclusive: true });
  });

  it.each(["openai", "glm", "zcode", "xai"])("does not mark %s server errors as authenticated", async (provider) => {
    fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
    const payload = await (await call(provider)).json();
    expect(payload).toMatchObject({ valid: false, inconclusive: true });
    expect(payload.error).toMatch(/unable to verify/i);
  });

  it("preserves the documented embedding 400 authentication signal", async () => {
    fetch.mockResolvedValueOnce(new Response("", { status: 404 })).mockResolvedValueOnce(new Response("", { status: 400 }));
    const payload = await (await call("custom-embedding-test")).json();
    expect(payload).toEqual({ valid: true, error: null });
  });

  it("treats an unknown web identity probe as inconclusive, not healthy", async () => {
    mocks.fetchWebIdentity.mockResolvedValue({ status: "unknown", error: "network unavailable" });
    const payload = await (await call("muse-web")).json();
    expect(payload).toMatchObject({ valid: false, inconclusive: true });
    expect(payload.error).toMatch(/network unavailable/);
  });

  it("still reports a proven successful authentication as valid", async () => {
    fetch.mockResolvedValueOnce(Response.json({ data: [] }, { status: 200 }));
    const payload = await (await call("custom-embedding-test")).json();
    expect(payload).toEqual({ valid: true, error: null });
  });

  it("still reports an explicit 401 as invalid rather than inconclusive", async () => {
    fetch.mockResolvedValueOnce(new Response("", { status: 404 })).mockResolvedValueOnce(new Response("", { status: 401 }));
    const payload = await (await call("custom-embedding-test")).json();
    expect(payload).toEqual({ valid: false, error: "Invalid API key" });
  });

  it.each(["vertex", "vertex-partner"])("rejects %s HTTP 400 bodies with API_KEY_INVALID", async (provider) => {
    fetch.mockResolvedValueOnce(Response.json({
      error: {
        code: 400,
        message: "API key not valid. Please pass a valid API key.",
        status: "INVALID_ARGUMENT",
        details: [{ reason: "API_KEY_INVALID", domain: "googleapis.com" }],
      },
    }, { status: 400 }));

    const payload = await (await call(provider)).json();
    expect(payload).toEqual({ valid: false, error: "Invalid API key" });
  });

  it.each(["vertex", "vertex-partner"])("still accepts non-auth %s HTTP 400 request errors", async (provider) => {
    fetch.mockResolvedValueOnce(Response.json({
      error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" },
    }, { status: 400 }));

    const payload = await (await call(provider)).json();
    expect(payload).toEqual({ valid: true, error: null });
  });

  it("validates opencode-go through the catalog endpoint instead of a retired chat model", async () => {
    fetch.mockResolvedValueOnce(Response.json({ data: [] }, { status: 200 }));
    const payload = await (await call("opencode-go")).json();
    expect(payload).toEqual({ valid: true, error: null });
    const [url, options] = fetch.mock.calls.at(-1);
    expect(url).toBe("https://opencode.ai/inference/go/v1/models");
    expect(options.method).toBeUndefined();
    expect(options.headers).toMatchObject({
      Authorization: "Bearer test-key",
      Accept: "application/json",
    });
  });

  it.each([401, 403])("rejects opencode-go HTTP %s keys as invalid", async (status) => {
    fetch.mockResolvedValueOnce(new Response("", { status }));
    const payload = await (await call("opencode-go")).json();
    expect(payload).toEqual({ valid: false, error: "Invalid API key" });
  });

  it("marks opencode-go server errors as inconclusive", async () => {
    fetch.mockResolvedValueOnce(new Response("", { status: 500 }));
    const payload = await (await call("opencode-go")).json();
    expect(payload).toMatchObject({ valid: false, inconclusive: true });
  });
});
