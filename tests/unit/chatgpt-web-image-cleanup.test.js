// The image lane creates a real conversation on the account for every picture
// (the attachments live in it), so cleanup has to run AFTER the bytes are in
// memory — a delete before the download would 404 the image it just produced.
import { describe, expect, it, vi, beforeEach } from "vitest";
import { MEDIA_DOWNLOAD_MAX_BYTES } from "../../open-sse/config/runtimeConfig.js";

vi.mock("../../open-sse/executors/chatgpt-web/sentinel.js", () => ({
  SENTINEL_HEADERS: { requirements: "X-Requirements", proof: "X-Proof", prepare: "X-Prepare" },
  fetchSentinelHeaders: async () => ({}),
}));

const net = vi.hoisted(() => ({ calls: [], mode: "ok", downloadUrl: "https://chatgpt.test/img.png" }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: async (url, options, proxyOptions) => {
    net.calls.push({
      url: String(url),
      method: options?.method || "GET",
      headers: new Headers(options?.headers),
      redirect: options?.redirect,
      proxyOptions,
    });
    return handle(String(url));
  },
}));

const CONVERSATION_ID = "123e4567-e89b-12d3-a456-426614174000";
const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

function pngResponse() {
  return new Response(PNG_BYTES, {
    status: 200,
    headers: { "content-type": "image/png" },
  });
}

function handle(url) {
  if (url.includes("/f/conversation/prepare")) return Response.json({ conduit_token: "tok" });
  if (url.includes("/f/conversation")) {
    const attachment = net.mode === "sediment" ? "sediment://SED1" : "file-service://FILE1";
    return new Response(
      `event: delta\ndata: {"conversation_id":"${CONVERSATION_ID}","${attachment}"}\n\n`,
      { status: 200, headers: { "content-type": "text/event-stream" } }
    );
  }
  if (url.includes("/backend-api/files/FILE1/download")) {
    // A refused generation answers with a file record that has no signed URL.
    return Response.json(net.mode === "no-url" ? {} : { download_url: net.downloadUrl });
  }
  if (url.includes(`/attachment/SED1/download`)) {
    return Response.json(net.mode === "no-url" ? {} : { download_url: net.downloadUrl });
  }
  if (url === "https://chatgpt.test/img.png") {
    if (net.mode === "redirect") {
      return new Response(null, { status: 302, headers: { location: "https://chatgpt.test/img-final.png" } });
    }
    if (net.mode === "cross-origin-redirect") {
      return new Response(null, { status: 302, headers: { location: "https://8.8.8.8/img-final.png" } });
    }
    if (net.mode === "private-redirect") {
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } });
    }
    if (net.mode === "too-large") {
      return new Response(null, {
        status: 200,
        headers: { "content-type": "image/png", "content-length": String(MEDIA_DOWNLOAD_MAX_BYTES + 1) },
      });
    }
    if (net.mode === "too-large-stream") {
      return new Response(new Uint8Array(MEDIA_DOWNLOAD_MAX_BYTES + 1), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    return pngResponse();
  }
  if (url === "https://chatgpt.test/img-final.png") return pngResponse();
  if (url === "https://8.8.8.8/img.png" || url === "https://8.8.8.8/img-final.png") return pngResponse();
  if (url.endsWith("/delete")) return Response.json({});
  throw new Error(`unexpected fetch: ${url}`);
}

const { generateChatGptWebImageHttp } = await import("../../open-sse/executors/chatgpt-web/imageGenHttp.js");

function run(proxyOptions = null) {
  return generateChatGptWebImageHttp({
    baseUrl: "https://chatgpt.test",
    accessToken: "access",
    cookie: "session=1",
    userAgent: "test-agent",
    prompt: "a cat",
    signal: undefined,
    log: null,
    proxyOptions,
  });
}

beforeEach(() => {
  net.calls = [];
  net.mode = "ok";
  net.downloadUrl = "https://chatgpt.test/img.png";
});

describe("chatgpt-web image lane cleanup", () => {
  it("deletes the conversation only after the image bytes are downloaded", async () => {
    const media = await run();
    expect(media.mime).toBe("image/png");

    const urls = net.calls.map((c) => c.url);
    const bytesAt = urls.indexOf("https://chatgpt.test/img.png");
    const deleteAt = urls.findIndex((u) => u.endsWith("/delete"));
    expect(bytesAt).toBeGreaterThan(-1);
    expect(deleteAt).toBeGreaterThan(bytesAt);
    expect(urls[deleteAt]).toContain(`/backend-api/conversation/${CONVERSATION_ID}/delete`);
    expect(net.calls[deleteAt].method).toBe("POST");
  });

  it("still cleans up when the lane fails to produce an image", async () => {
    net.mode = "no-url";
    await expect(run()).rejects.toThrow(/no downloadable file/);
    expect(net.calls.some((c) => c.url.endsWith("/delete"))).toBe(true);
  });
});

describe("chatgpt-web image download", () => {
  it("keeps authentication headers on the same-origin media request", async () => {
    const media = await run();
    expect(Buffer.from(media.b64, "base64")).toEqual(Buffer.from(PNG_BYTES));
    const request = net.calls.find((c) => c.url === "https://chatgpt.test/img.png");
    expect(request.headers.get("authorization")).toBe("Bearer access");
    expect(request.headers.get("cookie")).toBe("session=1");
    expect(request.headers.get("user-agent")).toBe("test-agent");
    expect(request.headers.get("accept")).toBe("application/json");
  });

  it("downloads a public cross-origin CDN URL without session credentials", async () => {
    net.downloadUrl = "https://8.8.8.8/img.png";
    const media = await run();
    expect(Buffer.from(media.b64, "base64")).toEqual(Buffer.from(PNG_BYTES));
    const request = net.calls.find((c) => c.url === "https://8.8.8.8/img.png");
    expect(request.headers.get("authorization")).toBeNull();
    expect(request.headers.get("cookie")).toBeNull();
    expect(request.headers.get("x-requirements")).toBeNull();
  });

  it.each([
    "not a URL",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "https://user:pass@8.8.8.8/img.png",
  ])("rejects a malicious download URL without fetching it: %s", async (url) => {
    net.downloadUrl = url;
    await expect(run()).rejects.toThrow("ChatGPT image download URL is not allowed");
    expect(net.calls.filter((c) => c.method === "GET" && c.url.endsWith("/img.png")).map((c) => c.url)).toEqual([]);
  });

  it("rejects non-HTTPS media URLs without fetching them", async () => {
    net.downloadUrl = "http://chatgpt.test/img.png";
    await expect(run()).rejects.toThrow("ChatGPT image download URL is not allowed");
    expect(net.calls.filter((c) => c.method === "GET" && c.url.endsWith("/img.png"))).toEqual([]);
  });

  it("revalidates same-origin redirect hops and retains authentication headers", async () => {
    net.mode = "redirect";
    const media = await run();
    expect(Buffer.from(media.b64, "base64")).toEqual(Buffer.from(PNG_BYTES));
    const requests = net.calls.filter((c) => c.url.includes("/img"));
    expect(requests.map((c) => c.url)).toEqual([
      "https://chatgpt.test/img.png",
      "https://chatgpt.test/img-final.png",
    ]);
    for (const request of requests) {
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("authorization")).toBe("Bearer access");
      expect(request.headers.get("cookie")).toBe("session=1");
    }
  });

  it("strips session credentials when a same-origin URL redirects to a public CDN", async () => {
    net.mode = "cross-origin-redirect";
    const media = await run();
    expect(Buffer.from(media.b64, "base64")).toEqual(Buffer.from(PNG_BYTES));
    const requests = net.calls.filter((c) => c.url.includes("/img"));
    expect(requests.map((c) => c.url)).toEqual([
      "https://chatgpt.test/img.png",
      "https://8.8.8.8/img-final.png",
    ]);
    expect(requests[0].headers.get("authorization")).toBe("Bearer access");
    expect(requests[1].headers.get("authorization")).toBeNull();
    expect(requests[1].headers.get("cookie")).toBeNull();
    expect(requests[1].headers.get("x-requirements")).toBeNull();
  });

  it("blocks redirects from a trusted origin to an internal address", async () => {
    net.mode = "private-redirect";
    await expect(run()).rejects.toThrow("ChatGPT image download failed");
    expect(net.calls.some((c) => c.url.includes("127.0.0.1"))).toBe(false);
  });

  it("downloads sediment attachments through the same guarded helper", async () => {
    net.mode = "sediment";
    const media = await run();
    expect(Buffer.from(media.b64, "base64")).toEqual(Buffer.from(PNG_BYTES));
    expect(net.calls.some((c) => c.url.includes("/attachment/SED1/download"))).toBe(true);
    const request = net.calls.find((c) => c.url === "https://chatgpt.test/img.png");
    expect(request.headers.get("authorization")).toBe("Bearer access");
    expect(net.calls.some((c) => c.url.endsWith("/delete"))).toBe(true);
  });

  it.each(["too-large", "too-large-stream"])("enforces the media size limit: %s", async (mode) => {
    net.mode = mode;
    await expect(run()).rejects.toThrow("ChatGPT image download failed");
    expect(net.calls.some((c) => c.url.endsWith("/delete"))).toBe(true);
  });

  it("passes endpoint proxy options to the media transport", async () => {
    const proxyOptions = { type: "http", host: "proxy.test", port: 8080, tlsCa: "test-ca", tlsInsecure: true };
    await run(proxyOptions);
    const request = net.calls.find((c) => c.url === "https://chatgpt.test/img.png");
    expect(request.proxyOptions).toBe(proxyOptions);
  });
});
