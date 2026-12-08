import { beforeEach, describe, expect, it, vi } from "vitest";

const net = vi.hoisted(() => ({
  calls: [],
  handler: null,
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: async (url, options) => {
    net.calls.push({ url: String(url), options });
    return net.handler ? net.handler(String(url), options) : Response.json({ account: { uuid: "11111111-1111-1111-1111-111111111111" } });
  },
}));

const {
  ensureClaudeAccountIdentity,
  finalizeClaudeRequest,
  invalidateClaudeAccountIdentity,
  __claudeAccountIdentityCacheSizeForTest,
} = await import("../../open-sse/utils/claudeCloaking.js");

function credentials(connectionId, accessToken, refreshToken = `refresh-${connectionId}`) {
  return { connectionId, accessToken, refreshToken };
}

function accountUuid(body) {
  return JSON.parse(body.metadata.user_id).account_uuid;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

beforeEach(() => {
  net.calls = [];
  net.handler = null;
});

describe("Claude account identity cache", () => {
  it("deduplicates concurrent lookups for the same credential", async () => {
    const pending = deferred();
    net.handler = () => pending.promise;
    const creds = credentials("conn-same-token", "sk-ant-oat-same");

    const first = ensureClaudeAccountIdentity(creds);
    const second = ensureClaudeAccountIdentity(creds);

    expect(net.calls).toHaveLength(1);
    pending.resolve(Response.json({ account: { uuid: "22222222-2222-2222-2222-222222222222" } }));
    await Promise.all([first, second]);
    expect(__claudeAccountIdentityCacheSizeForTest()).toBe(1);
  });

  it("does not reuse the previous account uuid after a token change", async () => {
    const first = credentials("conn-token-change", "sk-ant-oat-first");
    await ensureClaudeAccountIdentity(first);

    const second = credentials("conn-token-change", "sk-ant-oat-second", "refresh-second");
    net.handler = () => Response.json({ account: { uuid: "33333333-3333-3333-3333-333333333333" } });
    await ensureClaudeAccountIdentity(second);

    const body = finalizeClaudeRequest({ messages: [{ role: "user", content: "hi" }] }, "claude", "claude", second);
    expect(accountUuid(body)).toBe("33333333-3333-3333-3333-333333333333");
    expect(net.calls).toHaveLength(2);
  });

  it("does not let an old pending lookup overwrite a newer credential", async () => {
    const oldLookup = deferred();
    const oldCreds = credentials("conn-race", "sk-ant-oat-old");
    net.handler = () => oldLookup.promise;
    const oldPending = ensureClaudeAccountIdentity(oldCreds);

    const newCreds = credentials("conn-race", "sk-ant-oat-new", "refresh-new");
    net.handler = () => Response.json({ account: { uuid: "44444444-4444-4444-4444-444444444444" } });
    await ensureClaudeAccountIdentity(newCreds);

    oldLookup.resolve(Response.json({ account: { uuid: "55555555-5555-5555-5555-555555555555" } }));
    await oldPending;

    const body = finalizeClaudeRequest({ messages: [{ role: "user", content: "hi" }] }, "claude", "claude", newCreds);
    expect(accountUuid(body)).toBe("44444444-4444-4444-4444-444444444444");
  });

  it("bounds the cache and evicts the least recently used entry", async () => {
    for (let i = 0; i < 300; i++) {
      await ensureClaudeAccountIdentity(credentials(`conn-cap-${i}`, `sk-ant-oat-cap-${i}`));
    }
    expect(__claudeAccountIdentityCacheSizeForTest()).toBeLessThanOrEqual(256);

    const before = net.calls.length;
    await ensureClaudeAccountIdentity(credentials("conn-cap-299", "sk-ant-oat-cap-299"));
    expect(net.calls).toHaveLength(before);
  });

  it("invalidates a connection so the next request performs a fresh lookup", async () => {
    const creds = credentials("conn-invalidate", "sk-ant-oat-invalidate");
    await ensureClaudeAccountIdentity(creds);
    invalidateClaudeAccountIdentity(creds.connectionId);
    await ensureClaudeAccountIdentity(creds);

    expect(net.calls).toHaveLength(2);
  });
});
