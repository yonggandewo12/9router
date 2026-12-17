// Behavior-level coverage for the ChatGPT loopback callback proxy security:
//  - cross-origin callbacks are rejected (login-CSRF guard)
//  - an unmatched state cannot poison the host-wide issued client id
//  - a matched session remembers the issued client id
//  - invalid_client forgets the dead registration so re-login can re-register
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const oauth = vi.hoisted(() => ({ exchange: vi.fn() }));

vi.mock("../../src/lib/oauth/providers.js", () => ({
  exchangeTokens: oauth.exchange,
  generateAuthData: vi.fn(),
}));
vi.mock("@/models", () => ({
  createProviderConnection: vi.fn(async () => ({ id: "c1", email: "u@example.com" })),
  getProviderConnectionById: vi.fn(async () => null),
  updateProviderConnection: vi.fn(async () => ({ id: "c1" })),
}));
vi.mock("@/lib/localDb", () => ({ getSettings: vi.fn(async () => ({})), getProxyPools: vi.fn(async () => []) }));
vi.mock("@/lib/network/connectionProxy", () => ({
  pickProxyPoolId: vi.fn(() => null),
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));

const {
  startChatGptProxy,
  stopChatGptProxy,
  registerChatGptSession,
  getChatGptClientId,
  rememberChatGptClientId,
  forgetChatGptClientId,
} = await import("../../src/lib/oauth/utils/server.js");

const CALLBACK = "http://127.0.0.1:1456/auth/callback";
const granted = {
  accessToken: "at",
  refreshToken: "rt",
  expiresIn: 3600,
  isActive: true,
  providerSpecificData: { clientId: "oaiapp_real", scopes: ["chatgpt.tokens.use.direct"] },
};

async function hit(query, headers = {}) {
  const res = await fetch(`${CALLBACK}?${query}`, { headers, redirect: "manual" });
  return { status: res.status, text: await res.text() };
}

beforeEach(async () => {
  forgetChatGptClientId();
  oauth.exchange.mockReset();
  oauth.exchange.mockResolvedValue(granted);
  await startChatGptProxy();
});
afterEach(() => stopChatGptProxy());

describe("ChatGPT callback proxy — origin guard", () => {
  it("rejects a cross-origin callback with 403", async () => {
    registerChatGptSession({ state: "s1", codeVerifier: "v", redirectUri: CALLBACK, nonce: "n" });
    const res = await hit("code=c&state=s1&client_id=oaiapp_real", { Origin: "https://attacker.example" });
    expect(res.status).toBe(403);
    expect(res.text).toMatch(/Cross-origin/i);
    expect(oauth.exchange).not.toHaveBeenCalled();
  });

  it("allows a top-level navigation (no Origin)", async () => {
    registerChatGptSession({ state: "s2", codeVerifier: "v", redirectUri: CALLBACK, nonce: "n" });
    const res = await hit("code=c&state=s2&client_id=oaiapp_real");
    expect(res.status).toBe(200);
    expect(oauth.exchange).toHaveBeenCalledTimes(1);
  });
});

describe("ChatGPT callback proxy — client id poisoning", () => {
  it("does not remember a client id from an unmatched state", async () => {
    const res = await hit("code=c&state=unknown&client_id=oaiapp_evil");
    expect(res.status).toBe(400);
    expect(getChatGptClientId()).toBe("");
  });

  it("remembers the client id for a matched session", async () => {
    registerChatGptSession({ state: "s3", codeVerifier: "v", redirectUri: CALLBACK, nonce: "n" });
    await hit("code=c&state=s3&client_id=oaiapp_real");
    expect(getChatGptClientId()).toBe("oaiapp_real");
  });

  it("forgets the registration when the issuer rejects it (invalid_client)", async () => {
    rememberChatGptClientId("oaiapp_dead");
    registerChatGptSession({ state: "s4", codeVerifier: "v", redirectUri: CALLBACK, nonce: "n" });
    const err = new Error("invalid client");
    err.code = "invalid_client";
    oauth.exchange.mockRejectedValue(err);
    const res = await hit("code=c&state=s4&client_id=oaiapp_dead");
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/invalid client/i);
    expect(getChatGptClientId()).toBe("");
  });
});
