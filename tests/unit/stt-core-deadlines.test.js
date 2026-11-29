import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleSttCore } from "../../open-sse/handlers/sttCore.js";

const cfg = {
  baseUrl: "https://api.assemblyai.com/v2",
  authType: "bearer",
  format: "assemblyai",
};

function request(overrides = {}) {
  const formData = new FormData();
  formData.set("model", "universal");
  formData.set("file", new File([new Uint8Array([1, 2, 3])], "audio.wav", { type: "audio/wav" }));
  return {
    provider: "assemblyai",
    model: "universal",
    formData,
    credentials: { apiKey: "test" },
    sttConfig: cfg,
    ...overrides,
  };
}

let controller;
let timeoutSpy;

beforeEach(() => {
  controller = new AbortController();
  timeoutSpy = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AssemblyAI end-to-end deadline", () => {
  it("creates one 120s signal at entry and passes it through upload, submit and polling", async () => {
    let call = 0;
    vi.mocked(fetch).mockImplementation(async () => {
      call++;
      if (call === 1) return Response.json({ upload_url: "https://upload.example.test/audio" });
      if (call === 2) return Response.json({ id: "job-1" });
      return Response.json({ status: "completed", text: "hello" });
    });

    const result = await handleSttCore(request());

    expect(result.success).toBe(true);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect(timeoutSpy).toHaveBeenCalledWith(120_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const [, init] of vi.mocked(fetch).mock.calls) {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.signal.aborted).toBe(false);
    }
  });

  it("aborts a stalled upload error body and maps the deadline to 504", async () => {
    vi.mocked(fetch).mockImplementationOnce(async (_url, init) => new Response(new ReadableStream({
      start(stream) {
        init.signal.addEventListener("abort", () => stream.error(init.signal.reason), { once: true });
      },
    }), { status: 401 }));

    const pending = handleSttCore(request());
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort(new DOMException("AssemblyAI deadline exceeded", "TimeoutError"));

    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("aborts a stalled poll JSON body and maps the deadline to 504", async () => {
    vi.useFakeTimers();
    let call = 0;
    vi.mocked(fetch).mockImplementation(async (_url, init) => {
      call++;
      if (call === 1) return Response.json({ upload_url: "https://upload.example.test/audio" });
      if (call === 2) return Response.json({ id: "job-1" });
      return new Response(new ReadableStream({
        start(stream) {
          init.signal.addEventListener("abort", () => stream.error(init.signal.reason), { once: true });
        },
      }), { status: 200 });
    });

    const pending = handleSttCore(request());
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(3);
    controller.abort(new DOMException("AssemblyAI deadline exceeded", "TimeoutError"));

    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.status).toBe(504);
  });

  it("makes the polling sleep abortable instead of waiting out the full loop", async () => {
    vi.useFakeTimers();
    let call = 0;
    vi.mocked(fetch).mockImplementation(async () => {
      call++;
      if (call === 1) return Response.json({ upload_url: "https://upload.example.test/audio" });
      if (call === 2) return Response.json({ id: "job-1" });
      return Response.json({ status: "processing" });
    });

    const pending = handleSttCore(request());
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetch).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(0);

    controller.abort(new DOMException("AssemblyAI deadline exceeded", "TimeoutError"));
    await vi.advanceTimersByTimeAsync(2000);
    const result = await pending;

    expect(result.success).toBe(false);
    expect(result.status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
