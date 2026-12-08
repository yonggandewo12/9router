import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

const ENV_KEYS = ["NINEROUTER_TLS_ECDH_CURVE", "STRICT_SSL", "TLS_CURVE_LEARNED_TTL_MS", "TLS_CURVE_ALTERNATE_COOLDOWN_MS"];

/** A fatal alert 40 as undici surfaces it from the connect phase. */
function handshakeAlertError(code = "ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE") {
  const err = new Error("fetch failed");
  err.cause = { code, message: "SSL routines:ssl3_read_bytes:tls alert handshake failure:SSL alert number 40" };
  return err;
}

/** The same alert, but raised after the request was written (undici socket path). */
function midStreamAlertError() {
  const err = new Error("other side closed");
  err.name = "SocketError";
  err.code = "UND_ERR_SOCKET";
  err.cause = { code: "ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE", message: "tls alert handshake failure" };
  return err;
}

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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

async function loadProxyFetch() {
  const mod = await import("../../open-sse/utils/proxyFetch.js");
  mod.resetDirectDispatchersForTests();
  return mod;
}

// Agents are cached per (proxy, insecure, CA, curve), so `mocks.agentOptions`
// only grows when a new combination appears. What a request actually used is the
// dispatcher handed to the transport — assert on that, not on the last agent
// created.
function requestCurve(callIndex = -1) {
  return mocks.rawFetch.mock.calls.at(callIndex)?.[1]?.dispatcher?.options?.connect?.ecdhCurve;
}

function requestProxyCurve(callIndex = -1) {
  return mocks.rawFetch.mock.calls.at(callIndex)?.[1]?.dispatcher?.options?.requestTls?.ecdhCurve;
}

describe("TLS curve scoping", () => {
  it("scopes the narrow curve set to the host it was measured for", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    await proxyAwareFetch("https://api.anthropic.com/v1/messages", { body: "{}" });
    await proxyAwareFetch("https://llm.harness.internal/v1/chat/completions", { body: "{}" });

    expect(requestCurve(0)).toBe("X25519");
    // A gateway that only supports P-256 has nothing in common with a client
    // offering a single group and answers with a fatal alert 40.
    expect(requestCurve(1)).toBe("X25519:P-256:P-384");
  });

  it("never offers the PQ-hybrid group on a default connection", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    await proxyAwareFetch("https://llm.harness.internal/v1/chat/completions", { body: "{}" });

    // Node's own default list leads with X25519MLKEM768 on current releases and
    // some ISP DPI resets that ClientHello; a reset never reaches the
    // handshake-refusal fallback, so the default must set an explicit list.
    expect(requestCurve(0)).toBe("X25519:P-256:P-384");
    expect(requestCurve(0)).not.toMatch(/MLKEM|KYBER/i);
  });

  it("reads the hostname out of a URL with credentials, a port and mixed case", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    await proxyAwareFetch("https://API.Anthropic.com:443/v1/messages", { body: "{}" });
    await proxyAwareFetch("https://user:pw@api.anthropic.com/v1/messages", { body: "{}" });

    expect([requestCurve(0), requestCurve(1)]).toEqual(["X25519", "X25519"]);
  });

  it("never hands the narrow set to a look-alike host", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    await proxyAwareFetch("https://notanthropic.com/v1", { body: "{}" });
    await proxyAwareFetch("https://anthropic.com.evil.example/v1", { body: "{}" });
    await proxyAwareFetch("https://anthropic.com/v1", { body: "{}" });

    expect([requestCurve(0), requestCurve(1), requestCurve(2)])
      .toEqual(["X25519:P-256:P-384", "X25519:P-256:P-384", "X25519"]);
  });

  it("applies the same scoping inside a proxy tunnel", async () => {
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();
    const proxy = { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:8080" };

    await proxyAwareFetch("https://api.anthropic.com/v1/messages", { body: "{}" }, proxy);
    await proxyAwareFetch("https://llm.harness.internal/v1", { body: "{}" }, proxy);

    expect(requestProxyCurve(0)).toBe("X25519");
    expect(requestProxyCurve(1)).toBe("X25519:P-256:P-384");
  });
});

describe("handshake refusal fallback", () => {
  it("retries once with the other curve set", async () => {
    mocks.rawFetch
      .mockRejectedValueOnce(handshakeAlertError())
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    const res = await proxyAwareFetch("https://llm.harness.internal/v1/chat/completions", { body: "{}" });

    expect(res.status).toBe(200);
    expect(mocks.rawFetch).toHaveBeenCalledTimes(2);
    expect(requestCurve(0)).toBe("X25519:P-256:P-384");
    // The classical list was refused: the fallback is Node's own group list,
    // which also carries P-521 and the hybrid group.
    expect(requestCurve(1)).toBeUndefined();
  });

  it("retries towards the classical set for the DPI lane", async () => {
    mocks.rawFetch
      .mockRejectedValueOnce(handshakeAlertError())
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    const res = await proxyAwareFetch("https://api.anthropic.com/v1/messages", { body: "{}" });

    expect(res.status).toBe(200);
    expect(requestCurve(0)).toBe("X25519");
    expect(requestCurve(1)).toBe("X25519:P-256:P-384");
  });

  it("remembers the curve set that worked, so the next request does not fail first", async () => {
    mocks.rawFetch
      .mockRejectedValueOnce(handshakeAlertError())
      .mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    await proxyAwareFetch("https://llm.harness.internal/v1/chat/completions", { body: "{}" });
    await proxyAwareFetch("https://llm.harness.internal/v1/chat/completions", { body: "{}" });

    // Three calls: the first request fails once and retries, the second request
    // goes straight to the curve set that worked.
    expect(mocks.rawFetch).toHaveBeenCalledTimes(3);
    expect(requestCurve(2)).toBeUndefined();
  });

  it("lets a learned curve set expire so a transient blip cannot disable the host policy", async () => {
    vi.useFakeTimers();
    mocks.rawFetch
      .mockRejectedValueOnce(handshakeAlertError())
      .mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    // api.anthropic.com normally uses the narrow set; one refused handshake
    // switches it to the classical set for a while…
    await proxyAwareFetch("https://api.anthropic.com/v1/messages", { body: "{}" });
    expect(requestCurve(1)).toBe("X25519:P-256:P-384");

    // …and the host policy comes back on its own, without another refusal.
    vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    await proxyAwareFetch("https://api.anthropic.com/v1/messages", { body: "{}" });
    expect(requestCurve(2)).toBe("X25519");
  });

  it("reports the original failure when the other curve set does not help either", async () => {
    mocks.rawFetch.mockRejectedValue(handshakeAlertError());
    const { proxyAwareFetch } = await loadProxyFetch();

    await expect(proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" })).rejects.toThrow("fetch failed");
    // One retry, no more: the endpoint is not reachable with either curve set.
    expect(mocks.rawFetch).toHaveBeenCalledTimes(2);
  });

  it("stops paying the second handshake while the host is in cooldown", async () => {
    vi.useFakeTimers();
    mocks.rawFetch.mockRejectedValue(handshakeAlertError());
    const { proxyAwareFetch } = await loadProxyFetch();

    await expect(proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" })).rejects.toThrow("fetch failed");
    expect(mocks.rawFetch).toHaveBeenCalledTimes(2);

    await expect(proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" })).rejects.toThrow("fetch failed");
    expect(mocks.rawFetch).toHaveBeenCalledTimes(3);

    vi.setSystemTime(Date.now() + 61 * 1000);
    await expect(proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" })).rejects.toThrow("fetch failed");
    expect(mocks.rawFetch).toHaveBeenCalledTimes(5);
  });

  it("keeps the cert downgrade available to the alternate attempt", async () => {
    const certError = new Error("fetch failed");
    certError.cause = { code: "DEPTH_ZERO_SELF_SIGNED_CERT", message: "self-signed certificate" };
    mocks.rawFetch
      .mockRejectedValueOnce(handshakeAlertError())
      .mockRejectedValueOnce(certError)
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    const res = await proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" });

    expect(res.status).toBe(200);
    expect(mocks.rawFetch).toHaveBeenCalledTimes(3);
    expect(mocks.rawFetch.mock.calls.at(-1)[1].dispatcher.options.connect.rejectUnauthorized).toBe(false);
  });
});

describe("requests that must never be replayed", () => {
  it("does not leak a learned set across egress lanes", async () => {
    mocks.rawFetch
      .mockRejectedValueOnce(handshakeAlertError())
      .mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();
    const proxy = { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:8080" };

    // Through the proxy the host learns the fallback set…
    await proxyAwareFetch("https://llm.harness.internal/v1", { body: "{}" }, proxy);
    expect(requestProxyCurve(-1)).toBeUndefined();

    // …but the direct lane keeps the policy its name implies.
    await proxyAwareFetch("https://llm.harness.internal/v1", { body: "{}" });
    expect(requestCurve(-1)).toBe("X25519:P-256:P-384");

    // And the proxy lane still remembers its own answer.
    await proxyAwareFetch("https://llm.harness.internal/v1", { body: "{}" }, proxy);
    expect(requestProxyCurve(-1)).toBeUndefined();
  });

  it("does not replay a refusal raised after the request was written", async () => {
    mocks.rawFetch.mockRejectedValue(midStreamAlertError());
    const { proxyAwareFetch } = await loadProxyFetch();

    // POST: the stale-socket replay (which does apply to idempotent requests)
    // cannot run, so a second attempt could only come from curve alternation.
    await expect(
      proxyAwareFetch("https://llm.harness.internal/x", { method: "POST", body: "{}" })
    ).rejects.toThrow("other side closed");
    expect(mocks.rawFetch).toHaveBeenCalledTimes(1);
  });

  it("does not replay for a caller that owns its dispatcher", async () => {
    mocks.rawFetch.mockRejectedValue(handshakeAlertError());
    const { proxyAwareFetch } = await loadProxyFetch();

    const pinned = { close: vi.fn(async () => {}) };
    await expect(
      proxyAwareFetch("https://llm.harness.internal/img.png", { dispatcher: pinned }, { tlsInsecure: true })
    ).rejects.toThrow("fetch failed");

    expect(mocks.rawFetch).toHaveBeenCalledTimes(1);
    // No agent of our own was built at all: the pinned transport stayed in place.
    expect(mocks.agentOptions).toHaveLength(0);
  });

  it("does not replay a stream body", async () => {
    mocks.rawFetch.mockRejectedValue(handshakeAlertError());
    const { proxyAwareFetch } = await loadProxyFetch();

    const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{}")); controller.close(); } });
    await expect(proxyAwareFetch("https://llm.harness.internal/x", { method: "POST", body, duplex: "half" })).rejects.toThrow("fetch failed");

    expect(mocks.rawFetch).toHaveBeenCalledTimes(1);
  });

  it("does not replay for an aborted caller", async () => {
    mocks.rawFetch.mockRejectedValue(handshakeAlertError());
    const { proxyAwareFetch } = await loadProxyFetch();

    await expect(
      proxyAwareFetch("https://llm.harness.internal/x", { body: "{}", signal: AbortSignal.abort() })
    ).rejects.toThrow("fetch failed");

    expect(mocks.rawFetch).toHaveBeenCalledTimes(1);
  });

  it("surfaces a caller abort during the retry as a cancellation", async () => {
    const abort = new DOMException("Aborted", "AbortError");
    mocks.rawFetch
      .mockRejectedValueOnce(handshakeAlertError())
      .mockRejectedValueOnce(abort);
    const { proxyAwareFetch } = await loadProxyFetch();

    // Not the original TLS error: the chat lane maps AbortError to a client
    // cancellation and must not cool the account down for it.
    await expect(proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" })).rejects.toThrow("Aborted");
    expect(mocks.rawFetch).toHaveBeenCalledTimes(2);
  });
});

describe("operator overrides", () => {
  it("honours a pinned curve and does not fall back from it", async () => {
    process.env.NINEROUTER_TLS_ECDH_CURVE = "P-256";
    mocks.rawFetch.mockRejectedValue(handshakeAlertError());
    const { proxyAwareFetch } = await loadProxyFetch();

    await expect(proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" })).rejects.toThrow("fetch failed");

    expect(requestCurve(0)).toBe("P-256");
    expect(mocks.rawFetch).toHaveBeenCalledTimes(1);
  });

  it("passes an operator-pinned curve value through to the agent", async () => {
    process.env.NINEROUTER_TLS_ECDH_CURVE = "unset";
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));
    const { proxyAwareFetch } = await loadProxyFetch();

    await proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" });

    // The value is forwarded verbatim. (A pin applies to every host and disables
    // alternation, so a pinned "unset" can never share a cache slot with an agent
    // that has no curve option — the sentinel in the key is defence in depth.)
    expect(mocks.agentOptions).toHaveLength(1);
    expect(requestCurve(0)).toBe("unset");
  });
});

describe("curve cache eviction", () => {
  it("evicts the oldest learned lane instead of dropping every learned set", async () => {
    const { MEMORY_CONFIG } = await import("../../open-sse/config/runtimeConfig.js");
    const cap = MEMORY_CONFIG.curveHostCacheMaxSize;
    // Every request fails once and succeeds on the alternate set, so each lane
    // learns the narrow curve.
    let calls = 0;
    mocks.rawFetch.mockImplementation(async () => {
      calls += 1;
      if (calls % 2 === 1) throw handshakeAlertError();
      return new Response("ok", { status: 200 });
    });
    const { proxyAwareFetch } = await loadProxyFetch();

    for (let i = 0; i <= cap; i++) {
      await proxyAwareFetch(`https://learned-${i}.internal/x`, { body: "{}" });
    }

    // From here on every request succeeds on its first attempt.
    mocks.rawFetch.mockReset();
    mocks.rawFetch.mockResolvedValue(new Response("ok", { status: 200 }));

    // The newest learned lane survived…
    await proxyAwareFetch(`https://learned-${cap}.internal/x`, { body: "{}" });
    expect(requestCurve(-1)).toBeUndefined();

    // …a lane near the oldest but not the evicted one survived too — an
    // all-or-nothing clear would have dropped it…
    await proxyAwareFetch("https://learned-1.internal/x", { body: "{}" });
    expect(requestCurve(-1)).toBeUndefined();

    // …and only the oldest was evicted, falling back to the policy its name implies.
    await proxyAwareFetch("https://learned-0.internal/x", { body: "{}" });
    expect(requestCurve(-1)).toBe("X25519:P-256:P-384");
  });
});

describe("curve policy introspection", () => {
  it("reports the set a URL would use, per host", async () => {
    const { curvePolicyForUrl } = await loadProxyFetch();

    expect(curvePolicyForUrl("https://api.anthropic.com/v1/messages")).toBe("X25519");
    expect(curvePolicyForUrl("https://llm.harness.internal/v1/chat/completions")).toBe("X25519:P-256:P-384");
    // The lane only changes which learned set applies, never the host policy.
    expect(curvePolicyForUrl("https://llm.harness.internal/v1", "http://127.0.0.1:8080")).toBe("X25519:P-256:P-384");
  });
});

describe("cooldown cache eviction", () => {
  it("evicts the oldest cooled-down lane instead of clearing every cooldown", async () => {
    const { MEMORY_CONFIG } = await import("../../open-sse/config/runtimeConfig.js");
    const cap = MEMORY_CONFIG.curveHostCacheMaxSize;
    mocks.rawFetch.mockRejectedValue(handshakeAlertError());
    const { proxyAwareFetch } = await loadProxyFetch();

    // Every lane fails both curve sets and enters cooldown.
    for (let i = 0; i < cap + 1; i++) {
      await expect(proxyAwareFetch(`https://cool-${i}.internal/x`, { body: "{}" })).rejects.toThrow("fetch failed");
    }

    // The newest lane is still cooling down: one attempt, no second handshake.
    let calls = mocks.rawFetch.mock.calls.length;
    await expect(proxyAwareFetch(`https://cool-${cap}.internal/x`, { body: "{}" })).rejects.toThrow("fetch failed");
    expect(mocks.rawFetch.mock.calls.length - calls).toBe(1);

    // A lane near the oldest but not the evicted one is still cooling too, which
    // an all-or-nothing clear would have broken.
    calls = mocks.rawFetch.mock.calls.length;
    await expect(proxyAwareFetch("https://cool-1.internal/x", { body: "{}" })).rejects.toThrow("fetch failed");
    expect(mocks.rawFetch.mock.calls.length - calls).toBe(1);

    // The oldest lane was evicted: it pays the alternate attempt again.
    calls = mocks.rawFetch.mock.calls.length;
    await expect(proxyAwareFetch("https://cool-0.internal/x", { body: "{}" })).rejects.toThrow("fetch failed");
    expect(mocks.rawFetch.mock.calls.length - calls).toBe(2);
  });
});

describe("transport classification", () => {
  it("never treats a refused handshake as a dead pooled socket", async () => {
    const err = handshakeAlertError();
    err.message = "fetch failed: socket hang up";
    mocks.rawFetch.mockRejectedValue(err);
    const { proxyAwareFetch } = await loadProxyFetch();

    await expect(proxyAwareFetch("https://llm.harness.internal/x", { body: "{}" })).rejects.toThrow("fetch failed");
    // Two curve sets, and no third attempt from the stale-socket replay even
    // though the message matches a stale-socket substring.
    expect(mocks.rawFetch).toHaveBeenCalledTimes(2);
  });

  it("classifies a mid-stream refusal as a socket error, not a handshake refusal", async () => {
    const { isStaleSocketError } = await loadProxyFetch();
    expect(isStaleSocketError(midStreamAlertError())).toBe(true);
    expect(isStaleSocketError(handshakeAlertError())).toBe(false);
  });
});

describe("handshake alert reporting", () => {
  it("explains that a refused handshake is not a trust problem", async () => {
    const { describeFetchError } = await import("../../src/app/api/providers/[id]/test/testUtils.js");
    const text = describeFetchError(handshakeAlertError());
    expect(text).toContain("refused the TLS handshake");
    expect(text).toContain("no shared TLS parameters");
  });

  it("still names the certificate problems it knows", async () => {
    const { describeFetchError } = await import("../../src/app/api/providers/[id]/test/testUtils.js");
    const err = new Error("fetch failed");
    err.cause = { code: "DEPTH_ZERO_SELF_SIGNED_CERT" };
    expect(describeFetchError(err)).toContain("self-signed certificate");
  });
});
