import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let adapter;
let PUT;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-overrides-race-"));
  process.env.DATA_DIR = tempDir;
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  adapter = await getAdapter();
  ({ PUT } = await import("../../src/app/api/providers/[id]/overrides/route.js"));
  await db.updateSettings({ providerOverrides: {}, unrelatedSetting: "keep-me" });
});

afterEach(() => {
  adapter?.close?.();
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

function put(id, header, value) {
  return PUT(
    new Request(`http://localhost/api/providers/${id}/overrides`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ headers: { [header]: value } }),
    }),
    { params: Promise.resolve({ id }) },
  );
}

describe("provider override atomic merge", () => {
  it("does not lose concurrent updates for different providers", async () => {
    const responses = await Promise.all([
      put("openai", "X-OpenAI-Test", "one"),
      put("anthropic", "X-Anthropic-Test", "two"),
    ]);
    expect(responses.every((response) => response.status === 200)).toBe(true);

    const settings = await db.getSettings();
    expect(settings.providerOverrides).toEqual({
      openai: { headers: { "X-OpenAI-Test": "one" } },
      anthropic: { headers: { "X-Anthropic-Test": "two" } },
    });
    expect(settings.unrelatedSetting).toBe("keep-me");
  });

  it("stores aliases under the canonical provider key", async () => {
    const response = await put("el", "X-ElevenLabs-Test", "yes");
    expect(response.status).toBe(200);
    const settings = await db.getSettings();
    expect(settings.providerOverrides.elevenlabs).toEqual({ headers: { "X-ElevenLabs-Test": "yes" } });
    expect(settings.providerOverrides.el).toBeUndefined();
  });
});
