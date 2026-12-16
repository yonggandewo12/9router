/**
 * The pending-request counters drive the dashboard's "active requests" panel and
 * the live topology activity frames. The handle returned by trackPendingRequest
 * releases exactly one count, its watchdog is per request (so a sibling
 * finishing cannot cancel it), and `touch()` keeps a long stream alive past the
 * idle ceiling. A watchdog that fires releases only its own request, never the
 * whole model key shared with healthy requests on other accounts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const PENDING_IDLE_TIMEOUT_MS = 15 * 60 * 1000;

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pending-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
});

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

beforeEach(() => {
  vi.useFakeTimers();
  // Finish every request still tracked so no fake timer leaks into the next test.
  for (const group of global._pendingGroups?.values() || []) {
    for (const finish of [...group.requests]) finish(true);
  }
  global._pendingGroups?.clear();
  for (const key of Object.keys(global._pendingRequests.byModel)) delete global._pendingRequests.byModel[key];
  for (const key of Object.keys(global._pendingRequests.byAccount)) delete global._pendingRequests.byAccount[key];
});

afterEach(() => {
  vi.useRealTimers();
});

const MODEL_KEY = "m (p)";

describe("pending request counters", () => {
  it("counts concurrent requests and releases exactly one per completion", () => {
    const first = db.trackPendingRequest("m", "p", "connA", true);
    db.trackPendingRequest("m", "p", "connA", true);
    expect(global._pendingRequests.byAccount.connA[MODEL_KEY]).toBe(2);

    first.finish();
    expect(global._pendingRequests.byAccount.connA[MODEL_KEY]).toBe(1);

    // Legacy start/stop callers (no handle) finish the remaining request.
    db.trackPendingRequest("m", "p", "connA", false);
    expect(global._pendingRequests.byAccount.connA).toBeUndefined();
    expect(global._pendingRequests.byModel[MODEL_KEY]).toBeUndefined();
  });

  it("releases a request that goes idle past the ceiling", () => {
    db.trackPendingRequest("m", "p", "connA", true); // never finishes
    expect(global._pendingRequests.byAccount.connA[MODEL_KEY]).toBe(1);

    vi.advanceTimersByTime(PENDING_IDLE_TIMEOUT_MS + 10);

    expect(global._pendingRequests.byAccount.connA).toBeUndefined();
    expect(global._pendingRequests.byModel[MODEL_KEY]).toBeUndefined();
  });

  it("keeps a long stream alive while it is still producing activity", () => {
    const handle = db.trackPendingRequest("m", "p", "connA", true);

    vi.advanceTimersByTime(PENDING_IDLE_TIMEOUT_MS - 1000);
    handle.touch();
    vi.advanceTimersByTime(PENDING_IDLE_TIMEOUT_MS - 1000);
    // Past the original deadline, but the touch refreshed it.
    expect(global._pendingRequests.byAccount.connA[MODEL_KEY]).toBe(1);

    vi.advanceTimersByTime(2000);
    expect(global._pendingRequests.byAccount.connA).toBeUndefined();
  });

  it("does not wipe another account's healthy count when one request is stuck", () => {
    db.trackPendingRequest("m", "p", "connA", true); // stuck from t=0
    vi.advanceTimersByTime(PENDING_IDLE_TIMEOUT_MS / 2);
    db.trackPendingRequest("m", "p", "connB", true); // healthy, same model, started later
    expect(global._pendingRequests.byModel[MODEL_KEY]).toBe(2);

    // connA's watchdog comes due; connB's is only half elapsed.
    vi.advanceTimersByTime(PENDING_IDLE_TIMEOUT_MS / 2 + 10);

    expect(global._pendingRequests.byAccount.connA).toBeUndefined();
    expect(global._pendingRequests.byAccount.connB[MODEL_KEY]).toBe(1);
    expect(global._pendingRequests.byModel[MODEL_KEY]).toBe(1);

    db.trackPendingRequest("m", "p", "connB", false);
    expect(global._pendingRequests.byModel[MODEL_KEY]).toBeUndefined();
  });

  it("finishing twice releases one count and clears the group", () => {
    const handle = db.trackPendingRequest("m", "p", "connA", true);
    handle.finish();
    handle.finish();
    expect(global._pendingRequests.byAccount.connA).toBeUndefined();
    expect(global._pendingGroups.size).toBe(0);
  });
});
