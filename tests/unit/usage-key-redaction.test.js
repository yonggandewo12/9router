import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let adapter;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-usage-redaction-"));
  process.env.DATA_DIR = tempDir;
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  adapter = await getAdapter();
});

afterEach(() => {
  adapter?.close?.();
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const KEY_A = "sk-shared-11111111-common-tail";
const KEY_B = "sk-shared-22222222-common-tail";

async function save(key, promptTokens) {
  await db.saveRequestUsage({
    timestamp: new Date().toISOString(),
    provider: "openai",
    model: "gpt-test",
    connectionId: "connection-test",
    apiKey: key,
    tokens: { prompt_tokens: promptTokens, completion_tokens: 1 },
    endpoint: "/v1/chat/completions",
    status: "ok",
  });
}

describe("usage API-key response redaction", () => {
  it("uses non-reversible live buckets even when two keys have the same mask", async () => {
    await save(KEY_A, 10);
    await save(KEY_B, 20);

    const stats = await db.getUsageStats("24h");
    const entries = Object.values(stats.byApiKey);
    const serialized = JSON.stringify(stats.byApiKey);

    expect(entries).toHaveLength(2);
    expect(entries.map((entry) => entry.promptTokens).sort((a, b) => a - b)).toEqual([10, 20]);
    expect(entries.every((entry) => entry.apiKeyMasked === "sk-share***tail")).toBe(true);
    expect(serialized).not.toContain(KEY_A);
    expect(serialized).not.toContain(KEY_B);
    expect(Object.keys(stats.byApiKey).every((key) => !key.includes(KEY_A) && !key.includes(KEY_B))).toBe(true);
  });

  it("writes hashed daily buckets and never returns raw legacy keys", async () => {
    await save(KEY_A, 10);
    await save(KEY_B, 20);

    const row = adapter.get("SELECT data FROM usageDaily LIMIT 1");
    expect(row.data).not.toContain(KEY_A);
    expect(row.data).not.toContain(KEY_B);

    // Simulate a rollup written by the vulnerable version. Reads must redact it
    // without requiring a destructive migration of usage history.
    const legacyKey = `${KEY_A}|gpt-test|openai`;
    const legacy = {
      requests: 1,
      byApiKey: {
        [legacyKey]: {
          requests: 1,
          promptTokens: 10,
          completionTokens: 1,
          cachedTokens: 0,
          cost: 0,
          rawModel: "gpt-test",
          provider: "openai",
          apiKey: KEY_A,
        },
      },
    };
    adapter.run("UPDATE usageDaily SET data = ?", [JSON.stringify(legacy)]);

    const stats = await db.getUsageStats("7d");
    expect(Object.values(stats.byApiKey)).toHaveLength(1);
    expect(JSON.stringify(stats.byApiKey)).not.toContain(KEY_A);
    expect(Object.keys(stats.byApiKey)[0]).not.toBe(legacyKey);
    expect(Object.values(stats.byApiKey)[0]).toMatchObject({
      requests: 1,
      promptTokens: 10,
      apiKeyMasked: "sk-share***tail",
      apiKeyKey: "sk-share***tail",
    });
  });

  it("merges legacy and current local-no-key buckets", async () => {
    await save(null, 10);
    const row = adapter.get("SELECT data FROM usageDaily LIMIT 1");
    const day = JSON.parse(row.data);
    day.byApiKey["local-no-key|gpt-test|openai"] = {
      requests: 1,
      promptTokens: 10,
      completionTokens: 1,
      rawModel: "gpt-test",
      provider: "openai",
    };
    adapter.run("UPDATE usageDaily SET data = ?", [JSON.stringify(day)]);

    const stats = await db.getUsageStats("7d");
    expect(Object.keys(stats.byApiKey)).toEqual(["local-no-key"]);
    expect(stats.byApiKey["local-no-key"]).toMatchObject({
      requests: 2,
      promptTokens: 20,
      keyName: "Local (No API Key)",
    });
  });

  it("hashes opaque legacy buckets even when their metadata is missing", async () => {
    await save(KEY_A, 10);
    adapter.run("UPDATE usageDaily SET data = ?", [JSON.stringify({
      requests: 1,
      byApiKey: { [KEY_A]: { requests: 1, promptTokens: 10 } },
    })]);

    const stats = await db.getUsageStats("7d");
    expect(Object.keys(stats.byApiKey)).toHaveLength(1);
    expect(Object.keys(stats.byApiKey)[0]).not.toBe(KEY_A);
    expect(JSON.stringify(stats.byApiKey)).not.toContain(KEY_A);
    expect(Object.values(stats.byApiKey)[0].keyName).toBe("Unknown API Key");
  });
});
