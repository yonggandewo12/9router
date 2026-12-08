import { test, expect } from "vitest";
import { stripUnsupportedParams } from "../../open-sse/translator/concerns/paramSupport.js";
import nvidiaConfig from "../../open-sse/providers/registry/nvidia.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";

test("NVIDIA transport quirks declare dropClientMetadata and timeoutMs", () => {
  expect(nvidiaConfig.transport.quirks?.dropClientMetadata).toBe(true);
  expect(nvidiaConfig.transport.timeoutMs).toBe(90000);
});

test("NVIDIA models list includes meta/llama-3.3-70b-instruct and active models", () => {
  const hasLlama = nvidiaConfig.models.some((m) => m.id === "meta/llama-3.3-70b-instruct");
  const hasLightning = nvidiaConfig.models.some((m) => m.id === "nemotron-3.5-lightning-30b-a3b");
  const hasBolt = nvidiaConfig.models.some((m) => m.id === "nemotron-3.5-bolt-e4b");
  const hasLaguna = nvidiaConfig.models.some((m) => m.id === "poolside/laguna-xs-2.1");

  expect(hasLlama).toBe(true);
  expect(hasLightning).toBe(true);
  expect(hasBolt).toBe(true);
  expect(hasLaguna).toBe(true);
});

test("stripUnsupportedParams strips client_metadata, prompt_cache_key, service_tier, and extra fields for nvidia", () => {
  const payload = {
    model: "meta/llama-3.3-70b-instruct",
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi", reasoning: "thinking text" },
    ],
    client_metadata: { source: "claude-code" },
    prompt_cache_key: "cache-123",
    service_tier: "default",
    anthropic_beta: ["tools-2024"],
    thinking_budget: 1024,
    user_id: "user-456",
    custom_field: "test",
    temperature: 0.7,
  };

  stripUnsupportedParams("nvidia", "meta/llama-3.3-70b-instruct", payload);

  expect(payload.client_metadata).toBeUndefined();
  expect(payload.prompt_cache_key).toBeUndefined();
  expect(payload.service_tier).toBeUndefined();
  expect(payload.anthropic_beta).toBeUndefined();
  expect(payload.thinking_budget).toBeUndefined();
  expect(payload.user_id).toBeUndefined();
  expect(payload.custom_field).toBeUndefined();
  expect(payload.temperature).toBe(0.7);

  // Checks reasoning field was renamed to reasoning_content
  expect(payload.messages[1].reasoning).toBeUndefined();
  expect(payload.messages[1].reasoning_content).toBe("thinking text");
});

test("DefaultExecutor.transformRequest strips all unsupported params and non-streaming stream_options for nvidia", () => {
  const executor = new DefaultExecutor("nvidia");
  const body = {
    model: "meta/llama-3.3-70b-instruct",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello", reasoning: "secret thought" },
    ],
    client_metadata: { source: "claude-code" },
    stream_options: { include_usage: true },
    prompt_cache_key: "cache-key-1",
    service_tier: "auto",
  };

  const transformed = executor.transformRequest("meta/llama-3.3-70b-instruct", body, false, {});

  expect("client_metadata" in transformed).toBe(false);
  expect("stream_options" in transformed).toBe(false);
  expect("prompt_cache_key" in transformed).toBe(false);
  expect("service_tier" in transformed).toBe(false);
  expect("reasoning" in transformed.messages[1]).toBe(false);
  expect(transformed.messages[1].reasoning_content).toBe("secret thought");
});

test("checkFallbackError triggers modelScoped cooldown on 400 degraded for nvidia", () => {
  const result = checkFallbackError(400, "DEGRADED function cannot be invoked", 0, "nvidia");
  expect(result.shouldFallback).toBe(true);
  expect(result.modelScoped).toBe(true);
  expect(result.cooldownMs).toBe(15 * 60 * 1000);
});

test("NVIDIA model capabilities distinguish tools support", () => {
  const llamaCaps = getCapabilitiesForModel("nvidia", "meta/llama-3.3-70b-instruct");
  const minimaxCaps = getCapabilitiesForModel("nvidia", "minimaxai/minimax-m3");

  expect(llamaCaps.tools).toBe(true);
  expect(minimaxCaps.tools).toBe(false);
});

test("NVIDIA minimax-m3.1-flash uses openai reasoning_effort, not native thinking", () => {
  const caps = getCapabilitiesForModel("nvidia", "minimaxai/minimax-m3.1-flash");
  assert.equal(caps.thinkingFormat, "openai");
  assert.equal(caps.tools, true);
  assert.equal(caps.vision, true);
  assert.equal(caps.contextWindow, 262144);
  assert.equal(nvidiaConfig.models.some((m) => m.id === "minimaxai/minimax-m3.1-flash"), true);
});

test("NVIDIA registry drops the deleted nv-embedqa-e5-v5 model", () => {
  const ids = nvidiaConfig.models.map((m) => m.id);
  assert.equal(ids.includes("nvidia/nv-embedqa-e5-v5"), false);
});

test("NVIDIA registry lists the live embedding models", () => {
  const ids = nvidiaConfig.models.map((m) => m.id);
  // Fork convention: registry id is the bare form (NVIDIA's `nvidia/` prefix is
  // stripped by /v1/models and restored via upstreamModelId), so assert bare ids.
  const expected = [
    "nemotron-3.5-embed-8b",
    "nemotron-3.5-embed-1b",
    "nemotron-3-embed-1b",
    "nv-embedqa-mistral-7b-v2",
    "embed-qa-4",
    "llama-3.2-nemoretriever-1b-vlm-embed-v1",
    "llama-3.2-nv-embedqa-1b-v1",
    "nvclip",
  ];
  for (const id of expected) assert.equal(ids.includes(id), true, `missing ${id}`);
  for (const id of expected) {
    const m = nvidiaConfig.models.find((x) => x.id === id);
    assert.equal(m.kind, "embedding");
    assert.equal(m.upstreamModelId, `nvidia/${id}`, `${id} should restore its wire id`);
  }
});

test("NVIDIA asymmetric embedding models declare the input_type param, nvclip does not", () => {
  const asymmetric = [
    "nemotron-3.5-embed-8b",
    "nemotron-3.5-embed-1b",
    "nemotron-3-embed-1b",
    "nv-embedqa-mistral-7b-v2",
    "embed-qa-4",
    "llama-3.2-nemoretriever-1b-vlm-embed-v1",
    "llama-3.2-nv-embedqa-1b-v1",
  ];
  for (const id of asymmetric) {
    const m = nvidiaConfig.models.find((x) => x.id === id);
    assert.deepEqual(m.params, ["input_type"], `${id} should declare input_type`);
  }
  const nvclip = nvidiaConfig.models.find((x) => x.id === "nvclip");
  assert.equal(nvclip.params, undefined);
});
