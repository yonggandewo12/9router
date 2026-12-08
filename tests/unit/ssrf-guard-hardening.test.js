import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Regression coverage for #3714: the SSRF guard's literal-hostname/IP checks
// matched specific textual representations rather than the underlying address,
// so a different (but equivalent) representation slipped through. Each case
// below is a bypass the issue reported, or one found while fixing it.

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns", () => ({
  default: { promises: { lookup: lookupMock } },
  promises: { lookup: lookupMock },
}));

const { assertPublicUrl, assertPublicUrlResolved, fetchPublic } = await import("../../src/shared/utils/ssrfGuard.js");

describe("assertPublicUrl: literal hostname/IP bypasses from #3714", () => {
  it("blocks a trailing-dot FQDN the same as the bare hostname", () => {
    expect(() => assertPublicUrl("http://localhost/")).toThrow();
    expect(() => assertPublicUrl("http://localhost./")).toThrow();
    expect(() => assertPublicUrl("http://LOCALHOST./")).toThrow();
  });

  it("blocks IPv4-mapped IPv6 loopback regardless of which textual form the URL parser picks", () => {
    // WHATWG URL parsing normalizes dotted-decimal IPv4-in-IPv6 to hex form —
    // the original regex only matched the dotted form.
    expect(() => assertPublicUrl("http://[::ffff:127.0.0.1]/")).toThrow();
    expect(() => assertPublicUrl("http://[::ffff:7f00:1]/")).toThrow(); // hex form directly
    expect(() => assertPublicUrl("http://[0000::ffff:127.0.0.1]/")).toThrow();
  });

  it("blocks IPv4-mapped IPv6 cloud metadata address (169.254.169.254)", () => {
    expect(() => assertPublicUrl("http://[::ffff:169.254.169.254]/")).toThrow();
    expect(() => assertPublicUrl("http://[::ffff:a9fe:a9fe]/")).toThrow(); // hex form
  });

  it("blocks other loopback/private/link-local/ULA IPv6 forms", () => {
    for (const url of [
      "http://[::1]/",
      "http://[::127.0.0.1]/",
      "http://[fe80::1]/",
      "http://[fc00::1]/",
      "http://[fd12:3456::1]/",
      "http://[64:ff9b::127.0.0.1]/", // NAT64 well-known prefix embedding a private IPv4
    ]) {
      expect(() => assertPublicUrl(url), url).toThrow();
    }
  });

  it("blocks alternate IPv4 literal encodings (already normalized by the URL parser)", () => {
    for (const url of ["http://127.1/", "http://0177.0.0.1/", "http://2130706433/", "http://0x7f.0.0.1/"]) {
      expect(() => assertPublicUrl(url), url).toThrow();
    }
  });

  it("still allows public hosts, including public IPv6", () => {
    expect(() => assertPublicUrl("https://api.openai.com/v1/models")).not.toThrow();
    expect(() => assertPublicUrl("http://8.8.8.8/")).not.toThrow();
    expect(() => assertPublicUrl("https://[2001:4860:4860::8888]/")).not.toThrow();
  });
});

describe("assertPublicUrlResolved: DNS-resolving hostname bypass from #3714", () => {
  beforeEach(() => {
    lookupMock.mockReset();
  });

  it("blocks a hostname that resolves to a loopback address (nip.io-style wildcard DNS)", async () => {
    lookupMock.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    await expect(assertPublicUrlResolved("http://127.0.0.1.nip.io/")).rejects.toThrow();
  });

  it("blocks a hostname that resolves to a private range even if one of several addresses is public", async () => {
    lookupMock.mockResolvedValue([{ address: "203.0.113.5", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    await expect(assertPublicUrlResolved("http://multi-a-record.example.test/")).rejects.toThrow();
  });

  it("blocks a hostname that resolves to a blocked IPv6 address", async () => {
    lookupMock.mockResolvedValue([{ address: "::1", family: 6 }]);
    await expect(assertPublicUrlResolved("http://evil.example.test/")).rejects.toThrow();
  });

  it("allows a hostname that resolves only to public addresses", async () => {
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    await expect(assertPublicUrlResolved("https://example.com/")).resolves.not.toThrow();
  });

  it("fails closed when DNS resolution rejects", async () => {
    lookupMock.mockRejectedValue(new Error("dns unavailable"));
    await expect(assertPublicUrlResolved("https://public.example.test/")).rejects.toThrow(/resolution failed/i);
  });

  it("skips DNS lookup entirely for literal IP hosts (already covered by the sync check)", async () => {
    await expect(assertPublicUrlResolved("http://127.0.0.1/")).rejects.toThrow();
    expect(lookupMock).not.toHaveBeenCalled();
  });
});

describe("fetchPublic: redirect-target re-validation from #3714", () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });
  beforeEach(() => {
    lookupMock.mockReset();
    // These tests exercise redirect-chasing, not DNS behavior — give every
    // synthetic *.example.test hostname a default public resolution so it
    // doesn't get blocked (or throw on an unmocked undefined return) before
    // reaching the redirect logic under test.
    lookupMock.mockResolvedValue([{ address: "203.0.113.10", family: 4 }]);
  });

  it("pins the validated DNS answer into the direct dispatcher", async () => {
    global.fetch = vi.fn(async () => new Response("ok", { status: 200 }));
    const res = await fetchPublic("https://public.example.test/");
    expect(await res.text()).toBe("ok");
    expect(global.fetch.mock.calls[0][1].dispatcher).toBeDefined();
  });

  it("blocks a redirect from a validated public URL to an internal target", async () => {
    global.fetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { Location: "http://127.0.0.1:9999/admin" },
    }));

    await expect(fetchPublic("https://public.example.test/redirect")).rejects.toThrow();
    expect(global.fetch).toHaveBeenCalledTimes(1); // never followed the redirect
  });

  it("follows a redirect chain of public URLs, re-validating each hop", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://hop2.example.test/" } }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const res = await fetchPublic("https://hop1.example.test/");
    expect(await res.text()).toBe("ok");
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[1][0]).toBe("https://hop2.example.test/");
  });

  it("cancels each redirect response body before following or rejecting", async () => {
    const cancelled = [];
    const redirect = (location) => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("redirect body")); },
      cancel() { cancelled.push(location); },
    }), { status: 302, headers: { Location: location } });

    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirect("https://hop2.example.test/"))
      .mockResolvedValueOnce(redirect("http://127.0.0.1:9999/admin"));

    await expect(fetchPublic("https://hop1.example.test/")).rejects.toThrow();
    expect(cancelled).toEqual(["https://hop2.example.test/", "http://127.0.0.1:9999/admin"]);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it("bounds the redirect chain instead of looping forever", async () => {
    global.fetch = vi.fn(async (url) => new Response(null, {
      status: 302,
      headers: { Location: url === "https://loop.example.test/a" ? "https://loop.example.test/b" : "https://loop.example.test/a" },
    }));

    await expect(fetchPublic("https://loop.example.test/a", {}, { maxRedirects: 3 })).rejects.toThrow(/too many redirects/i);
  });

  it("rejects the initial URL before ever calling fetch", async () => {
    global.fetch = vi.fn();
    await expect(fetchPublic("http://127.0.0.1/steal")).rejects.toThrow();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("allows a trusted (deployment-configured) internal origin", async () => {
    global.fetch = vi.fn(async () => new Response("ok", { status: 200 }));

    const res = await fetchPublic("http://localhost:8888/search", {}, {
      trustedOrigins: ["http://localhost:8888"],
    });

    expect(await res.text()).toBe("ok");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("still blocks a redirect out of a trusted origin to a different internal host", async () => {
    global.fetch = vi.fn(async () => new Response(null, {
      status: 302,
      headers: { Location: "http://127.0.0.1:22/" },
    }));

    await expect(fetchPublic("http://localhost:8888/search", {}, {
      trustedOrigins: ["http://localhost:8888"],
    })).rejects.toThrow(/Blocked URL/);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("ignores a trusted origin that does not match the request origin", async () => {
    global.fetch = vi.fn();
    await expect(fetchPublic("http://169.254.169.254/latest/meta-data", {}, {
      trustedOrigins: ["http://localhost:8888"],
    })).rejects.toThrow(/Blocked URL/);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("fetchPublic: redirect request reconstruction", () => {
  const originalFetch = global.fetch;
  const authHeaders = {
    Authorization: "Bearer test-credential",
    Cookie: "session=test-session",
    "Proxy-Authorization": "Basic test-proxy-credential",
    "X-API-Key": "test-api-key",
    Accept: "application/json",
    "X-Keep": "keep-me",
  };

  function redirectedInit(status, location) {
    return new Response(null, { status, headers: { Location: location } });
  }

  function headersOf(init) {
    return new Headers(init.headers);
  }

  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: "203.0.113.10", family: 4 }]);
  });

  afterEach(() => { global.fetch = originalFetch; });

  it.each([301, 302, 303])("rewrites HTTP %s redirects to GET without body headers", async (status) => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectedInit(status, "/next"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const init = {
      method: "POST",
      body: JSON.stringify({ ping: true }),
      headers: { ...authHeaders, "Content-Type": "application/json", "Content-Length": "15" },
    };

    await fetchPublic("https://public.example.test/start", init);

    const [, nextInit] = global.fetch.mock.calls[1];
    expect(nextInit.method).toBe("GET");
    expect(nextInit.body).toBeUndefined();
    expect(headersOf(nextInit).get("content-type")).toBeNull();
    expect(headersOf(nextInit).get("content-length")).toBeNull();
    expect(headersOf(nextInit).get("authorization")).toBe("Bearer test-credential");
    expect(init.method).toBe("POST");
    expect(init.body).toContain("ping");
  });

  it.each([307, 308])("preserves a replayable body and method across same-origin HTTP %s", async (status) => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectedInit(status, "/next"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const body = JSON.stringify({ ping: true });

    await fetchPublic("https://public.example.test/start", {
      method: "POST",
      body,
      headers: { ...authHeaders, "Content-Type": "application/json" },
    });

    const [, nextInit] = global.fetch.mock.calls[1];
    expect(nextInit.method).toBe("POST");
    expect(nextInit.body).toBe(body);
    expect(headersOf(nextInit).get("content-type")).toBe("application/json");
    expect(headersOf(nextInit).get("authorization")).toBe("Bearer test-credential");
  });

  it("strips authorization, cookie and proxy authorization on cross-origin redirects", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectedInit(302, "https://other.example.test/next"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));
    const headers = new Headers(authHeaders);

    await fetchPublic("https://public.example.test/start", { method: "POST", body: "ping", headers });

    const [, nextInit] = global.fetch.mock.calls[1];
    const nextHeaders = headersOf(nextInit);
    expect(nextHeaders.get("authorization")).toBeNull();
    expect(nextHeaders.get("cookie")).toBeNull();
    expect(nextHeaders.get("proxy-authorization")).toBeNull();
    expect(nextHeaders.get("x-api-key")).toBeNull();
    expect(nextHeaders.get("x-keep")).toBeNull();
    expect(nextHeaders.get("accept")).toBe("application/json");
    expect(headers.get("authorization")).toBe("Bearer test-credential");
  });

  it("keeps a replayable 307 body but strips credentials when the origin changes", async () => {
    global.fetch = vi.fn()
      .mockResolvedValueOnce(redirectedInit(307, "https://other.example.test/next"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    await fetchPublic("https://public.example.test/start", {
      method: "POST",
      body: "replay-me",
      headers: authHeaders,
    });

    const [, nextInit] = global.fetch.mock.calls[1];
    expect(nextInit.method).toBe("POST");
    expect(nextInit.body).toBe("replay-me");
    expect(headersOf(nextInit).get("authorization")).toBeNull();
    expect(headersOf(nextInit).get("cookie")).toBeNull();
    expect(headersOf(nextInit).get("proxy-authorization")).toBeNull();
    expect(headersOf(nextInit).get("x-api-key")).toBeNull();
    expect(headersOf(nextInit).get("x-keep")).toBeNull();
    expect(headersOf(nextInit).get("accept")).toBe("application/json");
  });

  it.each([307, 308])("cancels and rejects a non-replayable body on HTTP %s", async (status) => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    global.fetch = vi.fn().mockResolvedValue({
      status,
      headers: new Headers({ Location: "https://other.example.test/next" }),
      body: { cancel },
    });
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("stream")); },
    });

    await expect(fetchPublic("https://public.example.test/start", { method: "POST", body }))
      .rejects.toThrow(/replay|stream/i);
    expect(cancel).toHaveBeenCalledOnce();
    expect(global.fetch).toHaveBeenCalledOnce();
  });
});
