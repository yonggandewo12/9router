// Desktop-client parity for 商汤小浣熊 (LLM lane).
//
// The official app (商汤小浣熊.app 1.3.1) was captured on the wire 2026-12-13.
// Its renderer/telemetry calls use the Electron identity, but
// /api/web/llm/v2/chat/completions is issued by the bundled Python agent
// (AsyncOpenAI 2.8.0 / CPython 3.12.13), so the relay must present that SDK
// identity plus the per-request X-RACCOON-* headers and raccoon_thinking_level.
import { describe, it, expect } from "vitest";
import { PROVIDERS } from "open-sse/providers/index.js";
import { getExecutor } from "open-sse/executors/index.js";

const OFFICIAL_HEADERS = {
  "User-Agent": "AsyncOpenAI/Python 2.8.0",
  "X-Stainless-Lang": "python",
  "X-Stainless-Package-Version": "2.8.0",
  "X-Stainless-OS": "MacOS",
  "X-Stainless-Arch": "arm64",
  "X-Stainless-Runtime": "CPython",
  "X-Stainless-Runtime-Version": "3.12.13",
  "X-Stainless-Async": "async:asyncio",
  "X-Stainless-Raw-Response": "true",
  "x-stainless-retry-count": "0",
  "x-stainless-read-timeout": "1200.0",
  "x-client-name": "@raccoon/office-desktop",
  "x-client-version": "v1.3.1",
  "x-client-platform": "desktop-macos-arm64",
  "x-client-os-version": "27.2.1",
  "x-client-channel": "official",
  Accept: "application/json",
  "Accept-Encoding": "gzip, deflate",
  Connection: "keep-alive",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const bodyFor = (content, extra = {}) => ({
  model: "raccoon-090dd3",
  messages: [{ role: "user", content }],
  stream: true,
  ...extra,
});

describe("xiaohuanxiong desktop header parity", () => {
  it("registry publishes the Python-agent identity, not the renderer identity", () => {
    const headers = PROVIDERS.xiaohuanxiong.headers || {};
    for (const [key, value] of Object.entries(OFFICIAL_HEADERS)) {
      expect(headers[key], key).toBe(value);
    }
    for (const rendererHeader of ["Origin", "Referer", "Sec-Fetch-Site", "sec-ch-ua", "X-Client-Page", "Accept-Language"]) {
      expect(headers[rendererHeader], rendererHeader).toBeUndefined();
    }
  });

  it("buildHeaders carries the fingerprint and per-request raccoon headers", () => {
    const executor = getExecutor("xiaohuanxiong");
    const body = bodyFor("pong");
    for (const stream of [true, false]) {
      const headers = executor.buildHeaders({ accessToken: "tok" }, stream, "https://x", "raccoon-090dd3", body);
      expect(headers.Authorization).toBe("Bearer tok");
      expect(headers["Content-Type"]).toBe("application/json");
      for (const [key, value] of Object.entries(OFFICIAL_HEADERS)) {
        expect(headers[key], `${key} (stream=${stream})`).toBe(value);
      }
      expect(headers["X-RACCOON-Session-ID"]).toMatch(UUID_RE);
      expect(headers["X-RACCOON-Turn-ID"]).toMatch(UUID_RE);
      expect(headers["X-RACCOON-Title"]).toBe("pong");
    }
  });

  it("keeps one session id per conversation and a fresh turn id per request", () => {
    const executor = getExecutor("xiaohuanxiong");
    const first = executor.buildHeaders({ accessToken: "tok" }, true, "u", "m", bodyFor("hello"));
    const second = executor.buildHeaders({ accessToken: "tok" }, true, "u", "m", bodyFor("hello"));
    const other = executor.buildHeaders({ accessToken: "tok" }, true, "u", "m", bodyFor("hi"));
    expect(first["X-RACCOON-Session-ID"]).toBe(second["X-RACCOON-Session-ID"]);
    expect(first["X-RACCOON-Turn-ID"]).not.toBe(second["X-RACCOON-Turn-ID"]);
    expect(first["X-RACCOON-Session-ID"]).not.toBe(other["X-RACCOON-Session-ID"]);
  });

  it("resends the same turn id across retries inside one execute() call", () => {
    const executor = getExecutor("xiaohuanxiong");
    const ctx = {};
    const first = executor.buildHeaders({ accessToken: "tok" }, true, "u", "m", bodyFor("hello"), ctx);
    const retry = executor.buildHeaders({ accessToken: "tok" }, true, "u", "m", bodyFor("hello"), ctx);
    expect(first["X-RACCOON-Turn-ID"]).toBe(retry["X-RACCOON-Turn-ID"]);
    const nextTurn = executor.buildHeaders({ accessToken: "tok" }, true, "u", "m", bodyFor("hello"), {});
    expect(nextTurn["X-RACCOON-Turn-ID"]).not.toBe(first["X-RACCOON-Turn-ID"]);
  });

  it("keeps X-RACCOON-Title as the app's raw UTF-8 title bytes", () => {
    const executor = getExecutor("xiaohuanxiong");
    const headers = executor.buildHeaders({ accessToken: "tok" }, true, "u", "m", bodyFor("你好 world"));
    expect(Buffer.from(headers["X-RACCOON-Title"], "latin1").toString("utf8")).toBe("你好 world");
  });

  it("injects raccoon_thinking_level and stream usage like the desktop agent", () => {
    const executor = getExecutor("xiaohuanxiong");
    const injected = executor.transformRequest("raccoon-090dd3", bodyFor("hi"), true, {});
    expect(injected.raccoon_thinking_level).toBe("level_1");
    expect(injected.stream_options).toEqual({ include_usage: true });
    const explicit = executor.transformRequest(
      "raccoon-090dd3",
      bodyFor("hi", { raccoon_thinking_level: "level_4", stream_options: { include_usage: false } }),
      true,
      {}
    );
    expect(explicit.raccoon_thinking_level).toBe("level_4");
    expect(explicit.stream_options).toEqual({ include_usage: false });
    const nonStream = executor.transformRequest("raccoon-090dd3", bodyFor("hi", { stream: false, stream_options: undefined }), false, {});
    expect(nonStream.stream_options).toBeUndefined();
  });
});
