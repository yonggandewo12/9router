import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));

import { consumeClaudeResetGrant, getClaudeUsage } from "../../open-sse/services/usage/claude.js";
import { getKiroUsage } from "../../open-sse/services/usage/kiro.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json" },
});

beforeEach(() => { mocks.fetch.mockReset(); });
afterEach(() => vi.useRealTimers());

describe("Claude usage failure cache", () => {
  it("retries after a soft failure and only negative-caches briefly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    mocks.fetch.mockImplementation(async () => json({}, 500));
    const token = "claude-soft-failure";
    await expect(getClaudeUsage(token)).resolves.toMatchObject({ message: expect.any(String) });
    vi.setSystemTime(Date.now() + 5_001);
    mocks.fetch.mockResolvedValue(json({ five_hour: { utilization: 25, resets_at: null } }));
    await expect(getClaudeUsage(token)).resolves.toMatchObject({ quotas: { "session (5h)": { used: 25 } } });
    expect(mocks.fetch).toHaveBeenCalledTimes(3); // failed OAuth + settings, then successful OAuth
  });

  it("serves stale good data without retaining the failed promise", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const token = "claude-stale";
    mocks.fetch.mockResolvedValueOnce(json({ five_hour: { utilization: 10 } }));
    await getClaudeUsage(token);
    vi.setSystemTime(Date.now() + 301_000);
    mocks.fetch.mockResolvedValue(json({}, 500));
    await expect(getClaudeUsage(token)).resolves.toMatchObject({ quotas: { "session (5h)": { used: 10 } } });
    vi.setSystemTime(Date.now() + 5_001);
    mocks.fetch.mockResolvedValue(json({ five_hour: { utilization: 20 } }));
    await expect(getClaudeUsage(token)).resolves.toMatchObject({ quotas: { "session (5h)": { used: 20 } } });
  });

  it("negative cache expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const token = "claude-negative-ttl";
    mocks.fetch.mockResolvedValue(json({}, 500));
    await getClaudeUsage(token);
    const calls = mocks.fetch.mock.calls.length;
    await getClaudeUsage(token);
    expect(mocks.fetch.mock.calls.length).toBe(calls);
    vi.setSystemTime(Date.now() + 5_001);
    mocks.fetch.mockResolvedValue(json({ five_hour: { utilization: 30 } }));
    await expect(getClaudeUsage(token)).resolves.toMatchObject({ quotas: { "session (5h)": { used: 30 } } });
  });
  it("does not let an older forced request overwrite a newer cached result", async () => {
    const token = "claude-generation-cache";
    let resolveOld;
    let resolveNew;
    mocks.fetch
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    const oldRequest = getClaudeUsage(token, null, { force: true });
    const newRequest = getClaudeUsage(token, null, { force: true });

    resolveNew(json({ five_hour: { utilization: 20 } }));
    await newRequest;
    resolveOld(json({ five_hour: { utilization: 10 } }));
    await oldRequest;

    await expect(getClaudeUsage(token)).resolves.toMatchObject({ quotas: { "session (5h)": { used: 20 } } });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not let an older failure publish a negative cache over a newer success", async () => {
    const token = "claude-generation-negative";
    let rejectOld;
    let resolveNew;
    mocks.fetch
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNew = resolve; }));
    const oldRequest = getClaudeUsage(token, null, { force: true });
    const newRequest = getClaudeUsage(token, null, { force: true });

    resolveNew(json({ five_hour: { utilization: 20 } }));
    await newRequest;
    rejectOld(new Error("old request failed"));
    await oldRequest;

    await expect(getClaudeUsage(token)).resolves.toMatchObject({ quotas: { "session (5h)": { used: 20 } } });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it("advances the generation when a reset clears the usage cache", async () => {
    const token = "claude-generation-reset";
    let resolveOld;
    mocks.fetch
      .mockResolvedValueOnce(json({ five_hour: { utilization: 10 } }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce(json({ organization: { uuid: "org-1" } }))
      .mockResolvedValueOnce(json({ result: "reset" }))
      .mockResolvedValueOnce(json({ five_hour: { utilization: 30 } }));
    await getClaudeUsage(token);
    const oldRequest = getClaudeUsage(token, null, { force: true });
    await expect(consumeClaudeResetGrant(token, "grant-1")).resolves.toMatchObject({ ok: true });
    resolveOld(json({ five_hour: { utilization: 20 } }));
    await oldRequest;

    await expect(getClaudeUsage(token)).resolves.toMatchObject({ quotas: { "session (5h)": { used: 30 } } });
    expect(mocks.fetch).toHaveBeenCalledTimes(5);
  });
});

describe("Kiro usage request budget", () => {
  it("stops immediately after an authentication rejection", async () => {
    mocks.fetch.mockResolvedValue(json({}, 401));
    const result = await getKiroUsage("kiro-token", { authMethod: "idc" });
    expect(result.quotas).toEqual({});
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("puts a signal on every attempt and bounds the total serial sequence", async () => {
    vi.useFakeTimers();
    let observed = 0;
    mocks.fetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      observed++;
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }));
    const pending = getKiroUsage("kiro-token", { authMethod: "builder-id" });
    await vi.advanceTimersByTimeAsync(45_001);
    await expect(pending).resolves.toMatchObject({ quotas: {} });
    expect(observed).toBe(3);
    for (const [, init] of mocks.fetch.mock.calls) expect(init.signal.aborted).toBe(true);
  });
});
