import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));

import {
  clearQoderCatalog,
  resolveQoderModels,
} from "../../open-sse/services/qoderModels.js";
import {
  clearKiroModelCache,
  resolveKiroModels,
} from "../../open-sse/services/kiroModels.js";
import {
  clearClineModelCache,
  resolveClineModels,
  resolveClinepassModels,
} from "../../open-sse/services/clinepassModels.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});
const qoderCred = { provider: "qoder", accessToken: "jt-qoder", providerSpecificData: { userId: "u", machineId: "m" } };
const kiroCred = { accessToken: "kiro-at", providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/p" } };

beforeEach(() => {
  mocks.fetch.mockReset();
  clearQoderCatalog();
  clearKiroModelCache();
  clearClineModelCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Qoder caller isolation", () => {
  it("cancelling one caller does not abort the shared catalog task", async () => {
    let sharedSignal;
    mocks.fetch.mockImplementation(async (_url, init) => {
      sharedSignal = init.signal;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return json({ chat: [{ key: "auto", enable: true }] });
    });
    const controller = new AbortController();
    const first = resolveQoderModels(qoderCred, { signal: controller.signal });
    const second = resolveQoderModels(qoderCred);
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort(new Error("caller left"));
    await expect(first).resolves.toBeNull();
    await expect(second).resolves.toMatchObject({ models: [{ id: "auto" }] });
    expect(sharedSignal.aborted).toBe(false);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("a cancelled first caller cannot poison a later force refresh", async () => {
    const controller = new AbortController();
    controller.abort();
    mocks.fetch.mockResolvedValue(json({ chat: [{ key: "auto", enable: true }] }));
    await expect(resolveQoderModels(qoderCred, { signal: controller.signal })).resolves.toBeNull();
    await expect(resolveQoderModels(qoderCred, { forceRefresh: true })).resolves.toMatchObject({ fetched: true });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("Kiro catalog singleflight", () => {
  it("coalesces cold callers and forced refreshes", async () => {
    mocks.fetch.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return json({ models: [{ modelId: "auto", modelName: "Auto" }] });
    });
    const [a, b, c] = await Promise.all([
      resolveKiroModels(kiroCred),
      resolveKiroModels(kiroCred),
      resolveKiroModels(kiroCred, { forceRefresh: true }),
    ]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("bounds a stalled response body with the same total deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let fetchSignal;
    mocks.fetch.mockImplementation((_url, init) => {
      fetchSignal = init.signal;
      return new Response(new ReadableStream({
        start(controller) {
          init.signal.addEventListener("abort", () => {
            controller.error(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        },
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const pending = resolveKiroModels(kiroCred);
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(pending).resolves.toBeNull();
    expect(fetchSignal.aborted).toBe(true);
  });

  it("bounds negative-cache entries across rotating tokens", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mocks.fetch.mockResolvedValue(json({}, 503));
    for (let i = 0; i < 65; i++) {
      await expect(resolveKiroModels({ accessToken: `rotating-${i}` })).resolves.toBeNull();
    }
    expect(mocks.fetch).toHaveBeenCalledTimes(65);
    await expect(resolveKiroModels({ accessToken: "rotating-0" })).resolves.toBeNull();
    expect(mocks.fetch).toHaveBeenCalledTimes(66);
  });

  it("negative-caches failures and retries after expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mocks.fetch.mockResolvedValue(json({}, 503));
    await expect(resolveKiroModels(kiroCred)).resolves.toBeNull();
    await expect(resolveKiroModels(kiroCred)).resolves.toBeNull();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 30_001);
    mocks.fetch.mockResolvedValue(json({ models: [{ modelId: "auto" }] }));
    await expect(resolveKiroModels(kiroCred)).resolves.toMatchObject({ rawModels: [{ modelId: "auto" }] });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("Cline bounded catalog caching", () => {
  it("shares cold requests and fetches both feeds concurrently", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const fetchMock = vi.fn(async (url) => {
      await gate;
      return json(String(url).endsWith("/models")
        ? [{ id: "cline-pass/a" }, { id: "paid/a" }]
        : { free: [{ id: "cline-free/a" }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const pending = Promise.all([
      resolveClineModels({ accessToken: "cline-token" }),
      resolveClineModels({ accessToken: "cline-token" }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    release();
    const [a, b] = await pending;
    expect(a).toBe(b);
    expect(a.models.map((m) => m.id)).toContain("cline-free/a");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await resolveClineModels({ accessToken: "cline-token" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("negative-caches a failed credential catalog without caching a permanent null", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(resolveClinepassModels({ accessToken: "cline-fail" })).resolves.toBeNull();
    await expect(resolveClinepassModels({ accessToken: "cline-fail" })).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
