import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { lookupMock, cliMock } = vi.hoisted(() => ({
  lookupMock: vi.fn(),
  cliMock: vi.fn(),
}));

vi.mock("node:dns", () => ({
  default: { promises: { lookup: lookupMock } },
  promises: { lookup: lookupMock },
}));
vi.mock("open-sse/executors/opencode-cli.js", () => ({ listCliFreeModels: cliMock }));

const { GET } = await import("../../src/app/api/providers/suggested-models/route.js");

function request(url, type = "opencode-go") {
  return new Request(`http://localhost/api/providers/suggested-models?url=${encodeURIComponent(url)}&type=${type}`);
}

beforeEach(() => {
  lookupMock.mockReset().mockResolvedValue([{ address: "203.0.113.10", family: 4 }]);
  cliMock.mockReset().mockResolvedValue(null);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [{ id: "model-a", name: "Model A" }] })));
});

afterEach(() => vi.unstubAllGlobals());

describe("suggested-models safe outbound fetch", () => {
  it.each([
    "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
    "http://127.0.0.1:20127/api/providers",
    "http://[::1]/admin",
  ])("blocks internal or metadata target %s before fetch", async (url) => {
    const response = await GET(request(url));
    expect(await response.json()).toEqual({ data: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("blocks a hostname whose DNS answer is private", async () => {
    lookupMock.mockResolvedValue([{ address: "10.0.0.8", family: 4 }]);
    const response = await GET(request("https://catalog.example.test/models"));
    expect(await response.json()).toEqual({ data: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["file:///etc/passwd", "ftp://example.test/catalog", "data:application/json,{}"])(
    "rejects non-http(s) URL %s",
    async (url) => {
      const response = await GET(request(url));
      expect(await response.json()).toEqual({ data: [] });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("uses a timeout and manual redirects for a public catalog", async () => {
    const response = await GET(request("https://catalog.example.test/models"));
    expect(await response.json()).toEqual({ data: [{ id: "model-a", name: "model-a" }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [, options] = fetch.mock.calls[0];
    expect(options.redirect).toBe("manual");
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("follows public redirects but never follows one to metadata", async () => {
    fetch.mockResolvedValueOnce(new Response(null, {
      status: 302,
      headers: { Location: "http://169.254.169.254/latest/meta-data/" },
    }));
    const blocked = await GET(request("https://catalog.example.test/redirect"));
    expect(await blocked.json()).toEqual({ data: [] });
    expect(fetch).toHaveBeenCalledTimes(1);

    fetch.mockReset()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://cdn.example.test/models" } }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "model-b" }] }));
    const followed = await GET(request("https://catalog.example.test/redirect"));
    expect(await followed.json()).toEqual({ data: [{ id: "model-b", name: "model-b" }] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects an oversized streamed response instead of parsing it", async () => {
    fetch.mockResolvedValueOnce(Response.json({
      data: [{ id: "model-safe" }, "x".repeat(2 * 1024 * 1024)],
    }));
    const response = await GET(request("https://catalog.example.test/models"));
    expect(await response.json()).toEqual({ data: [] });
  });
});
