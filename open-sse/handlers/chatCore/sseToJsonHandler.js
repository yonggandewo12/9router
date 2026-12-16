import { convertResponsesStreamToJson } from "../../transformer/streamToJsonConverter.js";
import { restoreToolNames } from "../../utils/opencodeFingerprint.js";
import { createErrorResult } from "../../utils/error.js";
import { HTTP_STATUS } from "../../config/runtimeConfig.js";
import { ResponsesJsonIdleTimeoutError } from "../../utils/responsesJsonIdleTimeout.js";
import { FORMATS } from "../../translator/formats.js";
import { openAICompletionToClaudeMessage } from "../../translator/concerns/claudeMessage.js";
import { PROVIDERS } from "../../config/providers.js";
import { buildRequestDetail, extractRequestConfig, saveUsageStats, saveFailureUsage, formatDoneLine } from "./requestDetail.js";
import { ROLE, RESPONSES_ITEM } from "../../translator/schema/index.js";
import { extractReasoningText } from "../../translator/concerns/reasoning.js";
import { MAX_SSE_JSON_BYTES, parseSSEEvent, splitSSEEventBuffer } from "../../utils/streamHelpers.js";
import { extractUsage } from "../../utils/usageTracking.js";

// Responses-API providers (e.g. codex) may emit SSE without content-type + use Responses output shape
const isResponsesProvider = (p) => PROVIDERS[p]?.format === FORMATS.OPENAI_RESPONSES;
import { saveRequestDetail } from "@/lib/usageDb.js";

function textFromResponsesMessageItem(item) {
  if (!item?.content || !Array.isArray(item.content)) return "";
  const byType = item.content.find((c) => c.type === "output_text");
  if (typeof byType?.text === "string") return byType.text;
  const anyText = item.content.find((c) => typeof c.text === "string");
  if (typeof anyText?.text === "string") return anyText.text;
  return "";
}

function responsesUsageToCanonical(usage = {}) {
  const inputTokens = usage.input_tokens || usage.prompt_tokens || 0;
  const outputTokens = usage.output_tokens || usage.completion_tokens || 0;
  const cachedTokens = usage.input_tokens_details?.cached_tokens
    ?? usage.prompt_tokens_details?.cached_tokens
    ?? usage.cached_tokens;
  const cacheCreationTokens = usage.input_tokens_details?.cache_creation_tokens
    ?? usage.prompt_tokens_details?.cache_creation_tokens
    ?? usage.cache_creation_input_tokens;
  return {
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: usage.total_tokens || inputTokens + outputTokens,
    ...(typeof cachedTokens === "number" ? { cached_tokens: cachedTokens } : {}),
    ...(typeof cacheCreationTokens === "number" ? { cache_creation_input_tokens: cacheCreationTokens } : {}),
    ...(typeof usage.output_tokens_details?.reasoning_tokens === "number"
      ? { reasoning_tokens: usage.output_tokens_details.reasoning_tokens }
      : {}),
  };
}

/**
 * Codex / Responses API may emit many alternating reasoning + message items.
 * Early message blocks often have empty output_text; the user-visible answer is usually in the last non-empty message.
 */
function pickAssistantMessageForChatCompletion(output) {
  if (!Array.isArray(output)) return { msgItem: null, textContent: null };
  const messages = output.filter((item) => item?.type === "message");
  if (messages.length === 0) return { msgItem: null, textContent: null };
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = textFromResponsesMessageItem(messages[i]);
    if (text.length > 0) return { msgItem: messages[i], textContent: text };
  }
  const last = messages[messages.length - 1];
  return { msgItem: last, textContent: textFromResponsesMessageItem(last) };
}

/**
 * Convert an OpenAI Chat Completions JSON body into the Responses API shape.
 * Inlined here (not imported from nonStreamingHandler.js) to avoid a circular
 * import. Mirrors openAICompletionToResponses in nonStreamingHandler.js.
 */
function extractCustomToolInput(argumentsValue) {
  const argumentsText = typeof argumentsValue === "string" ? argumentsValue : JSON.stringify(argumentsValue || {});
  try {
    const parsed = JSON.parse(argumentsText);
    if (parsed && typeof parsed === "object" && typeof parsed.input === "string") return parsed.input;
  } catch { /* raw freeform input */ }
  return argumentsText;
}

function chatCompletionToResponses(responseBody, customToolNames = null) {
  const choice = responseBody?.choices?.[0];
  if (!choice) return responseBody;

  const message = choice.message || {};
  const output = [];

  const reasoning = message.reasoning_content || message.reasoning;
  if (typeof reasoning === "string" && reasoning.length > 0) {
    output.push({
      type: RESPONSES_ITEM.REASONING,
      summary: [{ type: RESPONSES_ITEM.SUMMARY_TEXT, text: reasoning }],
    });
  }

  const text = typeof message.content === "string" ? message.content : "";
  if (text.length > 0) {
    output.push({
      type: RESPONSES_ITEM.MESSAGE,
      role: ROLE.ASSISTANT,
      content: [{ type: RESPONSES_ITEM.OUTPUT_TEXT, text, annotations: [] }],
    });
  }

  for (const tc of message.tool_calls || []) {
    const fn = tc.function || {};
    const custom = customToolNames?.has(fn.name);
    output.push({
      type: custom ? RESPONSES_ITEM.CUSTOM_TOOL_CALL : RESPONSES_ITEM.FUNCTION_CALL,
      id: `${custom ? "ctc" : "fc"}_${tc.id || ""}`,
      call_id: tc.id || "",
      name: fn.name || "",
      ...(custom
        ? { input: extractCustomToolInput(fn.arguments) }
        : { arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments || {}) }),
    });
  }

  const usage = responseBody.usage || {};
  return {
    id: `resp_${responseBody.id || ""}`.replace(/^resp_chatcmpl-/, "resp_"),
    object: "response",
    created_at: responseBody.created || Math.floor(Date.now() / 1000),
    model: responseBody.model || "unknown",
    status: "completed",
    background: false,
    error: null,
    output,
    usage: {
      input_tokens: usage.prompt_tokens || usage.input_tokens || 0,
      output_tokens: usage.completion_tokens || usage.output_tokens || 0,
      total_tokens: usage.total_tokens || (usage.prompt_tokens || 0) + (usage.completion_tokens || 0),
    },
  };
}

/**
 * Parse OpenAI-style SSE text into a single chat completion JSON.
 * Used when provider forces streaming but client wants non-streaming.
 *
 * Handles both frame shapes a lane can put behind `data:`: incremental
 * `choices[].delta` frames (concatenated) and a complete `choices[].message`
 * frame. The second is not hypothetical — CodeArts answers a request whose
 * `stream` flag it ignores with one frame carrying the finished message, and
 * reading only deltas there produced a well-formed `chat.completion` with
 * `content: ""` and no reasoning: a silent empty answer, with usage and
 * finish_reason intact, so nothing downstream noticed.
 */
class OpenAIResponseAccumulator {
  constructor(fallbackModel) {
    this.fallbackModel = fallbackModel;
    this.chunks = [];
    this.contentParts = [];
    this.reasoningParts = [];
    this.toolCallMap = new Map();
    this.finalMessage = null;
    this.finishReason = "stop";
    this.usage = null;
    this.streamError = null;
  }

  push(chunk) {
    if (!chunk || typeof chunk !== "object" || chunk.done) return;
    if (chunk.usage && typeof chunk.usage === "object") this.usage = chunk.usage;
    if (chunk.error) {
      this.streamError = chunk.error;
      return;
    }
    this.chunks.push(chunk);
    const choice = chunk.choices?.[0];
    const delta = choice?.delta || {};
    if (typeof delta.content === "string" && delta.content.length > 0) this.contentParts.push(delta.content);
    const reasoningText = extractReasoningText(delta);
    if (reasoningText.length > 0) this.reasoningParts.push(reasoningText);
    if (choice?.finish_reason) this.finishReason = choice.finish_reason;

    for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const idx = tc.index ?? 0;
      if (!this.toolCallMap.has(idx)) {
        this.toolCallMap.set(idx, { id: tc.id || "", type: "function", function: { name: "", arguments: "" } });
      }
      const existing = this.toolCallMap.get(idx);
      if (tc.id) existing.id = tc.id;
      if (tc.function?.name) existing.function.name += tc.function.name;
      if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
    }
    if (choice?.message && typeof choice.message === "object") this.finalMessage = choice.message;
  }

  finish() {
    if (this.streamError) return { error: this.streamError, ...(this.usage ? { usage: this.usage } : {}) };
    if (this.chunks.length === 0) return null;
    const first = this.chunks[0];
    const contentText = this.contentParts.join("")
      || (typeof this.finalMessage?.content === "string" ? this.finalMessage.content : "");
    const reasoningOut = this.reasoningParts.join("") || extractReasoningText(this.finalMessage || {});
    const toolCallsOut = this.toolCallMap.size > 0
      ? [...this.toolCallMap.entries()].sort((a, b) => a[0] - b[0]).map(([, tc]) => tc)
      : (Array.isArray(this.finalMessage?.tool_calls) ? this.finalMessage.tool_calls : []);

    const message = { role: this.finalMessage?.role || "assistant", content: contentText || (toolCallsOut.length > 0 ? null : "") };
    if (reasoningOut.length > 0) message.reasoning_content = reasoningOut;
    if (toolCallsOut.length > 0) message.tool_calls = toolCallsOut;

    const result = {
      id: first.id || `chatcmpl-${Date.now()}`,
      object: "chat.completion",
      created: first.created || Math.floor(Date.now() / 1000),
      model: first.model || this.fallbackModel || "unknown",
      choices: [{ index: 0, message, finish_reason: this.finishReason }],
    };
    if (this.usage) result.usage = this.usage;
    return result;
  }
}

function accumulateSSEEvent(accumulator, rawEvent) {
  const parsedEvent = parseSSEEvent(rawEvent);
  if (parsedEvent?.error) {
    accumulator.streamError ||= parsedEvent.error;
    return false;
  }
  if (parsedEvent?.data && !parsedEvent.data.done) accumulator.push(parsedEvent.data);
  return parsedEvent?.data?.done === true;
}

export function parseSSEToOpenAIResponse(rawSSE, fallbackModel) {
  const accumulator = new OpenAIResponseAccumulator(fallbackModel);
  const { events, buffer } = splitSSEEventBuffer(String(rawSSE || ""));
  for (const event of events) accumulateSSEEvent(accumulator, event);
  if (buffer.trim()) accumulateSSEEvent(accumulator, buffer);
  return accumulator.finish();
}

/** Incrementally aggregate Chat Completions SSE without buffering the raw body. */
export async function readSSEToOpenAIResponse(stream, fallbackModel, { maxBytes = MAX_SSE_JSON_BYTES } = {}) {
  if (!stream || typeof stream.getReader !== "function") return null;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const accumulator = new OpenAIResponseAccumulator(fallbackModel);
  let buffer = "";
  let totalBytes = 0;
  let readError = null;
  let doneSeen = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value?.byteLength || 0;
      if (totalBytes > maxBytes) {
        readError = new Error("SSE-to-JSON byte limit exceeded");
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const { events, buffer: remaining } = splitSSEEventBuffer(buffer);
      buffer = remaining;
      for (const event of events) {
        if (accumulateSSEEvent(accumulator, event)) { doneSeen = true; break; }
      }
      if (doneSeen || accumulator.streamError) break;
    }
    buffer += decoder.decode();
    if (!readError && !doneSeen && buffer.trim()) accumulateSSEEvent(accumulator, buffer);
  } catch (error) {
    readError = error;
  } finally {
    if (readError || doneSeen || accumulator.streamError) {
      try { await reader.cancel(readError || accumulator.streamError); } catch { /* best effort */ }
    }
    reader.releaseLock();
  }

  if (readError) return { error: { message: readError.message || "Failed to read SSE stream" }, ...(accumulator.usage ? { usage: accumulator.usage } : {}) };
  return accumulator.finish();
}

/**
 * Handle case: provider forced streaming but client wants JSON.
 * Supports both Codex/Responses API SSE and standard Chat Completions SSE.
 */
export async function handleForcedSSEToJson(options) {
  const { providerResponse, provider } = options;
  const contentType = providerResponse.headers.get("content-type") || "";
  const isSSE = contentType.includes("text/event-stream") || (contentType === "" && isResponsesProvider(provider));
  if (!isSSE) return null; // not handled here

  let result;
  try {
    result = await readForcedSSE(options);
  } catch (error) {
    options.trackDone?.(true);
    throw error;
  }
  const failed = result?.success === false && result.status !== HTTP_STATUS.CLIENT_CLOSED_REQUEST;
  options.trackDone?.(failed);
  return result;
}

async function readForcedSSE({ providerResponse, sourceFormat, targetFormat, provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, customToolNames, toolNameMap, perf, reqTag, log, signal = null, maxSSEBytes = MAX_SSE_JSON_BYTES }) {

  const ctx = {
    provider, model, connectionId,
    request: extractRequestConfig(body, stream),
    providerRequest: finalBody || translatedBody || null
  };
  let conversionUsage = null;

  // Codex/Responses API SSE path
  // Branch on the UPSTREAM format (targetFormat = format we spoke to the provider in),
  // not the client format: a Responses-API client behind a chat-native forced-streaming
  // provider still receives chat SSE chunks, which must go through the standard path.
  const isCodexResponsesApi = isResponsesProvider(provider) || targetFormat === FORMATS.OPENAI_RESPONSES;
  if (isCodexResponsesApi) {
    try {
      const jsonResponse = await convertResponsesStreamToJson(providerResponse.body, { maxBytes: maxSSEBytes, signal });
      const usage = jsonResponse.usage || {};
      const canonicalUsage = responsesUsageToCanonical(usage);
      conversionUsage = canonicalUsage;
      const responseFailure = jsonResponse.status === "failed" || jsonResponse.status === "incomplete" || jsonResponse.error;
      if (responseFailure) {
        const upstreamStatus = Number(jsonResponse.error?.status);
        const status = Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus <= 599
          ? upstreamStatus
          : HTTP_STATUS.BAD_GATEWAY;
        const message = jsonResponse.error?.message
          || jsonResponse.incomplete_details?.reason
          || "Upstream Responses stream failed";
        saveFailureUsage({ provider, model, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, status, tokens: conversionUsage });
        saveRequestDetail(buildRequestDetail({
          ...ctx,
          latency: { ttft: Date.now() - requestStartTime, total: Date.now() - requestStartTime, ...(perf || {}) },
          tokens: canonicalUsage,
          response: { content: null, thinking: null, error: message, status },
          status: "error",
        }, { endpoint: clientRawRequest?.endpoint || null })).catch(() => {});
        return createErrorResult(status, message);
      }
      if (onRequestSuccess) await onRequestSuccess();

      saveUsageStats({ provider, model, tokens: canonicalUsage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, silent: true });
      if (log?.line) log.line(reqTag, "📊", formatDoneLine({ usage: canonicalUsage, latency: { total: Date.now() - requestStartTime, ...(perf || {}) } }));

      // Responses input_tokens is already cache-inclusive.
      const inTokensForLog = canonicalUsage.prompt_tokens;
      const { msgItem, textContent } = pickAssistantMessageForChatCompletion(jsonResponse.output);
      const totalLatency = Date.now() - requestStartTime;

      saveRequestDetail(buildRequestDetail({
        ...ctx,
        latency: { ttft: totalLatency, total: totalLatency, ...(perf || {}) },
        tokens: { prompt_tokens: inTokensForLog, completion_tokens: usage.output_tokens || 0 },
        response: { content: textContent, thinking: null, finish_reason: jsonResponse.status || "unknown" },
        status: "success"
      }, { endpoint: clientRawRequest?.endpoint || null })).catch(() => {});

      // Client is Responses API → return as-is
      if (sourceFormat === FORMATS.OPENAI_RESPONSES) {
        return { success: true, response: new Response(JSON.stringify(restoreToolNames(jsonResponse, toolNameMap)), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } }) };
      }

      // Responses input_tokens already includes cached tokens. Cache counters are
      // exposed as details only; adding them to input again doubles the prompt.
      const cacheRead = canonicalUsage.cached_tokens || 0;
      const cacheCreate = canonicalUsage.cache_creation_input_tokens || 0;
      const inTokens = canonicalUsage.prompt_tokens;
      const outTokens = usage.output_tokens || 0;
      const cacheDetails = (cacheRead > 0 || cacheCreate > 0)
        ? { prompt_tokens_details: {
              ...(cacheRead > 0 ? { cached_tokens: cacheRead } : {}),
              ...(cacheCreate > 0 ? { cache_creation_tokens: cacheCreate } : {}) } }
        : {};
      let finalResp;

      // Extract tool calls from Responses API output (function_call items)
      const funcCallItems = (jsonResponse.output || []).filter(item => item.type === "function_call");
      const toolCalls = funcCallItems.map((item, idx) => ({
        id: item.call_id || `call_${item.name}_${Date.now()}_${idx}`,
        type: "function",
        function: {
          name: item.name,
          arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments || {})
        }
      }));
      const hasToolCalls = toolCalls.length > 0;

      if (sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI) {
        finalResp = {
          response: {
            candidates: [{ content: { role: "model", parts: [{ text: textContent || "" }] }, finishReason: "STOP", index: 0 }],
            usageMetadata: { promptTokenCount: inTokens, candidatesTokenCount: outTokens, totalTokenCount: inTokens + outTokens },
            modelVersion: model,
            responseId: jsonResponse.id || `resp_${Date.now()}`
          }
        };
      } else {
        const message = { role: "assistant", content: textContent || (hasToolCalls ? null : "") };
        if (hasToolCalls) message.tool_calls = toolCalls;
        const responseDone = jsonResponse.status === "completed" || jsonResponse.status === "done";
        const finishReason = hasToolCalls ? "tool_calls" : (responseDone ? "stop" : (jsonResponse.status || "stop"));
        finalResp = {
          id: jsonResponse.id || `chatcmpl-${Date.now()}`,
          object: "chat.completion",
          created: jsonResponse.created_at || Math.floor(Date.now() / 1000),
          model: jsonResponse.model || model,
          choices: [{ index: 0, message, finish_reason: finishReason }],
          usage: { prompt_tokens: inTokens, completion_tokens: outTokens, total_tokens: inTokens + outTokens, ...cacheDetails }
        };
      }

      // Claude-format clients must not receive the raw chat.completion body —
      // Anthropic SDKs parse it with content undefined and crash.
      if (sourceFormat === FORMATS.CLAUDE) {
        finalResp = openAICompletionToClaudeMessage(finalResp);
      }

      return { success: true, response: new Response(JSON.stringify(restoreToolNames(finalResp, toolNameMap)), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } }) };
    } catch (err) {
      if (err?.name === "AbortError") {
        // Client cancellation is not a conversion failure: 499 keeps it out of the
        // retry/quota path and leaves no failure row (saveFailureUsage skips 499).
        log?.line?.(reqTag, "⏹", "Responses stream cancelled by the client");
        return createErrorResult(HTTP_STATUS.CLIENT_CLOSED_REQUEST, "Request aborted");
      }
      console.error("[ChatCore] Responses API SSE→JSON failed:", err);
      if (err instanceof ResponsesJsonIdleTimeoutError) {
        saveFailureUsage({ provider, model, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, status: HTTP_STATUS.GATEWAY_TIMEOUT, tokens: conversionUsage });
        log?.line?.(reqTag, "❌", `Responses stream stalled: ${err.message}`);
        return createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, err.message);
      }
      saveFailureUsage({ provider, model, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, status: HTTP_STATUS.BAD_GATEWAY, tokens: conversionUsage });
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Failed to convert streaming response to JSON");
    }
  }

  // Standard Chat Completions SSE path
  try {
    const parsed = await readSSEToOpenAIResponse(providerResponse.body, model, { maxBytes: maxSSEBytes });
    if (!parsed) {
      saveFailureUsage({ provider, model, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, status: HTTP_STATUS.BAD_GATEWAY, tokens: conversionUsage });
      return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Invalid SSE response for non-streaming request");
    }
    if (parsed.error) {
      // Structured error chunks may carry the real upstream status (e.g. the
      // Qoder executor emits status 403 for billing envelopes). Preserve it so
      // the account loop locks/falls back on the right status instead of a
      // generic 502. Anything outside 400-599 still maps to 502.
      const upstreamStatus = Number(parsed.error.status);
      const status = Number.isInteger(upstreamStatus) && upstreamStatus >= 400 && upstreamStatus <= 599
        ? upstreamStatus
        : HTTP_STATUS.BAD_GATEWAY;
      // This result is not returned to the client, so normalize its raw provider
      // usage in place before handing parsed.usage to the failure ledger. Kiro's
      // cache_read_input_tokens is already included in prompt_tokens.
      parsed.usage = extractUsage(parsed) || parsed.usage;
      saveFailureUsage({ provider, model, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, status, tokens: parsed.usage });
      return createErrorResult(
        status,
        parsed.error.message || "Upstream SSE stream failed"
      );
    }

    // Normalize once for accounting. In particular, Kiro's OpenAI-shaped usage
    // carries cache_read_input_tokens as a subset of an already-inclusive prompt;
    // extractUsage records it as cached_tokens so canonicalization cannot fold it
    // into the prompt a second time on this failure path.
    const usage = extractUsage(parsed) || parsed.usage || {};
    conversionUsage = usage;

    if (onRequestSuccess) await onRequestSuccess();

    saveUsageStats({ provider, model, tokens: usage, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, silent: true });
    if (log?.line) log.line(reqTag, "📊", formatDoneLine({ usage, latency: { total: Date.now() - requestStartTime, ...(perf || {}) } }));

    const totalLatency = Date.now() - requestStartTime;
    saveRequestDetail(buildRequestDetail({
      ...ctx,
      latency: { ttft: totalLatency, total: totalLatency, ...(perf || {}) },
      tokens: usage,
      response: {
        content: parsed.choices?.[0]?.message?.content || null,
        thinking: parsed.choices?.[0]?.message?.reasoning_content || null,
        finish_reason: parsed.choices?.[0]?.finish_reason || "unknown"
      },
      status: "success"
    }, { endpoint: clientRawRequest?.endpoint || null })).catch(() => {});

    // Re-attach usage explicitly. This handler already HAS the correct usage — it is
    // the same object written to the usage DB, and for a cached Claude request that DB
    // row reads cache_read_input_tokens: 11022 — yet the client was observed receiving
    // no usage field at all (verified 2026-08-04 with a fingerprinted payload matched
    // on both sides). Whatever drops it between assembly and serialisation, the client
    // must not be left unable to account for its own token spend: a caller cannot tell
    // a 90%-cached request from a cheap one without this.
    if (usage && Object.keys(usage).length > 0) parsed.usage = usage;

    // Strip reasoning_content only when content is non-empty.
    // When content is empty (e.g. thinking models that used all tokens for reasoning),
    // reasoning_content is the only useful output and must be preserved.
    // Previously this was unconditional, which broke Qwen3.5, Claude extended thinking, etc.
    if (parsed?.choices) {
      for (const choice of parsed.choices) {
        if (choice?.message?.reasoning_content && choice.message.content) {
          delete choice.message.reasoning_content;
        }
      }
    }

    // A Responses-format client (e.g. Codex) forced this provider to stream,
    // but wants JSON back. parseSSEToOpenAIResponse yields a Chat Completions
    // body; convert it to the Responses `output` shape so tool_calls are not
    // lost on the non-streaming return path. Inlined (not imported from
    // nonStreamingHandler.js) to avoid a circular import: nonStreamingHandler
    // already imports parseSSEToOpenAIResponse from this module. Claude
    // clients get the Anthropic `message` shape for the same reason.
    const finalBody = sourceFormat === FORMATS.OPENAI_RESPONSES
      ? chatCompletionToResponses(parsed, customToolNames)
      : sourceFormat === FORMATS.CLAUDE
        ? openAICompletionToClaudeMessage(parsed)
        : parsed;

    return { success: true, response: new Response(JSON.stringify(restoreToolNames(finalBody, toolNameMap)), { headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } }) };
  } catch (err) {
    console.error("[ChatCore] Chat Completions SSE→JSON failed:", err);
    saveFailureUsage({ provider, model, connectionId, apiKey, endpoint: clientRawRequest?.endpoint, status: HTTP_STATUS.BAD_GATEWAY, tokens: conversionUsage });
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "Failed to convert streaming response to JSON");
  }
}
