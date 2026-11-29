import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  dashboardProxy: vi.fn(async () => new Response("dashboard")),
  isAuthenticated: vi.fn(),
}));

vi.mock("../../src/dashboardGuard.js", () => ({
  proxy: mocks.dashboardProxy,
  isAuthenticated: mocks.isAuthenticated,
}));
vi.mock("../../src/lib/mimoLoginSession.js", () => ({
  sessionFromRequest: vi.fn(() => null),
  isAccountProxyPath: vi.fn(() => false),
  isMimoTakeoverPath: vi.fn(() => false),
  takeoverUpstreamPath: vi.fn(),
  proxyAccountRequest: vi.fn(),
  runTakeover: vi.fn(),
  attachSessionCookie: vi.fn(),
  originOf: vi.fn(),
}));

const { default: proxy } = await import("../../src/proxy.js");

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe("MiMo proxy cookie diagnostics", () => {
  it("logs cookie presence without logging names or values", async () => {
    const secret = "auth-token-value-that-must-not-be-logged";
    const request = new Request("http://localhost/fe/pass", {
      headers: { cookie: `theme=light; auth_token=${secret}; device_id=device-1` },
    });
    request.nextUrl = new URL(request.url);

    await proxy(request);

    const output = console.log.mock.calls.flat().join(" ");
    expect(output).toContain("no-session /fe/pass");
    expect(output).toContain("cookie header: present");
    expect(output).not.toContain("auth_token");
    expect(output).not.toContain("device_id");
    expect(output).not.toContain(secret);
    expect(output).not.toContain("theme=light");
    expect(output).not.toContain("device_id=device-1");
  });

  it("does not print a cookie header when no cookies are present", async () => {
    const request = new Request("http://localhost/pass/login");
    request.nextUrl = new URL(request.url);
    await proxy(request);
    const output = console.log.mock.calls.flat().join(" ");
    expect(output).toContain("cookie header: <none>");
  });

  it("does not treat malformed cookie data as a loggable name", async () => {
    const secret = "malformed-segment-that-is-not-a-cookie-name";
    const request = new Request("http://localhost/pass/login", { headers: { cookie: secret } });
    request.nextUrl = new URL(request.url);
    await proxy(request);
    const output = console.log.mock.calls.flat().join(" ");
    expect(output).not.toContain(secret);
    expect(output).toContain("cookie header: present");
  });
});
