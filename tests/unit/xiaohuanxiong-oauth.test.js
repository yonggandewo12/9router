import { describe, expect, it, beforeEach, vi } from "vitest";
import {
  registerXiaohuanxiongSession,
  getXiaohuanxiongSessionStatus,
  receiveXiaohuanxiongCallback,
  takeXiaohuanxiongCode,
  clearXiaohuanxiongSession,
  buildXiaohuanxiongAuthorizeUrl,
  exchangeXiaohuanxiongCode,
} from "../../src/lib/oauth/providers/xiaohuanxiong.js";
import { XIAOHUANXIONG_CONFIG } from "../../src/lib/oauth/constants/oauth.js";

const STATE = "a".repeat(64);

describe("xiaohuanxiong browser authorization", () => {
  beforeEach(() => {
    clearXiaohuanxiongSession(STATE);
    vi.restoreAllMocks();
  });

  it("builds the desktop authorize URL with a loopback redirect and state", () => {
    const url = new URL(buildXiaohuanxiongAuthorizeUrl("http://127.0.0.1:41234/auth/callback", STATE));
    expect(`${url.origin}${url.pathname}`).toBe("https://xiaohuanxiong.com/authorize");
    expect(url.searchParams.get("login_source")).toBe("desktop");
    expect(url.searchParams.get("appname")).toBe("商汤小浣熊客户端");
    expect(url.searchParams.get("desktop_callback")).toBe("loopback");
    expect(url.searchParams.get("redirect")).toBe("http://127.0.0.1:41234/auth/callback");
    expect(url.searchParams.get("state")).toBe(STATE);
  });

  it("only accepts a callback for a registered state, once", () => {
    expect(receiveXiaohuanxiongCallback(STATE, "code-1")).toBe(false);
    registerXiaohuanxiongSession(STATE);
    expect(receiveXiaohuanxiongCallback(STATE, "")).toBe(false);
    expect(getXiaohuanxiongSessionStatus(STATE).status).toBe("error");
    clearXiaohuanxiongSession(STATE);
    registerXiaohuanxiongSession(STATE);
    expect(receiveXiaohuanxiongCallback(STATE, "code-1")).toBe(true);
    expect(receiveXiaohuanxiongCallback(STATE, "code-2")).toBe(false);
    expect(getXiaohuanxiongSessionStatus(STATE)).toEqual({ status: "done", error: null });
    expect(takeXiaohuanxiongCode(STATE)).toBe("code-1");
    // One-time consumption: a duplicate /exchange must not reuse the burned code.
    expect(takeXiaohuanxiongCode(STATE)).toBeNull();
  });

  it("rejects malformed states", () => {
    expect(registerXiaohuanxiongSession("short")).toBe(false);
    expect(registerXiaohuanxiongSession("A".repeat(64))).toBe(false);
  });

  it("exchanges the code at the desktop auth endpoint and returns the bearer token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        code: 0,
        data: {
          access_token: "access-1",
          refresh_token: "refresh-1",
          office_identity: JSON.stringify({ email: "user@example.com", name: "tester" }),
          office_org_name: "org",
        },
      }),
    });
    vi.doMock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));
    const { exchangeXiaohuanxiongCode: exchangeWithMock } = await import("../../src/lib/oauth/providers/xiaohuanxiong.js?fresh");
    const result = await exchangeWithMock("code-1");
    expect(result).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      email: "user@example.com",
      name: "tester",
      orgName: "org",
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${XIAOHUANXIONG_CONFIG.authApiUrl}/login_with_authorization_code`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ authorization_code: "code-1" });
  });

  it("surfaces a rejected exchange instead of storing a bad token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ code: 40001, message: "code expired" }),
    });
    vi.doMock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));
    const { exchangeXiaohuanxiongCode: exchangeWithMock } = await import("../../src/lib/oauth/providers/xiaohuanxiong.js?reject");
    await expect(exchangeWithMock("bad")).rejects.toThrow("code expired");
  });
});

describe("xiaohuanxiong live model catalog", () => {
  it("uses measured windows where the upstream catalog is wrong", async () => {
    const { resolveXiaohuanxiongModels } = await import("../../open-sse/services/xiaohuanxiongModels.js");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ code: 0, data: { categories: [{ type: "chat", models: [
        { model_name: "sn-sensenova-6-8-flash", params: { context_window: 256000 } },
        { model_name: "sn-glm-5-3-flash", params: { context_window: 1000000 } },
        { model_name: "sn-sensenova-6-9-flash", params: { context_window: 1000000 } },
      ] }] } }),
    });
    vi.doMock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));
    const result = await resolveXiaohuanxiongModels({ accessToken: "token" });
    expect(result.models.map((m) => m.capabilities.contextWindow)).toEqual([1048576, 1048576, 1048576]);
  });

  it("normalizes the account catalog without hardcoding a payload shape", async () => {
    const { resolveXiaohuanxiongModels } = await import("../../open-sse/services/xiaohuanxiongModels.js");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        code: 0,
        data: { categories: [{ type: "chat", models: [
          { model_name: "hy4-flash", params: { context_window: 1048576, max_tokens: 65536 }, tags: ["vision", "reasoning"] },
          { model_name: "glm-5.3" },
        ] }] },
      }),
    });
    vi.doMock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));
    const result = await resolveXiaohuanxiongModels(
      { accessToken: "token" },
    );
    expect(result.models.map(m => m.id)).toEqual(["hy4-flash", "glm-5.3"]);
    // The catalog lives next to the chat endpoint, not at a hardcoded host.
    expect(fetchMock.mock.calls[0][0]).toBe("https://xiaohuanxiong.com/api/web/llm/v2/model_catalog");
    expect(result.models[0].capabilities).toMatchObject({
      contextWindow: 1048576,
      maxOutput: 65536,
      vision: true,
      reasoning: true,
    });
  });
});

describe("xiaohuanxiong token refresh", () => {
  it("rotates the bearer token through the desktop /refresh endpoint", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ code: 0, data: { access_token: "access-2", refresh_token: "refresh-2" } }),
      text: async () => "",
    });
    vi.doMock("open-sse/services/tokenRefresh/request.js", () => ({ fetchTokenRefresh: fetchMock }));
    const { refreshXiaohuanxiongToken } = await import("../../open-sse/services/tokenRefresh/providers.js?refresh");
    const result = await refreshXiaohuanxiongToken("refresh-1");
    expect(result).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://xiaohuanxiong.com/api/web/auth/v1/refresh");
    expect(JSON.parse(init.body)).toEqual({ refresh_token: "refresh-1" });
  });

  it("reports a dead refresh token as invalid_grant", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => "expired" });
    vi.doMock("open-sse/services/tokenRefresh/request.js", () => ({ fetchTokenRefresh: fetchMock }));
    const { refreshXiaohuanxiongToken } = await import("../../open-sse/services/tokenRefresh/providers.js?refresh-dead");
    await expect(refreshXiaohuanxiongToken("dead")).resolves.toEqual({ error: "invalid_grant" });
  });
});
