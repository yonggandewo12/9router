import { beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal(),
  execFile: execFileMock,
}));

import { handleTtsCore } from "../../open-sse/handlers/ttsCore.js";

beforeEach(() => {
  execFileMock.mockReset();
  execFileMock.mockImplementation((_cmd, _args, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    const child = { stdin: { end: vi.fn() }, kill: vi.fn() };
    const abort = () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      callback(error);
    };
    if (options.signal?.aborted) queueMicrotask(abort);
    else options.signal?.addEventListener("abort", abort, { once: true });
    return child;
  });
});

describe("local-device TTS cancellation", () => {
  it("aborts the OS subprocess and returns 499", async () => {
    const controller = new AbortController();
    const pending = handleTtsCore({
      provider: "local-device",
      model: "default",
      input: "hello",
      credentials: {},
      signal: controller.signal,
    });

    await vi.waitFor(() => expect(execFileMock).toHaveBeenCalled());
    controller.abort(new Error("client closed"));
    const result = await pending;
    expect(result.status).toBe(499);
  });
});
