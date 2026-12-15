import { describe, expect, it } from "vitest";
import { CursorExecutor } from "../../open-sse/executors/cursor.js";

const credentials = {
  accessToken: "test-token",
  providerSpecificData: { machineId: "a".repeat(64) },
};

describe("Cursor executor keeps client cancellation out of the account path", () => {
  it("rethrows AbortError from an AgentService turn whose client hung up", async () => {
    const executor = new CursorExecutor();
    const controller = new AbortController();
    executor.openAgentHttp2Stream = async () => {
      controller.abort();
      throw new Error("Request aborted");
    };
    await expect(executor.execute({
      model: "gpt-5.2",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials,
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("still wraps a non-abort AgentService failure in the connection_error envelope", async () => {
    const executor = new CursorExecutor();
    executor.openAgentHttp2Stream = async () => { throw new Error("socket reset"); };
    const result = await executor.execute({
      model: "gpt-5.2",
      body: { messages: [{ role: "user", content: "hi" }] },
      stream: false,
      credentials,
    });
    expect(result.response.status).toBe(500);
    expect((await result.response.json()).error.type).toBe("connection_error");
  });

  it("rethrows AbortError from the fetch transport path too", async () => {
    const executor = new CursorExecutor();
    const controller = new AbortController();
    executor.makeFetchRequest = async () => {
      controller.abort();
      throw new Error("This operation was aborted");
    };
    await expect(executor.execute({
      model: "claude-4.5-sonnet",
      // Non-text content keeps this on the legacy transcript transport.
      body: { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid/a.png" } }] }] },
      stream: true,
      credentials,
      signal: controller.signal,
      proxyOptions: { enabled: true, url: "http://127.0.0.1:9" },
    })).rejects.toMatchObject({ name: "AbortError" });
  });
});
