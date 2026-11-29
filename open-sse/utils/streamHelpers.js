import { FORMATS } from "../translator/formats.js";
import { fallbackToolCallId } from "../translator/concerns/toolCall.js";
import { extractReasoningText } from "../translator/concerns/reasoning.js";
import { buildErrorBody } from "./error.js";
import { SSE_DONE } from "./sseConstants.js";

const sharedEncoder = new TextEncoder();

// SSE-to-JSON necessarily retains the assembled answer, but not an unbounded
// upstream body. The cap applies to bytes read, including incomplete framing.
export const MAX_SSE_JSON_BYTES = 8 * 1024 * 1024;
export const MAX_ERROR_BODY_BYTES = 64 * 1024;

// The stream transform and its disconnect controller share the attempt signal.
// Marker lets both teardown paths coordinate one request-scoped pending release.
const PENDING_RELEASED = Symbol.for("9router.pendingReleased");
export function isPendingReleased(signal) {
  return Boolean(signal?.[PENDING_RELEASED]);
}
export function markPendingReleased(signal) {
  if (signal) signal[PENDING_RELEASED] = true;
}

export function createPendingReleaser(signal, release) {
  let released = false;
  return (failed = false) => {
    if (released || isPendingReleased(signal)) return;
    released = true;
    markPendingReleased(signal);
    release(failed);
  };
}

/** Create an attempt-local controller linked to its parent request signal. */
export function createLinkedAbortController(parentSignal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal?.aborted) controller.abort(parentSignal.reason);
  else parentSignal?.addEventListener("abort", onAbort, { once: true });
  controller.cleanup = () => parentSignal?.removeEventListener?.("abort", onAbort);
  return controller;
}

/**
 * Parse one complete SSE event. Per the SSE specification, consecutive data
 * lines belong to the same event and are joined with a newline before the
 * payload is decoded. Comments/heartbeats have no data and return null.
 *
 * @returns {{data: object|{done: true}, event: string|null, raw: string}|{error: Error}|null}
 */
export function parseSSEEvent(rawEvent, format = null) {
  if (!rawEvent) return null;
  const raw = String(rawEvent).replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  if (format === FORMATS.OLLAMA) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith(":")) return null;
    try {
      return { data: JSON.parse(trimmed), event: null, raw };
    } catch {
      return { error: new Error("Invalid Ollama NDJSON data") };
    }
  }

  const dataLines = [];
  let eventName = null;
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") dataLines.push(value);
    else if (field === "event") eventName = value;
  }

  if (dataLines.length === 0) return null;
  const payload = dataLines.join("\n").trim();
  if (payload === "[DONE]") return { data: { done: true }, event: eventName, raw };
  try {
    return { data: JSON.parse(payload), event: eventName, raw };
  } catch {
    return { error: new Error("Invalid SSE data: malformed JSON event") };
  }
}

/** Split an incrementally decoded SSE buffer without losing a partial event. */
export function splitSSEEventBuffer(buffer) {
  const normalized = String(buffer).replace(/\r?\n(?=data: \[DONE\])/g, "\n\n");
  const parts = normalized.split(/\r?\n\r?\n/);
  return { events: parts.slice(0, -1), buffer: parts.at(-1) || "" };
}

/** Split NDJSON (Ollama) on single newlines while preserving the partial tail. */
export function splitLineBuffer(buffer) {
  const parts = String(buffer).split("\n");
  return { events: parts.slice(0, -1), buffer: parts.at(-1) || "" };
}

// Parse a single SSE data line (legacy helper used by NDJSON callers).
export function parseSSELine(line, format = null) {
  const parsed = parseSSEEvent(line, format);
  return parsed && !parsed.error ? parsed.data : null;
}

// Check if chunk has valuable content (not empty)
export function hasValuableContent(chunk, format) {
  // OpenAI format
  if (format === FORMATS.OPENAI && chunk.choices?.[0]?.delta) {
    const delta = chunk.choices[0].delta;
    if (delta.content && delta.content !== "") return true;
    if (delta.reasoning_content && delta.reasoning_content !== "") return true;
    if (delta.tool_calls && delta.tool_calls.length > 0) return true;
    if (chunk.choices[0].finish_reason) return true;
    if (delta.role) return true;
    // Alias lanes stream thinking as `reasoning` / `reasoning_details[]`, legacy gateways
    // as `function_call`, audio-output models as `delta.audio`. The old check recognised
    // none of them, so those chunks were deleted on the way to the client — the model's own
    // output, silently — and the turn looked empty to the combo, which re-billed it on the
    // next member. Forward them; the client's provider chose that shape.
    if (extractReasoningText(delta).trim()) return true;
    const fc = delta.function_call;
    if (fc && typeof fc === "object" && (fc.name || fc.arguments)) return true;
    const audio = delta.audio;
    if (audio && typeof audio === "object" && (audio.data || audio.transcript || audio.chunk)) return true;
    return false;
  }

  // Claude format
  if (format === FORMATS.CLAUDE) {
    const isContentBlockDelta = chunk.type === "content_block_delta";
    const hasText = chunk.delta?.text && chunk.delta.text !== "";
    const hasThinking = chunk.delta?.thinking && chunk.delta.thinking !== "";
    const hasInputJson = chunk.delta?.partial_json && chunk.delta.partial_json !== "";
    
    if (isContentBlockDelta && !hasText && !hasThinking && !hasInputJson) {
      return false;
    }
    return true;
  }

  return true; // Other formats: keep all chunks
}

// Ensure every streamed tool_call carries an id.
//
// OpenAI's streaming contract: the id and function.name arrive on the FIRST
// fragment of a tool call; later fragments carry only `index` + argument
// deltas. Some providers instead open a brand-new `index` in a late fragment
// and omit the id entirely. Strict OpenAI-compatible clients
// (@ai-sdk/openai-compatible) then throw
// "AI_InvalidResponseDataError: Expected 'id' to be a string." and abort the
// whole turn.
//
// Fix: remember the id per tool-call index, and mint one when a fragment
// opens an index the client has not seen yet. The id must be stable for the
// rest of the call, so a later fragment with the same index reuses it.
//
// Returns true when a chunk was modified.
export function ensureStreamToolCallIds(chunk, seenIds) {
  if (!chunk?.choices?.length) return false;
  let changed = false;

  for (const choice of chunk.choices) {
    const calls = choice?.delta?.tool_calls;
    if (!Array.isArray(calls)) continue;

    for (const tc of calls) {
      if (!tc || typeof tc !== "object") continue;

      if (typeof tc.id === "string" && tc.id.length > 0) {
        if (tc.index !== undefined) seenIds.set(tc.index, tc.id);
        continue;
      }

      // No id on this fragment. Reuse the one already seen for this index, or
      // mint one when the index is new to the client.
      const known = tc.index !== undefined ? seenIds.get(tc.index) : undefined;
      const id = known || fallbackToolCallId(tc.index);
      tc.id = id;
      if (tc.index !== undefined) seenIds.set(tc.index, id);
      changed = true;
    }
  }

  return changed;
}

// Fix invalid id (generic or too short)
export function fixInvalidId(parsed) {
  if (parsed.id && (parsed.id === "chat" || parsed.id === "completion" || parsed.id.length < 8)) {
    const fallbackId = parsed.extend_fields?.requestId || 
                      parsed.extend_fields?.traceId || 
                      Date.now().toString(36);
    parsed.id = `chatcmpl-${fallbackId}`;
    return true;
  }
  return false;
}

function cleanUsagePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return payload;
  }

  let cleaned = payload;

  if ("usage" in cleaned) {
    if (cleaned.usage === null) {
      const { usage, ...payloadWithoutUsage } = cleaned;
      cleaned = payloadWithoutUsage;
    } else if (typeof cleaned.usage === "object" && cleaned.usage.perf_metrics === null) {
      const { perf_metrics, ...usageWithoutPerf } = cleaned.usage;
      cleaned = { ...cleaned, usage: usageWithoutPerf };
    }
  }

  if (cleaned.response && typeof cleaned.response === "object" && !Array.isArray(cleaned.response)) {
    const cleanedResponse = cleanUsagePayload(cleaned.response);
    if (cleanedResponse !== cleaned.response) {
      cleaned = { ...cleaned, response: cleanedResponse };
    }
  }

  return cleaned;
}

// Format output as SSE
export function formatSSE(data, sourceFormat) {
  if (data === null || data === undefined) return "data: null\n\n";
  if (data && data.done) return "data: [DONE]\n\n";

  // OpenAI Responses API format
  if (data && data.event && data.data) {
    const cleanedEventData = cleanUsagePayload(data.data);
    return `event: ${data.event}\ndata: ${JSON.stringify(cleanedEventData)}\n\n`;
  }

  data = cleanUsagePayload(data);

  // Claude format
  if (sourceFormat === FORMATS.CLAUDE && data && data.type) {
    return `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  return `data: ${JSON.stringify(data)}\n\n`;
}

// Terminal frames for a stream that aborted after HTTP 200 was already sent, so
// the status code can no longer change. OpenAI-compatible clients (openai-python
// raises APIError on any `data:` payload carrying an `error` key, checked before
// [DONE]) need the error frame first, then [DONE]; Anthropic clients need
// `event: error`. Never fabricate a successful finish_reason instead.
//
// Returns encoded bytes: onAbortTerminal callbacks are enqueued verbatim, same
// as buildAbortedResponsesTerminalBytes.
//
// NOTE: non-SSE client formats (Ollama NDJSON) get an SSE frame here — dead in
// practice because detectFormatByEndpoint never resolves to OLLAMA.
export function buildStreamErrorBytes(statusCode, message, clientFormat) {
  const { error } = buildErrorBody(statusCode, message);

  const sse = clientFormat === FORMATS.CLAUDE
    ? formatSSE({ type: "error", error }, FORMATS.CLAUDE)
    : formatSSE({ error }, clientFormat) + SSE_DONE;

  return sharedEncoder.encode(sse);
}
