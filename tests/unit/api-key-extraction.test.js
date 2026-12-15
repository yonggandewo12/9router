import { describe, expect, it } from "vitest";
import { extractApiKey } from "../../src/sse/services/auth.js";

const req = (url, headers = {}) => new Request(url, { headers });

describe("extractApiKey covers every transport the middleware accepts", () => {
  it("reads Bearer, x-api-key, x-goog-api-key and ?key= in the middleware's order", () => {
    expect(extractApiKey(req("http://localhost/v1/chat/completions", { Authorization: "Bearer sk-b" }))).toBe("sk-b");
    expect(extractApiKey(req("http://localhost/v1/messages", { "x-api-key": "sk-x" }))).toBe("sk-x");
    expect(extractApiKey(req("http://localhost/v1beta/models/gemini:generateContent", { "x-goog-api-key": "sk-g" }))).toBe("sk-g");
    expect(extractApiKey(req("http://localhost/v1beta/models/gemini:generateContent?key=sk-q"))).toBe("sk-q");
  });

  it("prefers the header over the query key and answers null when nothing is present", () => {
    expect(extractApiKey(req("http://localhost/v1/chat/completions?key=sk-q", { Authorization: "Bearer sk-b" }))).toBe("sk-b");
    expect(extractApiKey(req("http://localhost/v1/chat/completions"))).toBeNull();
  });
});
