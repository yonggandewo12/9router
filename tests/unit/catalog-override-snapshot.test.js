import { beforeEach, describe, expect, it, vi } from "vitest";

const fsMocks = vi.hoisted(() => ({ statSync: vi.fn(), readFileSync: vi.fn(), stat: vi.fn(), readFile: vi.fn() }));
vi.mock("node:fs", () => ({
  default: {
    statSync: fsMocks.statSync,
    readFileSync: fsMocks.readFileSync,
    promises: { stat: fsMocks.stat, readFile: fsMocks.readFile },
  },
}));

beforeEach(() => {
  vi.resetModules();
  fsMocks.statSync.mockReset();
  fsMocks.readFileSync.mockReset();
  fsMocks.stat.mockReset();
  fsMocks.readFile.mockReset();
});

describe("catalog override immutable snapshot", () => {
  it("does not stat or parse the catalog on every request", async () => {
    fsMocks.statSync.mockReturnValue({ mtimeMs: 1 });
    fsMocks.readFileSync.mockReturnValue(JSON.stringify({ providers: { p: { m: { contextWindow: 123 } } } }));
    const { getCatalogLimits } = await import("../../open-sse/providers/catalogOverride.js");
    expect(getCatalogLimits("p", "m").contextWindow).toBe(123);
    for (let i = 0; i < 100; i++) expect(getCatalogLimits("p", "m").contextWindow).toBe(123);
    expect(fsMocks.statSync).toHaveBeenCalledTimes(0);
    expect(fsMocks.readFileSync).toHaveBeenCalledTimes(1);
  });

  it("serves the old immutable snapshot while an explicit invalidation reloads", async () => {
    fsMocks.statSync.mockReturnValue({ mtimeMs: 1 });
    fsMocks.readFileSync.mockReturnValue(JSON.stringify({ providers: { p: { m: { contextWindow: 123 } } } }));
    fsMocks.stat.mockResolvedValue({ mtimeMs: 2 });
    fsMocks.readFile.mockResolvedValue(JSON.stringify({ providers: { p: { m: { contextWindow: 456 } } } }));
    const mod = await import("../../open-sse/providers/catalogOverride.js");
    expect(mod.getCatalogLimits("p", "m").contextWindow).toBe(123);
    const reload = mod.invalidateCatalog();
    expect(mod.getCatalogLimits("p", "m").contextWindow).toBe(123);
    await reload;
    expect(mod.getCatalogLimits("p", "m").contextWindow).toBe(456);
    expect(fsMocks.readFileSync).toHaveBeenCalledTimes(1);
  });

  it("does not pair a new stat with text read from a replaced inode", async () => {
    fsMocks.readFileSync.mockReturnValue(JSON.stringify({ providers: { p: { m: { contextWindow: 123 } } } }));
    fsMocks.stat
      .mockResolvedValueOnce({ ino: 1, mtimeMs: 10, size: 50 })
      .mockResolvedValueOnce({ ino: 2, mtimeMs: 20, size: 60 });
    fsMocks.readFile.mockResolvedValue(JSON.stringify({ providers: { p: { m: { contextWindow: 456 } } } }));
    const mod = await import("../../open-sse/providers/catalogOverride.js");
    expect(mod.getCatalogLimits("p", "m").contextWindow).toBe(123);

    await mod.invalidateCatalog();

    expect(mod.getCatalogLimits("p", "m").contextWindow).toBe(123);
    expect(fsMocks.stat.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("reloads again when an invalidation arrives during an in-flight read", async () => {
    fsMocks.statSync.mockReturnValue({ mtimeMs: 1 });
    fsMocks.readFileSync.mockReturnValue(JSON.stringify({ providers: { p: { m: { contextWindow: 123 } } } }));
    fsMocks.stat.mockResolvedValue({ mtimeMs: 2 });
    let releaseFirst;
    fsMocks.readFile
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = resolve; }))
      .mockResolvedValueOnce(JSON.stringify({ providers: { p: { m: { contextWindow: 789 } } } }));
    const mod = await import("../../open-sse/providers/catalogOverride.js");
    expect(mod.getCatalogLimits("p", "m").contextWindow).toBe(123);

    const first = mod.invalidateCatalog();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const second = mod.invalidateCatalog();
    releaseFirst(JSON.stringify({ providers: { p: { m: { contextWindow: 456 } } } }));
    await Promise.all([first, second]);

    expect(fsMocks.readFile).toHaveBeenCalledTimes(2);
    expect(mod.getCatalogLimits("p", "m").contextWindow).toBe(789);
  });
});
