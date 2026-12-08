import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import dns from "node:dns";
import { rootCertificates } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const VALID_PEM = readFileSync(fileURLToPath(new URL("../fixtures/tls/test-ca.crt", import.meta.url)), "utf8").trim();

const ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy", "STRICT_SSL", "NODE_EXTRA_CA_CERTS"];

const mocks = vi.hoisted(() => ({
  rawFetch: vi.fn(),
  agentOptions: [],
  proxyAgentOptions: [],
}));

vi.mock("undici", async () => {
  const actual = await vi.importActual("undici");
  class CapturingAgent {
    constructor(options) {
      mocks.agentOptions.push(options);
      this.options = options;
      this.close = vi.fn(async () => {});
    }
  }
  class CapturingProxyAgent {
    constructor(options) {
      mocks.proxyAgentOptions.push(options);
      this.options = options;
      this.close = vi.fn(async () => {});
    }
  }
  return { ...actual, fetch: mocks.rawFetch, Agent: CapturingAgent, ProxyAgent: CapturingProxyAgent };
});

const CA = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";

/**
 * The endpoint CA has to be ADDED to the trust set. Node's `ca` connect option
 * replaces the whole store, so an implementation that passes the PEM alone makes
 * every public-CA endpoint fail with UNABLE_TO_GET_ISSUER_CERT_LOCALLY — verified
 * live against Node v25, and invisible to an assertion like `ca === CA`.
 */
const trustsEndpointCa = (connect) => Array.isArray(connect?.ca) && connect.ca.includes(CA);
const keepsSystemRoots = (connect) =>
  Array.isArray(connect?.ca) && rootCertificates.every((pem) => connect.ca.includes(pem));

let saved;

beforeEach(() => {
  mocks.rawFetch.mockReset();
  mocks.agentOptions.length = 0;
  mocks.proxyAgentOptions.length = 0;
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function certError(code = "DEPTH_ZERO_SELF_SIGNED_CERT") {
  const err = new Error("fetch failed");
  err.cause = { code, message: "self-signed certificate" };
  return err;
}

describe("per-endpoint TLS options", () => {
  it("normalizes literal \\n escapes in a pasted PEM", async () => {
    const { normalizeCaPem } = await import("../../open-sse/utils/tlsTrust.js");
    expect(normalizeCaPem("-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----"))
      .toBe("-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----");
    expect(normalizeCaPem("   ")).toBe(null);
  });

  it("normalizes Windows line endings and a UTF-8 BOM", async () => {
    const { normalizeCaPem } = await import("../../open-sse/utils/tlsTrust.js");
    expect(normalizeCaPem("\uFEFF-----BEGIN CERTIFICATE-----\r\nABC\r\n-----END CERTIFICATE-----\r\n"))
      .toBe("-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----");
  });

  it("normalizes escaped CRLF sequences too", async () => {
    const { normalizeCaPem } = await import("../../open-sse/utils/tlsTrust.js");
    expect(normalizeCaPem("-----BEGIN CERTIFICATE-----\\r\\nABC\\r\\n-----END CERTIFICATE-----"))
      .toBe("-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----");
  });

  it("attaches the connection CA to the direct agent", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    await proxyAwareFetch("https://internal.llm.local/v1/chat/completions", { method: "POST", body: "{}" }, { tlsCa: CA });

    expect(trustsEndpointCa(mocks.agentOptions.at(-1)?.connect)).toBe(true);
    expect(keepsSystemRoots(mocks.agentOptions.at(-1)?.connect)).toBe(true);
    expect(mocks.agentOptions.at(-1)?.connect?.rejectUnauthorized).toBe(undefined);
  });

  it("keeps CA and insecure endpoints on separate cached agents", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    await proxyAwareFetch("https://a.local/x", { body: "{}" }, { tlsCa: CA });
    await proxyAwareFetch("https://a.local/x", { body: "{}" }, { tlsInsecure: true });

    expect(mocks.agentOptions).toHaveLength(2);
    expect(trustsEndpointCa(mocks.agentOptions[0].connect)).toBe(true);
    expect(mocks.agentOptions[0].connect.rejectUnauthorized).toBe(undefined);
    // Skip-verification ignores the CA entirely: shipping both would leave it
    // ambiguous which policy took effect.
    expect(mocks.agentOptions[1].connect.rejectUnauthorized).toBe(false);
    expect(mocks.agentOptions[1].connect.ca).toBeUndefined();
  });

  it("passes the CA through a proxy agent's requestTls", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    await proxyAwareFetch("https://internal.llm.local/v1/chat/completions", { body: "{}" }, {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:8080",
      tlsCa: CA,
    });

    expect(trustsEndpointCa(mocks.proxyAgentOptions.at(-1)?.requestTls)).toBe(true);
    expect(keepsSystemRoots(mocks.proxyAgentOptions.at(-1)?.requestTls)).toBe(true);
    // The CONNECT tunnel to the proxy is a separate handshake: the endpoint CA must
    // not leak into it.
    expect(mocks.proxyAgentOptions.at(-1)?.requestTls?.rejectUnauthorized).toBeUndefined();
  });

  it("keeps the narrow DPI curve set on the host it was measured for", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    await proxyAwareFetch("https://api.anthropic.com/v1/messages", { body: "{}" });

    // The VN ISP resets the default ClientHello to this host; a single curve
    // rewrites the fingerprint enough to pass.
    expect(mocks.agentOptions.at(-1)?.connect?.ecdhCurve).toBe("X25519");
  });

  it("offers an explicit classical curve set to every other host", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    // A gateway that only supports P-256 has nothing in common with a client
    // that offers a single group, and answers with a fatal alert 40 — while
    // Node's own default list leads with a PQ-hybrid group some DPI resets.
    await proxyAwareFetch("https://llm.harness.internal/v1/chat/completions", { body: "{}" });

    expect(mocks.agentOptions.at(-1)?.connect?.ecdhCurve).toBe("X25519:P-256:P-384");
  });

  it("never falls back to insecure TLS when the caller supplied a CA", async () => {
    mocks.rawFetch.mockRejectedValue(certError());
    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    await expect(proxyAwareFetch("https://internal.llm.local/x", { body: "{}" }, { tlsCa: CA })).rejects.toThrow("fetch failed");
    // One attempt only: the secure agent must not be swapped for an insecure one.
    expect(mocks.rawFetch).toHaveBeenCalledTimes(1);
    expect(mocks.agentOptions.some((opts) => opts.connect?.rejectUnauthorized === false)).toBe(false);
  });

  it("still auto-downgrades when no CA is configured (legacy behavior)", async () => {
    mocks.rawFetch
      .mockRejectedValueOnce(certError())
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    const res = await proxyAwareFetch("https://public.example/x", { body: "{}" });

    expect(res.status).toBe(200);
    expect(mocks.rawFetch).toHaveBeenCalledTimes(2);
    expect(mocks.agentOptions.some((opts) => opts.connect?.rejectUnauthorized === false)).toBe(true);
  });

  it("skips certificate verification from the start when tlsInsecure is set", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    await proxyAwareFetch("https://selfsigned.local/x", { body: "{}" }, { tlsInsecure: true });

    expect(mocks.agentOptions.at(-1)?.connect?.rejectUnauthorized).toBe(false);
  });
});

describe("resolveConnectionProxyConfig TLS passthrough", () => {
  it("carries tlsCa / tlsInsecure with the proxy config", async () => {
    const { resolveConnectionProxyConfig } = await import("../../src/lib/network/connectionProxy.js");
    const cfg = await resolveConnectionProxyConfig({ tlsCa: CA, tlsInsecure: true });
    expect(cfg.tlsCa).toBe(CA);
    expect(cfg.tlsInsecure).toBe(true);
  });

  it("defaults to empty CA and strict verification", async () => {
    const { resolveConnectionProxyConfig } = await import("../../src/lib/network/connectionProxy.js");
    const cfg = await resolveConnectionProxyConfig({});
    expect(cfg.tlsCa).toBe("");
    expect(cfg.tlsInsecure).toBe(false);
  });
});


describe("Bun runtime compatibility", () => {
  it("hands the CA to Bun's own fetch instead of an undici dispatcher", async () => {
    const native = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", native);
    vi.stubGlobal("Bun", { version: "probe" });
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    await proxyAwareFetch("https://internal.llm.local/x", { body: "{}" }, { tlsCa: CA });

    expect(mocks.rawFetch).not.toHaveBeenCalled();
    expect(native).toHaveBeenCalledTimes(1);
    const init = native.mock.calls[0][1];
    expect(trustsEndpointCa(init.tls)).toBe(true);
    expect(init.dispatcher).toBeUndefined();
  });

  it("passes the proxy and the CA to Bun's native fetch", async () => {
    const native = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", native);
    vi.stubGlobal("Bun", { version: "probe" });
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    await proxyAwareFetch("https://internal.llm.local/x", { body: "{}" }, {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:18080",
      strictProxy: true,
      tlsCa: CA,
    });

    expect(mocks.rawFetch).not.toHaveBeenCalled();
    const init = native.mock.calls[0][1];
    expect(init.proxy).toBe("http://127.0.0.1:18080");
    expect(trustsEndpointCa(init.tls)).toBe(true);
    expect(init.dispatcher).toBeUndefined();
  });

  it("keeps the insecure fallback working on Bun (through the same proxy)", async () => {
    const native = vi.fn()
      .mockRejectedValueOnce(certError())
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", native);
    vi.stubGlobal("Bun", { version: "probe" });
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    const res = await proxyAwareFetch("https://public.example/x", { body: "{}" }, {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:18080",
    });

    expect(res.status).toBe(200);
    expect(native).toHaveBeenCalledTimes(2);
    expect(native.mock.calls[1][1].tls).toEqual({ rejectUnauthorized: false });
    expect(native.mock.calls[1][1].proxy).toBe("http://127.0.0.1:18080");
  });

  it("retries at most once on Bun (no third undici attempt)", async () => {
    const native = vi.fn().mockRejectedValue(certError());
    vi.stubGlobal("fetch", native);
    vi.stubGlobal("Bun", { version: "probe" });
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    await expect(proxyAwareFetch("https://public.example/x", { body: "{}" })).rejects.toThrow("fetch failed");
    expect(native).toHaveBeenCalledTimes(2);
    expect(mocks.rawFetch).not.toHaveBeenCalled();
  });

  it("never downgrades on Bun when a CA is configured", async () => {
    const native = vi.fn().mockRejectedValue(certError());
    vi.stubGlobal("fetch", native);
    vi.stubGlobal("Bun", { version: "probe" });
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");

    await expect(proxyAwareFetch("https://internal.llm.local/x", { body: "{}" }, { tlsCa: CA })).rejects.toThrow("fetch failed");
    expect(native).toHaveBeenCalledTimes(1);
  });
});

describe("transport gate", () => {
  it("requires the TLS-aware fetch when only a CA or insecure flag is set", async () => {
    const { needsProxyAwareFetch } = await import("../../open-sse/utils/fetchTimeout.js");
    expect(needsProxyAwareFetch({ tlsCa: CA })).toBe(true);
    expect(needsProxyAwareFetch({ tlsInsecure: true })).toBe(true);
    expect(needsProxyAwareFetch({})).toBe(false);
    expect(needsProxyAwareFetch(null)).toBe(false);
  });

  it("fetchWithConnectTimeout routes a CA request through proxyAwareFetch, not bare fetch", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const bareFetch = vi.fn();
    vi.stubGlobal("fetch", bareFetch);
    const { fetchWithConnectTimeout } = await import("../../open-sse/utils/fetchTimeout.js");
    const { resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");
    resetDirectDispatchersForTests();

    await fetchWithConnectTimeout("https://internal.llm.local/v1/embeddings", { method: "POST", body: "{}" }, 2000, { tlsCa: CA });

    expect(bareFetch).not.toHaveBeenCalled();
    expect(mocks.agentOptions.some((opts) => trustsEndpointCa(opts.connect))).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe("dashboard TLS input normalization", () => {
  it("accepts a PEM and normalizes literal \\n escapes", async () => {
    const { normalizeTlsCaInput } = await import("../../src/lib/network/tlsConfig.js");
    expect(normalizeTlsCaInput(VALID_PEM.replace(/\n/g, "\\n"))).toBe(VALID_PEM);
  });

  it("accepts Windows line endings and strips a UTF-8 BOM", async () => {
    const { normalizeTlsCaInput } = await import("../../src/lib/network/tlsConfig.js");
    expect(normalizeTlsCaInput("\uFEFF" + VALID_PEM.replace(/\n/g, "\r\n") + "\r\n")).toBe(VALID_PEM);
  });

  it("rejects PEM-shaped text whose certificate does not parse", async () => {
    const { normalizeTlsCaInput } = await import("../../src/lib/network/tlsConfig.js");
    expect(() => normalizeTlsCaInput("-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----"))
      .toThrow(/could not be parsed/);
  });

  it("validates TLS fields inside a provider patch and coerces the flag", async () => {
    const { normalizeTlsPatch } = await import("../../src/lib/network/tlsConfig.js");
    expect(normalizeTlsPatch({ baseUrl: "x", tlsInsecure: "yes" })).toEqual({ baseUrl: "x", tlsInsecure: false });
    expect(normalizeTlsPatch({ tlsCa: VALID_PEM }).tlsCa).toBe(VALID_PEM);
    expect(() => normalizeTlsPatch({ tlsCa: "not a cert" })).toThrow(/PEM certificate/);
    // Skip-verification must work even with a stale/garbled CA in the field, and
    // the unusable paste must not destroy the certificate already stored: the key
    // is dropped so the route leaves the node and its connections untouched.
    expect(normalizeTlsPatch({ tlsCa: "not a cert", tlsInsecure: true }))
      .toEqual({ tlsInsecure: true });
  });

  it("rejects text that is not a PEM certificate", async () => {
    const { normalizeTlsCaInput } = await import("../../src/lib/network/tlsConfig.js");
    expect(() => normalizeTlsCaInput("not a certificate")).toThrow(/PEM certificate/);
  });

  it("maps undefined to keep, null/empty to clear", async () => {
    const { normalizeTlsCaInput } = await import("../../src/lib/network/tlsConfig.js");
    expect(normalizeTlsCaInput(undefined)).toBeUndefined();
    expect(normalizeTlsCaInput(null)).toBe(null);
    expect(normalizeTlsCaInput("   ")).toBe(null);
  });

  it("caps the accepted size", async () => {
    const { normalizeTlsCaInput, MAX_TLS_CA_PEM_BYTES } = await import("../../src/lib/network/tlsConfig.js");
    const big = `-----BEGIN CERTIFICATE-----\n${"A".repeat(MAX_TLS_CA_PEM_BYTES)}\n-----END CERTIFICATE-----`;
    expect(() => normalizeTlsCaInput(big)).toThrow(/too large/);
  });

  it("preserves the stored CA when the paste is unusable and verification is off", async () => {
    // Deleting the key (not writing null) is what tells the route "leave the
    // stored certificate alone" — writing null here used to wipe it silently.
    const { normalizeTlsPatch } = await import("../../src/lib/network/tlsConfig.js");
    const oversized = `-----BEGIN CERTIFICATE-----\n${"A".repeat(40000)}\n-----END CERTIFICATE-----`;
    const patch = normalizeTlsPatch({ tlsCa: oversized, tlsInsecure: true });
    expect("tlsCa" in patch).toBe(false);
    expect(patch.tlsInsecure).toBe(true);
  });

  it("strips an echoed tlsCaSummary even from a patch with no TLS fields", async () => {
    const { normalizeTlsPatch } = await import("../../src/lib/network/tlsConfig.js");
    expect(normalizeTlsPatch({ baseUrl: "x", tlsCaSummary: { certs: 2 } }))
      .toEqual({ baseUrl: "x" });
  });

  it("keeps a usable CA stored while skip-verification is on", async () => {
    // The modals send both fields on every save. Nulling the CA here would mean a
    // single toggle permanently destroys a certificate the user cannot re-enter
    // (the textarea is disabled while the flag is on).
    const { normalizeTlsPatch } = await import("../../src/lib/network/tlsConfig.js");
    expect(normalizeTlsPatch({ tlsCa: VALID_PEM, tlsInsecure: true }))
      .toEqual({ tlsCa: VALID_PEM, tlsInsecure: true });
  });
});

describe("trust store assembly", () => {
  it("appends the endpoint CA instead of replacing the roots", async () => {
    const { buildCaBundle } = await import("../../open-sse/utils/tlsTrust.js");
    const bundle = buildCaBundle(CA);
    expect(bundle).toContain(CA);
    expect(rootCertificates.every((pem) => bundle.includes(pem))).toBe(true);
    expect(buildCaBundle(null)).toBe(null);
    expect(buildCaBundle("   ")).toBe(null);
  });

  it("keeps NODE_EXTRA_CA_CERTS, which an explicit ca would otherwise drop", async () => {
    const fixture = fileURLToPath(new URL("../fixtures/tls/test-ca.crt", import.meta.url));
    process.env.NODE_EXTRA_CA_CERTS = fixture;
    vi.resetModules();
    const { buildCaBundle, buildTlsConnectOptions } = await import("../../open-sse/utils/tlsTrust.js");
    const extra = readFileSync(fixture, "utf8").match(/-----BEGIN [A-Z0-9 ]*CERTIFICATE-----[\s\S]*?-----END [A-Z0-9 ]*CERTIFICATE-----/)[0];
    const bundle = buildCaBundle(CA);
    expect(bundle).toContain(extra);
    expect(bundle.length).toBe(rootCertificates.length + 2);
    expect(buildTlsConnectOptions({ insecure: true, ca: CA })).toEqual({ rejectUnauthorized: false });
    delete process.env.NODE_EXTRA_CA_CERTS;
  });
});

describe("SSRF-pinned transport keeps the TLS policy", () => {
  it("merges the CA into the DNS-pinned agent instead of losing it", async () => {
    const lookupSpy = vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    try {
      const { fetchPublic } = await import("../../src/shared/utils/ssrfGuard.js");
      const seen = [];
      const res = await fetchPublic("https://private.internal.example/img.png", {}, {
        tls: { ca: CA },
        fetchImpl: async (url, init) => { seen.push(init); return new Response("ok", { status: 200 }); },
      });
      expect(res.status).toBe(200);
      const connect = seen[0]?.dispatcher?.options?.connect;
      expect(typeof connect?.lookup).toBe("function");
      expect(trustsEndpointCa(connect)).toBe(true);
    } finally {
      lookupSpy.mockRestore();
    }
  });

  it("builds a TLS-only agent for a literal-IP target (no DNS to pin)", async () => {
    const { fetchPublic } = await import("../../src/shared/utils/ssrfGuard.js");
    const seen = [];
    await fetchPublic("https://203.0.113.7/img.png", {}, {
      tls: { ca: CA },
      fetchImpl: async (url, init) => { seen.push(init); return new Response("ok", { status: 200 }); },
    });
    const connect = seen[0]?.dispatcher?.options?.connect;
    expect(connect?.lookup).toBeUndefined();
    expect(trustsEndpointCa(connect)).toBe(true);
  });

  it("adds nothing to the transport when no policy is configured", async () => {
    const lookupSpy = vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    try {
      const { fetchPublic } = await import("../../src/shared/utils/ssrfGuard.js");
      const seen = [];
      await fetchPublic("https://public.example/img.png", {}, {
        fetchImpl: async (url, init) => { seen.push(init); return new Response("ok", { status: 200 }); },
      });
      const connect = seen[0]?.dispatcher?.options?.connect;
      expect(connect?.ca).toBeUndefined();
      expect(connect?.rejectUnauthorized).toBeUndefined();
    } finally {
      lookupSpy.mockRestore();
    }
  });
});
