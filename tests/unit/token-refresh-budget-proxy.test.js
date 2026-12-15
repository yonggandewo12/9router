import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));

import { dedupRefresh } from "../../open-sse/services/tokenRefresh/dedup.js";
import {
  refreshAccessToken,
  refreshClaudeOAuthToken,
  refreshCodexToken,
  refreshGoogleToken,
  refreshClineToken,
  refreshTraeToken,
  refreshCopilotToken,
  refreshMiniMaxCodeToken,
  refreshKiroToken,
} from "../../open-sse/services/tokenRefresh/providers.js";
import { refreshVertexToken, refreshTokenByProvider } from "../../open-sse/services/tokenRefresh.js";
import { generateDpopKey } from "../../open-sse/utils/dpop.js";
import { ChatGptExecutor } from "../../open-sse/executors/chatgpt.js";
import { GoogleAiPlanExecutor } from "../../open-sse/executors/google-ai-plan.js";

const proxyOptions = {
  connectionProxyEnabled: true,
  connectionProxyUrl: "http://127.0.0.1:8080",
  strictProxy: true,
};
const response = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json" },
});

beforeEach(() => {
  mocks.fetch.mockReset();
  mocks.fetch.mockResolvedValue(response({ access_token: "at", accessToken: "at", token: "copilot", data: { accessToken: "at" } }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("token refresh dedup retirement", () => {
  it("does not retain a completed soft failure", async () => {
    const fn = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ accessToken: "at" });
    expect(await dedupRefresh("soft-fail", "rt", fn)).toBeNull();
    expect(await dedupRefresh("soft-fail", "rt", fn)).toEqual({ accessToken: "at" });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("bounds a hung task and lets the next caller start a new one", async () => {
    vi.useFakeTimers();
    const fn = vi.fn(() => new Promise(() => {}));
    const first = dedupRefresh("hung", "rt", fn);
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(first).resolves.toBeNull();
    const retry = vi.fn(async () => ({ accessToken: "at" }));
    await expect(dedupRefresh("hung", "rt", retry)).resolves.toEqual({ accessToken: "at" });
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("aborts the upstream signal when dedup abandons a hung refresh", async () => {
    vi.useFakeTimers();
    let upstreamSignal;
    const fn = vi.fn(({ signal } = {}) => {
      upstreamSignal = signal;
      return new Promise(() => {});
    });
    const pending = dedupRefresh("hung-abort", "rt", fn);
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(pending).resolves.toBeNull();
    expect(upstreamSignal?.aborted).toBe(true);
  });

  it("fails closed on cross-egress reuse without double-rotating the token", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const fn = vi.fn(async () => { await gate; return { accessToken: "at" }; });
    const proxyOptions = {
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:8080",
      strictProxy: true,
    };
    const first = dedupRefresh("rotation-shared", "rt", fn, null, proxyOptions);
    const conflicting = dedupRefresh("rotation-shared", "rt", fn);
    const equivalent = dedupRefresh("rotation-shared", "rt", fn, null, { ...proxyOptions });
    await Promise.resolve();
    expect(fn).toHaveBeenCalledTimes(1);
    await expect(conflicting).resolves.toBeNull();
    release();
    await expect(first).resolves.toEqual({ accessToken: "at" });
    await expect(equivalent).resolves.toEqual({ accessToken: "at" });
  });
});

describe("token refresh proxy and deadlines", () => {
  it.each([
    ["generic", () => refreshAccessToken("claude", "rt-generic", {}, null, proxyOptions)],
    ["claude", () => refreshClaudeOAuthToken("rt-claude", null, proxyOptions)],
    ["codex", () => refreshCodexToken("rt-codex", null, proxyOptions)],
    ["google", () => refreshGoogleToken("rt-google", "client", "secret", null, proxyOptions)],
    ["cline", () => refreshClineToken("rt-cline", null, proxyOptions)],
    ["trae", () => refreshTraeToken("rt-trae", {}, null, "trae-enterprise", proxyOptions)],
    ["copilot", () => refreshCopilotToken("github-at", null, proxyOptions)],
    ["minimax", () => refreshMiniMaxCodeToken("minimax-code", "rt", null, proxyOptions)],
  ])("%s refresh uses proxyAwareFetch with connect and total signals", async (_name, run) => {
    await run();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [, init, proxy] = mocks.fetch.mock.calls[0];
    expect(proxy).toEqual(proxyOptions);
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal.aborted).toBe(false);
  });

  it("keeps strict pool intent on provider refresh calls", async () => {
    await refreshTokenByProvider("codex", {
      refreshToken: "rt-strict-pool",
      providerSpecificData: { connectionProxyPoolId: "pool-1", strictProxy: true },
    }, null);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][2]).toMatchObject({ proxyPoolId: "pool-1", strictProxy: true });
  });

  it("resolves a missing Kiro profile through the proxy with a bounded signal", async () => {
    const legacyFetch = vi.fn().mockResolvedValue(response({ profiles: [{ arn: "arn:legacy" }] }));
    vi.stubGlobal("fetch", legacyFetch);
    mocks.fetch
      .mockResolvedValueOnce(response({ accessToken: "kiro-new" }))
      .mockResolvedValueOnce(response({ profiles: [{ arn: "arn:aws:codewhisperer:us-east-1:1:profile/new" }] }));

    await expect(refreshKiroToken("rt-kiro-profile", { authMethod: "social" }, null, proxyOptions))
      .resolves.toMatchObject({ providerSpecificData: { profileArn: "arn:aws:codewhisperer:us-east-1:1:profile/new" } });

    expect(legacyFetch).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    const [url, init, proxy] = mocks.fetch.mock.calls[1];
    expect(url).toBe("https://codewhisperer.us-east-1.amazonaws.com/ListAvailableProfiles");
    expect(init.headers.Authorization).toBe("Bearer kiro-new");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(proxy).toEqual(proxyOptions);
  });

  it("keeps old call signatures working", async () => {
    const legacyFetch = vi.fn().mockResolvedValue(response({ access_token: "at", accessToken: "at" }));
    vi.stubGlobal("fetch", legacyFetch);
    await expect(refreshCodexToken("rt-legacy")).resolves.toMatchObject({ accessToken: "at" });
    expect(legacyFetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("times out response headers even when the transport ignores abort", async () => {
    vi.useFakeTimers();
    mocks.fetch.mockImplementation(() => new Promise(() => {}));
    const pending = refreshCodexToken("rt-headers");
    await vi.advanceTimersByTimeAsync(10_001);
    await expect(pending).resolves.toBeNull();
  });

  it("bounds the whole refresh, including a stalled response body", async () => {
    vi.useFakeTimers();
    mocks.fetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: () => new Promise(() => {}),
    });
    const pending = refreshCodexToken("rt-body");
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(pending).resolves.toBeNull();
  });

  it("threads connection proxy options through Vertex refresh", async () => {
    const { exportPKCS8 } = await import("jose");
    // A generated RSA key keeps this test offline while exercising the real JWT path.
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const private_key = await exportPKCS8(pair.privateKey);
    const sa = {
      type: "service_account",
      client_email: "offline@example.invalid",
      project_id: "offline",
      private_key,
    };
    mocks.fetch.mockResolvedValue(response({ access_token: "vertex-at", expires_in: 3600 }));
    await expect(refreshVertexToken(sa, null, proxyOptions)).resolves.toMatchObject({ accessToken: "vertex-at" });
    expect(mocks.fetch.mock.calls[0][2]).toEqual(proxyOptions);
  });

  it("threads connection proxy options through a ChatGPT plan refresh", async () => {
    mocks.fetch.mockResolvedValue(response({ access_token: "cg-at", refresh_token: "cg-rt-2", expires_in: 3600 }));
    // The stored connection carries no proxy fields: the executor's proxyOptions
    // argument is what has to reach the token POST.
    const credentials = {
      refreshToken: "rt-chatgpt-proxy",
      providerSpecificData: { clientId: "oaiapp_test" },
    };
    const result = await new ChatGptExecutor().refreshCredentials(credentials, null, proxyOptions);
    expect(result).toMatchObject({ accessToken: "cg-at" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][2]).toMatchObject({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:8080",
      strictProxy: true,
    });
  });

  it("threads connection proxy options through a Google AI plan refresh", async () => {
    const dpopJwk = await generateDpopKey();
    mocks.fetch.mockResolvedValue(response({ access_token: "gaip-at", refresh_token: "gaip-rt-2", expires_in: 3600 }));
    const credentials = {
      refreshToken: "rt-gaip-proxy",
      providerSpecificData: { dpopJwk },
    };
    const result = await new GoogleAiPlanExecutor().refreshCredentials(credentials, null, proxyOptions);
    expect(result).toMatchObject({ accessToken: "gaip-at" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][2]).toMatchObject({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:8080",
      strictProxy: true,
    });
  });

  it("threads connection proxy options through an OpenCode Console refresh", async () => {
    mocks.fetch.mockResolvedValue(response({ access_token: "oc-at", refresh_token: "oc-rt-2", expires_in: 3600 }));
    const credentials = {
      refreshToken: "rt-opencode-proxy",
      providerSpecificData: { connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:8080", strictProxy: true },
    };
    const result = await refreshTokenByProvider("opencode-go", credentials, null, proxyOptions);
    expect(result).toMatchObject({ accessToken: "oc-at" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][2]).toMatchObject({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://127.0.0.1:8080",
      strictProxy: true,
    });
  });
});
