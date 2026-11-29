import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  backfillCodexEmails: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: mocks.getProviderConnections }));
vi.mock("@/lib/oauth/providers", () => ({ backfillCodexEmails: mocks.backfillCodexEmails }));

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let adapter;

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.backfillCodexEmails.mockResolvedValue(undefined);
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-client-page-"));
  process.env.DATA_DIR = tempDir;
  global._dbAdapter?.instance?.close?.();
  delete global._dbAdapter;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  mocks.getProviderConnections.mockImplementation(() => db.getProviderConnections());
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

describe("providers client SQL pagination", () => {
  it("filters, sorts, counts and paginates in SQL while preserving the response shape", async () => {
    const { USAGE_SUPPORTED_PROVIDERS } = await import("../../src/shared/constants/providers.js");
    const provider = USAGE_SUPPORTED_PROVIDERS[0];
    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push(await db.createProviderConnection({
        provider,
        authType: "oauth",
        name: `Account ${i}`,
        email: `account-${i}@example.test`,
        priority: i + 1,
        isActive: i !== 4,
        accessToken: `secret-${i}`,
      }));
    }
    await db.createProviderConnection({ provider: "not-usage-supported", authType: "oauth", name: "Ineligible" });

    // The legacy migration must not sit on the pagination request's critical path.
    mocks.backfillCodexEmails.mockReturnValue(new Promise(() => {}));
    const allSpy = vi.spyOn(adapter, "all");
    const getSpy = vi.spyOn(adapter, "get");
    const { GET } = await import("../../src/app/api/providers/client/route.js");
    const response = await GET(new Request(
      `http://localhost/api/providers/client?provider=${provider}&accountStatus=active&sort=priority&page=2&pageSize=2`,
    ));
    const payload = await response.json();

    expect(payload.connections.map((connection) => connection.id)).toEqual([created[2].id, created[3].id]);
    expect(payload.connections[0]).not.toHaveProperty("accessToken");
    expect(payload.providerOptions).toEqual([provider]);
    expect(payload.pagination).toEqual({ page: 2, pageSize: 2, total: 4, totalPages: 2 });
    expect(payload.totals).toEqual({ eligibleConnections: 5, providerFilteredConnections: 5 });
    expect(mocks.getProviderConnections).not.toHaveBeenCalled();

    const sql = allSpy.mock.calls.map(([statement]) => statement);
    expect(sql.some((statement) => /SELECT\s+\*\s+FROM providerConnections/i.test(statement) && /LIMIT\s+\?\s+OFFSET\s+\?/i.test(statement))).toBe(true);
    expect([...sql, ...getSpy.mock.calls.map(([statement]) => statement)].some(
      (statement) => /COUNT\(\*\)/i.test(statement) && /providerConnections/i.test(statement),
    )).toBe(true);
    expect(sql.some((statement) => /SELECT\s+DISTINCT\s+provider\s+FROM providerConnections/i.test(statement))).toBe(true);
    expect(sql.some((statement) => /SELECT\s+\*\s+FROM providerConnections\s*$/i.test(statement))).toBe(false);
  });

  it("treats SQL NULL isActive rows as active in both filtering and serialization", async () => {
    const { USAGE_SUPPORTED_PROVIDERS } = await import("../../src/shared/constants/providers.js");
    const provider = USAGE_SUPPORTED_PROVIDERS[0];
    const created = await db.createProviderConnection({
      provider,
      authType: "oauth",
      name: "Legacy active account",
      priority: 1,
    });
    adapter.run("UPDATE providerConnections SET isActive = NULL WHERE id = ?", [created.id]);
    const { GET } = await import("../../src/app/api/providers/client/route.js");

    const activePayload = await (await GET(new Request(
      `http://localhost/api/providers/client?provider=${provider}&accountStatus=active`,
    ))).json();
    expect(activePayload.connections).toHaveLength(1);
    expect(activePayload.connections[0]).toMatchObject({ id: created.id, isActive: true });

    const inactivePayload = await (await GET(new Request(
      `http://localhost/api/providers/client?provider=${provider}&accountStatus=inactive`,
    ))).json();
    expect(inactivePayload.connections).toEqual([]);
    expect(inactivePayload.pagination.total).toBe(0);
  });

  it("orders provider groups by priority and then id, with NULL priority last", async () => {
    const { USAGE_SUPPORTED_PROVIDERS } = await import("../../src/shared/constants/providers.js");
    const provider = USAGE_SUPPORTED_PROVIDERS[0];
    const create = (name, priority) => db.createProviderConnection({
      provider,
      authType: "oauth",
      name,
      priority,
    });
    const nullPriority = await create("Null priority", null);
    adapter.run("UPDATE providerConnections SET priority = NULL WHERE id = ?", [nullPriority.id]);
    const priorityTwoA = await create("Priority two A", 2);
    const priorityOne = await create("Priority one", 1);
    const priorityTwoB = await create("Priority two B", 2);
    const { GET } = await import("../../src/app/api/providers/client/route.js");

    const payload = await (await GET(new Request(
      `http://localhost/api/providers/client?provider=${provider}&sort=provider&pageSize=10`,
    ))).json();

    expect(payload.connections.map((connection) => connection.id)).toEqual([
      priorityOne.id,
      ...[priorityTwoA.id, priorityTwoB.id].sort(),
      nullPriority.id,
    ]);
  });
});
