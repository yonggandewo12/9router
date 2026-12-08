import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"];
const mocks = vi.hoisted(() => ({ rawFetch: vi.fn() }));
vi.mock("undici", async () => {
  const actual = await vi.importActual("undici");
  return { ...actual, fetch: mocks.rawFetch };
});
let saved;

beforeEach(() => {
  mocks.rawFetch.mockReset();
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  vi.resetModules();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("connection NO_PROXY is an explicit direct route", () => {
  it("does not fall through to an ambient environment proxy", async () => {
    process.env.HTTPS_PROXY = "http://127.0.0.1:49160";
    const adapter = vi.fn().mockResolvedValue(new Response("ok", { status: 200 }));
    adapter.proxyCapable = true;
    const { proxyAwareFetch, hasProxyEgress } = await import("../../open-sse/utils/proxyFetch.js");
    const proxyOptions = {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:8080",
      connectionNoProxy: "intranet.local",
      strictProxy: true,
    };

    await proxyAwareFetch("https://intranet.local/api", { directFetch: adapter }, proxyOptions);

    expect(adapter).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls[0][2]).toBeUndefined();
    expect(hasProxyEgress("https://intranet.local/api", proxyOptions)).toBe(false);
  });

  it("skips both a Vercel relay and ambient proxy when connection NO_PROXY matches", async () => {
    process.env.HTTPS_PROXY = "http://127.0.0.1:49160";
    mocks.rawFetch.mockResolvedValue(new Response("relay", { status: 200 }));
    const adapter = vi.fn().mockResolvedValue(new Response("direct", { status: 200 }));
    adapter.proxyCapable = true;
    const { proxyAwareFetch, hasProxyEgress } = await import("../../open-sse/utils/proxyFetch.js");
    const proxyOptions = {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:8080",
      connectionNoProxy: "intranet.local",
      vercelRelayUrl: "https://relay.example.test",
      strictProxy: true,
    };

    const response = await proxyAwareFetch("https://intranet.local/api", { directFetch: adapter }, proxyOptions);

    expect(await response.text()).toBe("direct");
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls[0][2]).toBeUndefined();
    expect(mocks.rawFetch).not.toHaveBeenCalled();
    expect(hasProxyEgress("https://intranet.local/api", proxyOptions)).toBe(false);
  });

  it("passes manual redirect mode through a relay without forwarding the control header upstream", async () => {
    mocks.rawFetch.mockResolvedValue(new Response(null, {
      status: 302,
      headers: { location: "https://next.example.com/file" },
    }));
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    await proxyAwareFetch(
      "https://api.example.com/download",
      { redirect: "manual", headers: { Authorization: "Bearer token" } },
      { vercelRelayUrl: "https://relay.example.test" },
    );

    const [relayUrl, options] = mocks.rawFetch.mock.calls[0];
    expect(relayUrl).toBe("https://relay.example.test");
    expect(options.redirect).toBe("manual");
    expect(options.headers["x-9router-redirect"]).toBe("manual");
    expect(options.headers["x-relay-target"]).toBe("https://api.example.com");
  });
});
