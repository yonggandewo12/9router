import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sanitizeProviderDataField } from "../../src/lib/providerConnectionResponse.js";

const mocks = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
}));

vi.mock("next/server", () => ({ NextResponse: { json: (body, init = {}) => Response.json(body, init) } }));
vi.mock("@/models", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getProviderConnectionById: mocks.getProviderConnectionById,
    updateProviderConnection: mocks.updateProviderConnection,
  };
});

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let adapter;
let actualGetProviderConnectionById;
let PUT;

beforeEach(async () => {
  vi.clearAllMocks();
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-connection-redaction-"));
  process.env.DATA_DIR = tempDir;
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  const { getAdapter } = await import("@/lib/db/driver.js");
  adapter = await getAdapter();
  ({ getProviderConnectionById: actualGetProviderConnectionById } = await import("@/lib/localDb.js"));
  mocks.getProviderConnectionById.mockImplementation(actualGetProviderConnectionById);
  mocks.updateProviderConnection.mockImplementation(db.updateProviderConnection);
  ({ PUT } = await import("../../src/app/api/providers/[id]/route.js"));
});

afterEach(() => {
  adapter?.close?.();
  delete global._dbAdapter;
  fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

function sanitized(value) {
  return sanitizeProviderDataField("providerSpecificData", value);
}

function put(id, body) {
  return PUT(
    new Request(`http://localhost/api/providers/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

describe("provider data redaction round trips", () => {
  it("restores nested credentials and URLs after a sanitize/restore round trip", async () => {
    const { restoreProviderDataRedactions } = await import("../../src/app/api/providers/[id]/route.js");
    const existing = {
      apiKey: "top-level-secret",
      auth: "auth-secret",
      baseUrl: "https://user:password@api.example.test/v1?api_key=query-secret&keep=1",
      customModels: [
        {
          id: "model-a",
          label: "Model A",
          key: "model-key",
          headers: { Authorization: "header-secret", "X-Auth-Key": "x-auth-secret", "X-Keep": "yes" },
          baseUrl: "https://model-user:model-password@model.example.test/v1?token=model-query-secret",
        },
        { id: "model-b", label: "Model B", auth: "model-b-secret" },
      ],
      endpoints: [{ url: "https://endpoint-user:endpoint-password@endpoint.example.test/v1?key=endpoint-secret" }],
    };

    const restored = restoreProviderDataRedactions(existing, sanitized(existing));
    expect(restored).toEqual(existing);
  });

  it("matches arrays by id and preserves hidden URL parts while accepting adjacent edits", async () => {
    const { restoreProviderDataRedactions } = await import("../../src/app/api/providers/[id]/route.js");
    const existing = {
      baseUrl: "https://user:password@api.example.test/v1?api_key=query-secret&keep=1",
      customModels: [
        { id: "model-a", label: "Old A", key: "secret-a", baseUrl: "https://u:p@a.example.test/v1?token=hidden-a" },
        { id: "model-b", label: "Old B", auth: "secret-b" },
      ],
    };
    const incoming = sanitized(existing);
    incoming.baseUrl = "https://api.example.test/v2?keep=2";
    incoming.customModels.reverse();
    incoming.customModels[1].label = "New A";
    incoming.customModels[1].baseUrl = "https://a.example.test/v2?route=updated";

    const restored = restoreProviderDataRedactions(existing, incoming);
    const baseUrl = new URL(restored.baseUrl);
    expect(baseUrl.username).toBe("user");
    expect(baseUrl.password).toBe("password");
    expect(baseUrl.searchParams.get("api_key")).toBe("query-secret");
    expect(baseUrl.searchParams.get("keep")).toBe("2");
    expect(restored.customModels).toEqual([
      { id: "model-b", label: "Old B", auth: "secret-b" },
      {
        id: "model-a",
        label: "New A",
        key: "secret-a",
        baseUrl: expect.any(String),
      },
    ]);
    const modelUrl = new URL(restored.customModels[1].baseUrl);
    expect(modelUrl.username).toBe("u");
    expect(modelUrl.password).toBe("p");
    expect(modelUrl.searchParams.get("token")).toBe("hidden-a");
    expect(modelUrl.searchParams.get("route")).toBe("updated");
  });

  it("never restores hidden credentials onto a different origin", async () => {
    const { restoreProviderDataRedactions } = await import("../../src/app/api/providers/[id]/route.js");
    const existing = { baseUrl: "https://user:password@old.example.test/v1?api_key=old-secret&keep=1" };
    const incoming = { baseUrl: "https://new.example.test/v2?api_key=[REDACTED]&keep=2" };
    const restored = restoreProviderDataRedactions(existing, incoming);
    const url = new URL(restored.baseUrl);
    expect(url.origin).toBe("https://new.example.test");
    expect(url.username).toBe("");
    expect(url.password).toBe("");
    expect(url.searchParams.has("api_key")).toBe(false);
    expect(url.searchParams.get("keep")).toBe("2");
  });

  it("does not apply index-matched credentials to a different array id", async () => {
    const { restoreProviderDataRedactions } = await import("../../src/app/api/providers/[id]/route.js");
    const existing = { customModels: [{ id: "old-model", key: "old-secret" }] };
    const incoming = { customModels: [{ id: "new-model", key: "[REDACTED]" }] };

    expect(restoreProviderDataRedactions(existing, incoming)).toEqual(incoming);
  });

  it("falls back to array index when entries do not have ids", async () => {
    const { restoreProviderDataRedactions } = await import("../../src/app/api/providers/[id]/route.js");
    const existing = {
      customModels: [
        { label: "First", key: "first-secret", url: "https://u:p@first.example.test/?secret=first-query" },
        { label: "Second", auth: "second-secret" },
      ],
    };
    const incoming = sanitized(existing);
    incoming.customModels[0].label = "Updated first";

    expect(restoreProviderDataRedactions(existing, incoming)).toEqual({
      customModels: [
        { label: "Updated first", key: "first-secret", url: "https://u:p@first.example.test/?secret=first-query" },
        { label: "Second", auth: "second-secret" },
      ],
    });
  });
});

describe("provider connection PSD patch updates", () => {
  it("merges patches and applies deletes against the latest row", async () => {
    const created = await db.createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "Patch test",
      providerSpecificData: { region: "old-region", proxyPoolId: "old-pool", keep: "yes" },
    });

    await db.updateProviderConnection(created.id, { name: "Patched" }, {
      mergeProviderSpecificData: { region: "new-region" },
      deleteProviderSpecificData: ["proxyPoolId"],
    });

    const updated = await db.getProviderConnectionById(created.id);
    expect(updated.name).toBe("Patched");
    expect(updated.providerSpecificData).toEqual({ region: "new-region", keep: "yes" });
  });

  it("restores redacted credentials against the latest row inside the transaction", async () => {
    const created = await db.createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "Credential race test",
      providerSpecificData: { key: "old-secret", region: "old-region" },
    });
    await db.updateProviderConnection(created.id, {
      providerSpecificData: { key: "new-secret", region: "old-region" },
    });
    mocks.getProviderConnectionById.mockResolvedValue({
      ...created,
      providerSpecificData: { key: "old-secret", region: "old-region" },
    });

    const response = await put(created.id, {
      providerSpecificData: { key: "[REDACTED]", region: "new-region" },
    });
    expect(response.status).toBe(200);
    const updated = await db.getProviderConnectionById(created.id);
    expect(updated.providerSpecificData).toEqual({ key: "new-secret", region: "new-region" });
  });

  it("does not lose concurrent region and proxy route updates", async () => {
    const created = await db.createProviderConnection({
      provider: "openai",
      authType: "apikey",
      name: "Concurrent patch test",
      providerSpecificData: {
        region: "old-region",
        connectionProxyEnabled: false,
        connectionProxyUrl: "",
        connectionNoProxy: "",
        keep: "yes",
      },
    });

    let releaseReads;
    const bothRead = new Promise((resolve) => { releaseReads = resolve; });
    let readCount = 0;
    mocks.getProviderConnectionById.mockImplementation(async (id) => {
      const connection = await actualGetProviderConnectionById(id);
      readCount += 1;
      if (readCount === 2) releaseReads();
      await bothRead;
      return connection;
    });

    const responses = await Promise.all([
      put(created.id, { providerSpecificData: { region: "new-region" } }),
      put(created.id, {
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://proxy.example.test:8080",
        connectionNoProxy: "localhost",
      }),
    ]);

    const payloads = await Promise.all(responses.map((response) => response.json()));
    expect(responses.map((response) => response.status), JSON.stringify(payloads)).toEqual([200, 200]);
    const updated = await db.getProviderConnectionById(created.id);
    expect(updated.providerSpecificData).toEqual({
      region: "new-region",
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://proxy.example.test:8080",
      connectionNoProxy: "localhost",
      keep: "yes",
    });
  });
});
