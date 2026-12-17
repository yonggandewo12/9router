// Behavior-level coverage for the ChatGPT OAuth exchange route:
//  - a pasted raw access token is refused (plan needs an OAuth grant with scopes)
//  - a grant without the plan scope returns an error, not a green success
//  - reconnect honors the activation reported by the grant (scope fixed/lost)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const oauth = vi.hoisted(() => ({ tokenData: null }));

vi.mock("next/server", () => ({
  NextResponse: { json: (body, init) => ({ status: init?.status || 200, body, json: async () => body }) },
}));
vi.mock("@/lib/oauth/providers", () => ({
  getProvider: vi.fn(),
  generateAuthData: vi.fn(),
  exchangeTokens: vi.fn(async () => oauth.tokenData),
  requestDeviceCode: vi.fn(),
  pollForToken: vi.fn(),
  extractCodexAccountInfo: vi.fn(() => ({})),
}));
vi.mock("@/lib/oauth/utils/server", async (importOriginal) => ({
  ...(await importOriginal()),
  getChatGptSessionStatus: vi.fn(() => ({
    status: "pending",
    redirectUri: "http://127.0.0.1:1456/auth/callback",
    codeVerifier: "v",
    nonce: "n",
  })),
  getChatGptClientId: vi.fn(() => "oaiapp_test"),
  rememberChatGptClientId: vi.fn(),
  resolveOAuthProxySelection: vi.fn(async () => ({ proxyPoolId: null, proxyOptions: null })),
}));

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let POST;

const PLAN = "chatgpt.tokens.use.direct";
const granted = (over = {}) => ({
  accessToken: "at",
  refreshToken: "rt",
  expiresIn: 3600,
  isActive: true,
  lastError: null,
  providerSpecificData: { clientId: "oaiapp_test", scopes: [PLAN] },
  ...over,
});

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-chatgpt-oauth-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  ({ POST } = await import("../../src/app/api/oauth/[provider]/[action]/route.js"));
});

beforeEach(async () => {
  oauth.tokenData = granted();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  // Isolate each test: drop any connections created by a previous case.
  for (const c of await db.getProviderConnections({ provider: "chatgpt" })) {
    await db.deleteProviderConnection(c.id);
  }
});

afterAll(() => {
  vi.restoreAllMocks();
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const post = (body) =>
  POST(
    new Request("http://localhost/api/oauth/chatgpt/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider: "chatgpt", action: "exchange" }) }
  );

describe("ChatGPT exchange — raw token import refused", () => {
  it("rejects a pasted eyJ access token with 400", async () => {
    const res = await post({ code: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig", state: "s" });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("CHATGPT_TOKEN_IMPORT_UNSUPPORTED");
    expect(await db.getProviderConnections({ provider: "chatgpt" })).toHaveLength(0);
  });
});

describe("ChatGPT exchange — plan scope gate", () => {
  it("returns 403 (not success) when the grant lacks the plan scope", async () => {
    oauth.tokenData = granted({ isActive: false, lastError: "ChatGPT plan usage was not authorized.", providerSpecificData: { clientId: "oaiapp_test", scopes: [] } });
    const res = await post({ code: "authcode", state: "s" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("PLAN_SCOPE_MISSING");
    const conns = await db.getProviderConnections({ provider: "chatgpt" });
    expect(conns).toHaveLength(1);
    expect(conns[0].testStatus).toBe("unavailable");
  });

  it("returns success when the plan scope is granted", async () => {
    const res = await post({ code: "authcode", state: "s" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const conns = await db.getProviderConnections({ provider: "chatgpt" });
    expect(conns[0].testStatus).toBe("active");
    expect(conns[0].isActive).toBe(true);
  });
});

describe("ChatGPT reconnect — activation follows the grant", () => {
  it("re-activates an inactive connection when the new grant has the plan scope", async () => {
    const old = await db.createProviderConnection({
      provider: "chatgpt",
      authType: "oauth",
      accessToken: "old",
      refreshToken: "oldrt",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      testStatus: "unavailable",
      providerSpecificData: { clientId: "oaiapp_test", scopes: [] },
    });
    await db.updateProviderConnection(old.id, { isActive: false });

    const res = await post({ code: "authcode", state: "s", reconnectConnectionId: old.id });
    expect(res.status).toBe(200);
    const after = await db.getProviderConnectionById(old.id);
    expect(after.isActive).toBe(true);
    expect(after.testStatus).toBe("active");
    expect(after.providerSpecificData.scopes).toEqual([PLAN]);
  });

  it("deactivates an active connection when the new grant loses the plan scope", async () => {
    const old = await db.createProviderConnection({
      provider: "chatgpt",
      authType: "oauth",
      accessToken: "old",
      refreshToken: "oldrt",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      testStatus: "active",
      providerSpecificData: { clientId: "oaiapp_test", scopes: [PLAN] },
    });
    oauth.tokenData = granted({ isActive: false, lastError: "not authorized", providerSpecificData: { clientId: "oaiapp_test", scopes: [] } });

    const res = await post({ code: "authcode", state: "s", reconnectConnectionId: old.id });
    expect(res.status).toBe(403);
    const after = await db.getProviderConnectionById(old.id);
    expect(after.isActive).toBe(false);
    expect(after.testStatus).toBe("unavailable");
  });
});
