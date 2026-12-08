// Locks BaseExecutor.execute retry/fallback behavior (docs 04 GAP #1, docs 11 §7).
import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock the network layer so we can script upstream responses.
const fetchMock = vi.fn();
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const { BaseExecutor } = await import("../../open-sse/executors/base.js");
const { jitteredRetryDelayMs } = await import("../../open-sse/config/runtimeConfig.js");

describe("MiniMax Code response headers timeout", () => {
  it.each(["minimax-code", "minimax-code-global"])("applies the configured timeout to %s", async (provider) => {
    vi.stubEnv("FETCH_CONNECT_TIMEOUT_MS", "60000");
    vi.stubEnv("MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS", "180000");
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const { MinimaxCodeExecutor } = await import("../../open-sse/executors/minimax-code.js");
      const executor = new MinimaxCodeExecutor(provider);
      executor.config.retry = { 502: { attempts: 0 } };
      const request = { model: "MiniMax-M3", body: {}, stream: true, credentials: { accessToken: "test-token" } };
      fetchMock.mockImplementationOnce((_url, { signal }) => {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(res(200)), 90000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(signal.reason);
          }, { once: true });
        });
      });
      const result = executor.execute(request);
      await vi.advanceTimersByTimeAsync(90000);
      await expect(result).resolves.toHaveProperty("response.status", 200);

      fetchMock.mockImplementationOnce((_url, { signal }) => {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      });
      // Prove the CONFIGURED ceiling is in force rather than the 60s default: the
      // request must still be pending past FETCH_CONNECT_TIMEOUT_MS and only fail
      // at MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS. Asserting the abort text would
      // pin one runtime's wording (this fork's connectTimeoutGuard reports "fetch
      // connect timeout") and would still pass if the wrong timeout fired early.
      let rejectedAtMs = null;
      const pending = executor.execute(request).catch((error) => {
        rejectedAtMs = Date.now();
        return error;
      });
      await vi.advanceTimersByTimeAsync(60000);
      expect(rejectedAtMs).toBeNull();
      await vi.advanceTimersByTimeAsync(120000);
      const error = await pending;
      expect(error?.message).toMatch(/connect timeout|did not send response headers/i);
      expect(rejectedAtMs).not.toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

function res(status) {
  return { status, headers: { get: () => "" } };
}

function makeExec(config) {
  const ex = new BaseExecutor("test", config);
  // make headers trivial; credentials empty
  return ex;
}

const creds = { apiKey: "k" };

beforeEach(() => fetchMock.mockReset());

describe("BaseExecutor.execute — retry by status (config-driven)", () => {
  it("retries 502 `attempts` times then succeeds", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 3, delayMs: 0 } } });
    fetchMock
      .mockResolvedValueOnce(res(502))
      .mockResolvedValueOnce(res(502))
      .mockResolvedValueOnce(res(200));
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds });
    expect(out.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops after exhausting 502 attempts on a single url and throws", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 2, delayMs: 0 } } });
    fetchMock.mockResolvedValue(res(502));
    // single url: 1 initial + 2 retries = 3 calls, then returns the 502 response (no fallback url)
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds });
    expect(out.response.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("BaseExecutor.execute — baseUrls fallback", () => {
  it("falls over to the next url on 429 (shouldRetry)", async () => {
    const ex = makeExec({ baseUrls: ["https://a/api", "https://b/api"], retry: { 429: { attempts: 0 } } });
    fetchMock
      .mockResolvedValueOnce(res(429)) // url[0] → fallback
      .mockResolvedValueOnce(res(200)); // url[1] ok
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds });
    expect(out.response.status).toBe(200);
    expect(out.url).toBe("https://b/api");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("BaseExecutor.execute — network error retry/fallback", () => {
  it("maps network exception to 502 retry config", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 1, delayMs: 0 } } });
    fetchMock
      .mockImplementationOnce(async () => { throw new Error("ECONNRESET"); })
      .mockResolvedValueOnce(res(200));
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds });
    expect(out.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws when the only url fails with network error and no retries left", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 0 } } });
    // mockImplementationOnce (not persistent) avoids vitest flagging a reused rejection.
    fetchMock.mockImplementationOnce(async () => { throw new Error("boom"); });
    let thrown = null;
    try {
      await ex.execute({ model: "m", body: {}, stream: false, credentials: creds });
    } catch (e) {
      thrown = e;
    }
    expect(thrown?.message).toBe("boom");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("BaseExecutor.execute — computeRetryDelay hook veto", () => {
  it("only invokes computeRetryDelay when status has retry config", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 503: { attempts: 1, delayMs: 0 } } });
    ex.computeRetryDelay = vi.fn().mockResolvedValue(0);
    fetchMock.mockResolvedValueOnce(res(500));
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds });
    expect(out.response.status).toBe(500);
    expect(ex.computeRetryDelay).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("hook returning false skips retry (uses fallback path)", async () => {
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 429: { attempts: 5, delayMs: 0 } } });
    ex.computeRetryDelay = vi.fn().mockResolvedValue(false);
    fetchMock.mockResolvedValueOnce(res(429));
    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds });
    // hook vetoes retry → no fallback url → returns the 429 response as-is
    expect(out.response.status).toBe(429);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("retry backoff", () => {
  it("jitters the delay so concurrent clients do not retry in lockstep", () => {
    expect(jitteredRetryDelayMs(0, 1)).toBe(0);

    const first = Array.from({ length: 100 }, () => jitteredRetryDelayMs(3000, 1));
    expect(new Set(first).size).toBeGreaterThan(1);
    expect(Math.max(...first)).toBeLessThanOrEqual(3000);

    // exponential on the attempt number, capped so a chain cannot park a request
    expect(jitteredRetryDelayMs(3000, 10)).toBeLessThanOrEqual(30000);
  });

  it("cancels the discarded upstream body before retrying", async () => {
    const withBody = (status) => {
      const cancel = vi.fn(() => Promise.resolve());
      return { status, headers: { get: () => "" }, body: { cancel } };
    };
    const ex = makeExec({ baseUrl: "https://x/api", retry: { 502: { attempts: 2, delayMs: 0 } } });
    const dropped = withBody(502);
    const kept = withBody(200);
    fetchMock.mockResolvedValueOnce(dropped).mockResolvedValueOnce(kept);

    const out = await ex.execute({ model: "m", body: {}, stream: false, credentials: creds });

    expect(dropped.body.cancel).toHaveBeenCalledTimes(1);
    expect(out.response).toBe(kept);
    expect(kept.body.cancel).not.toHaveBeenCalled();
  });
});
