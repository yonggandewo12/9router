import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h2 = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("http2", () => ({ default: { connect: h2.connect }, connect: h2.connect }));

import { clearCursorModelCache, resolveCursorModels } from "../../open-sse/services/cursorModels.js";

const credentials = { accessToken: "cursor-token", providerSpecificData: { machineId: "machine" } };

beforeEach(() => {
  clearCursorModelCache();
  h2.connect.mockReset();
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    vi.stubEnv(key, "");
  }
});

afterEach(() => vi.unstubAllEnvs());

describe("Cursor model catalog proxy policy", () => {
  it.each([
    { strictProxy: true, proxyPoolId: "pool" },
    { strictProxy: true, connectionProxyEnabled: true, connectionProxyUrl: "http://127.0.0.1:9" },
    { strictProxy: true, enabled: true, url: "http://127.0.0.1:9" },
    { strictProxy: true, vercelRelayUrl: "https://relay.example.test" },
  ])("refuses to leak a strict-proxy catalog request over direct HTTP/2", async (proxyOptions) => {
    await expect(resolveCursorModels(credentials, { proxyOptions })).rejects.toThrow(/strict proxy/i);
    expect(h2.connect).not.toHaveBeenCalled();
  });

  it("keeps the direct path when no proxy is intended", async () => {
    h2.connect.mockReturnValue({ on() {}, close() {}, request() { throw new Error("stop after connect"); } });
    await expect(resolveCursorModels(credentials, { proxyOptions: { strictProxy: true } })).resolves.toBeNull();
    expect(h2.connect).toHaveBeenCalledTimes(1);
  });

  it("honors an explicit connection NO_PROXY bypass in strict mode", async () => {
    h2.connect.mockReturnValue({ on() {}, close() {}, request() { throw new Error("stop after connect"); } });
    await expect(resolveCursorModels({
      ...credentials,
      providerSpecificData: { machineId: "bypass-machine" },
    }, {
      proxyOptions: {
        strictProxy: true,
        connectionProxyEnabled: true,
        connectionProxyUrl: "http://127.0.0.1:9",
        connectionNoProxy: "agent.api5.cursor.sh",
      },
    })).resolves.toBeNull();
    expect(h2.connect).toHaveBeenCalledTimes(1);
  });

  it("refuses direct HTTP/2 when strict mode inherits an environment proxy", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
    await expect(resolveCursorModels(credentials, { proxyOptions: { strictProxy: true } }))
      .rejects.toThrow(/strict proxy/i);
    expect(h2.connect).not.toHaveBeenCalled();
  });
});
