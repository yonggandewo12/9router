// Behavior-level coverage for Chat Completions → Responses request translation:
// extra system messages, tool_choice, parallel_tool_calls and response_format
// must survive the hop (they were silently dropped, so a ChatGPT-plan / Codex /
// GitHub / Zed client lost tool-forcing and structured-output constraints).
import { describe, expect, it } from "vitest";
import "../translator/registerAll.js";
import { openaiToOpenAIResponsesRequest } from "../../open-sse/translator/request/openai-responses.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const fnTool = (name) => ({ type: "function", function: { name, parameters: { type: "object", properties: {} } } });

describe("openai → responses: system messages preserved", () => {
  it("keeps the first system message as instructions and the rest as developer input", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
      messages: [
        { role: "system", content: "one" },
        { role: "system", content: "two" },
        { role: "developer", content: "three" },
        { role: "user", content: "hi" },
      ],
    }, true, null);
    expect(out.instructions).toBe("one");
    const devTexts = out.input
      .filter((i) => i.type === "message" && i.role === "developer")
      .map((i) => i.content[0].text);
    expect(devTexts).toEqual(["two", "three"]);
  });

  it("single system message still becomes instructions only (no extra input)", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
      messages: [{ role: "system", content: "only" }, { role: "user", content: "hi" }],
    }, true, null);
    expect(out.instructions).toBe("only");
    expect(out.input.filter((i) => i.role === "developer")).toHaveLength(0);
  });
});

describe("openai → responses: tool_choice carried", () => {
  it("maps a forced function choice to the Responses shape", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
      messages: [{ role: "user", content: "hi" }],
      tools: [fnTool("get_weather")],
      tool_choice: { type: "function", function: { name: "get_weather" } },
    }, true, null);
    expect(out.tool_choice).toEqual({ type: "function", name: "get_weather" });
  });

  it("passes through auto / none / required", () => {
    for (const choice of ["auto", "none", "required"]) {
      const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
        messages: [{ role: "user", content: "hi" }],
        tools: [fnTool("f")],
        tool_choice: choice,
      }, true, null);
      expect(out.tool_choice).toBe(choice);
    }
  });

  it("omits tool_choice when the client did not set it", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
      messages: [{ role: "user", content: "hi" }],
      tools: [fnTool("f")],
    }, true, null);
    expect(out.tool_choice).toBeUndefined();
  });
});

describe("openai → responses: parallel_tool_calls carried", () => {
  it("preserves an explicit false", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
      messages: [{ role: "user", content: "hi" }],
      tools: [fnTool("f")],
      parallel_tool_calls: false,
    }, true, null);
    expect(out.parallel_tool_calls).toBe(false);
  });
});

describe("openai → responses: response_format → text.format", () => {
  it("maps json_schema", () => {
    const schema = { name: "answer", schema: { type: "object", properties: { x: { type: "number" } }, required: ["x"] } };
    const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_schema", json_schema: schema },
    }, true, null);
    expect(out.text).toEqual({ format: { type: "json_schema", ...schema } });
  });

  it("maps json_object", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_object" },
    }, true, null);
    expect(out.text).toEqual({ format: { type: "json_object" } });
  });

  it("does not override an explicit text field", () => {
    const out = openaiToOpenAIResponsesRequest("gpt-6-luna", {
      messages: [{ role: "user", content: "hi" }],
      response_format: { type: "json_object" },
      text: { format: { type: "text" } },
    }, true, null);
    expect(out.text).toEqual({ format: { type: "text" } });
  });
});

describe("translateRequest openai → openai-responses carries controls end-to-end", () => {
  it("tool_choice + parallel_tool_calls + response_format survive the registry route", () => {
    const out = translateRequest(
      FORMATS.OPENAI,
      FORMATS.OPENAI_RESPONSES,
      "gpt-6-luna",
      {
        messages: [{ role: "system", content: "s1" }, { role: "system", content: "s2" }, { role: "user", content: "hi" }],
        tools: [fnTool("f")],
        tool_choice: { type: "function", function: { name: "f" } },
        parallel_tool_calls: false,
        response_format: { type: "json_object" },
      },
      true,
      {},
      "chatgpt"
    );
    expect(out.tool_choice).toEqual({ type: "function", name: "f" });
    expect(out.parallel_tool_calls).toBe(false);
    expect(out.text).toEqual({ format: { type: "json_object" } });
    expect(out.instructions).toBe("s1");
    expect(out.input.some((i) => i.role === "developer" && i.content?.[0]?.text === "s2")).toBe(true);
  });
});
