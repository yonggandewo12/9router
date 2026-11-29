import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: vi.fn() }));

import { urlToBase64 } from "../../open-sse/handlers/imageProviders/_base.js";
import huggingface from "../../open-sse/handlers/imageProviders/huggingface.js";
import cloudflareAi from "../../open-sse/handlers/imageProviders/cloudflareAi.js";
import { MEDIA_DOWNLOAD_MAX_BYTES } from "../../open-sse/config/runtimeConfig.js";
import { proxyAwareFetch } from "../../open-sse/utils/proxyFetch.js";

const PUBLIC_IMAGE = "https://93.184.216.34/image.png";
const proxyOptions = {
  connectionProxyEnabled: true,
  connectionProxyUrl: "http://127.0.0.1:8080",
  strictProxy: true,
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  proxyAwareFetch.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("urlToBase64 safe media download", () => {
  it.each([
    "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
    "http://127.0.0.1/internal.png",
    "http://10.0.0.8/internal.png",
    "http://[::1]/internal.png",
  ])("rejects a private target before fetching: %s", async (url) => {
    await expect(urlToBase64(url)).rejects.toThrow(/blocked url/i);
    expect(fetch).not.toHaveBeenCalled();
    expect(proxyAwareFetch).not.toHaveBeenCalled();
  });

  it("revalidates every redirect and cancels the public redirect response", async () => {
    const cancel = vi.fn();
    const redirect = new Response(new ReadableStream({ cancel }), {
      status: 302,
      headers: { Location: "http://169.254.169.254/latest/meta-data/" },
    });
    vi.mocked(fetch).mockResolvedValueOnce(redirect);

    await expect(urlToBase64(PUBLIC_IMAGE)).rejects.toThrow(/blocked url/i);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("follows a public redirect with manual redirect handling", async () => {
    const destination = "https://93.184.216.35/image.png";
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: destination } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));

    await expect(urlToBase64(PUBLIC_IMAGE)).resolves.toBe("AQID");
    expect(fetch).toHaveBeenNthCalledWith(2, destination, expect.objectContaining({ redirect: "manual" }));
  });

  it("uses the configured proxy fetch implementation for every public hop", async () => {
    const destination = "https://93.184.216.35/image.png";
    proxyAwareFetch
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: destination } }))
      .mockResolvedValueOnce(new Response(new Uint8Array([4, 5, 6])));

    await expect(urlToBase64(PUBLIC_IMAGE, proxyOptions)).resolves.toBe("BAUG");
    expect(fetch).not.toHaveBeenCalled();
    expect(proxyAwareFetch).toHaveBeenCalledTimes(2);
    expect(proxyAwareFetch.mock.calls.every((call) => call[2] === proxyOptions)).toBe(true);
    expect(proxyAwareFetch.mock.calls.every((call) => call[1].redirect === "manual")).toBe(true);
  });

  it("rejects an oversized Content-Length without reading the body", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      status: 200,
      headers: { "Content-Length": String(MEDIA_DOWNLOAD_MAX_BYTES + 1) },
    });

    vi.mocked(fetch).mockResolvedValueOnce(response);
    await expect(urlToBase64(PUBLIC_IMAGE)).rejects.toThrow(/too large/i);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["HuggingFace", huggingface],
    ["Cloudflare", cloudflareAi],
  ])("%s binary responses use the same download limit", async (_name, adapter) => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), {
      status: 200,
      headers: { "Content-Type": "image/png", "Content-Length": String(MEDIA_DOWNLOAD_MAX_BYTES + 1) },
    });
    await expect(adapter.parseResponse(response)).rejects.toThrow(/too large/i);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels a binary stream as soon as the reader exceeds the byte limit", async () => {
    const cancel = vi.fn();
    let pulls = 0;
    const response = new Response(new ReadableStream({
      pull(controller) {
        pulls++;
        if (pulls === 1) controller.enqueue(new Uint8Array(MEDIA_DOWNLOAD_MAX_BYTES + 1));
        else if (pulls === 2) controller.enqueue(new Uint8Array([1]));
        else controller.close();
      },
      cancel,
    }));

    vi.mocked(fetch).mockResolvedValueOnce(response);
    await expect(urlToBase64(PUBLIC_IMAGE)).rejects.toThrow(/too large/i);
    expect(cancel).toHaveBeenCalledTimes(1);
    // ReadableStream may prefetch one chunk after enqueue; it must not drain the
    // third (small) chunk that would make the old arrayBuffer() path succeed.
    expect(pulls).toBeLessThanOrEqual(2);
  });
});
