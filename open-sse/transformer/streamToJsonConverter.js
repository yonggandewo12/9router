/**
 * Stream-to-JSON Converter
 * Converts Responses API SSE stream to single JSON response
 * Used when client requests non-streaming but provider forces streaming (e.g., Codex)
 */
import { MAX_SSE_JSON_BYTES, parseSSEEvent, splitSSEEventBuffer } from "../utils/streamHelpers.js";
import { readResponsesJsonChunk, ResponsesJsonIdleTimeoutError } from "../utils/responsesJsonIdleTimeout.js";

const EMPTY_RESPONSE = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };

function captureResponse(state, response) {
  if (!response || typeof response !== "object") return;
  if (response.id) state.responseId = response.id;
  if (response.created_at) state.created = response.created_at;
  if (response.model) state.model = response.model;
  if (response.error) state.error = response.error;
  if (response.incomplete_details) state.incompleteDetails = response.incomplete_details;
  if (response.usage && typeof response.usage === "object") {
    // Preserve cache/reasoning detail objects; failed and incomplete responses can
    // still have spent real tokens and must not be reduced to three zeroes.
    state.usage = { ...state.usage, ...response.usage };
  }
  if (Array.isArray(response.output)) {
    for (let i = 0; i < response.output.length; i++) {
      if (!state.items.has(i)) state.items.set(i, response.output[i]);
    }
  }
}

/** Process one complete SSE message and update state accordingly. */
function processSSEMessage(msg, state) {
  const parsedEvent = parseSSEEvent(msg);
  if (parsedEvent?.error) {
    state.status = "failed";
    state.error = { message: parsedEvent.error.message };
    return;
  }
  if (!parsedEvent) return;
  const parsed = parsedEvent.data;
  if (!parsed || typeof parsed !== "object" || parsed.done) return;
  const eventType = parsedEvent.event || parsed.type;

  if (eventType === "response.created" || eventType === "response.in_progress") {
    captureResponse(state, parsed.response);
  } else if (eventType === "response.output_item.done") {
    if (parsed.item) state.items.set(parsed.output_index ?? 0, parsed.item);
  } else if (eventType === "response.completed" || eventType === "response.done") {
    captureResponse(state, parsed.response);
    state.status = "completed";
  } else if (eventType === "response.failed") {
    captureResponse(state, parsed.response);
    state.status = "failed";
    state.error ||= parsed.error || parsed.response?.error || { message: "Upstream response failed" };
  } else if (eventType === "response.incomplete") {
    captureResponse(state, parsed.response);
    state.status = "incomplete";
    state.incompleteDetails ||= parsed.incomplete_details
      || parsed.response?.incomplete_details
      || { reason: "upstream_incomplete" };
  } else if (parsed.response) {
    captureResponse(state, parsed.response);
  }
}

/**
 * Convert Responses API SSE stream to single JSON response.
 * Reading is incremental and bounded; the assembled output is retained, not the
 * entire upstream byte stream.
 *
 * @param {ReadableStream} stream - SSE stream from provider
 * @param {{maxBytes?: number}} [options]
 * @returns {Promise<Object>} Final JSON response in Responses API format
 */
export async function convertResponsesStreamToJson(stream, { maxBytes = MAX_SSE_JSON_BYTES, signal = null } = {}) {
  if (!stream || typeof stream.getReader !== "function") {
    return {
      id: `resp_${Date.now()}`, object: "response", created_at: Math.floor(Date.now() / 1000),
      status: "failed", error: { message: "Missing Responses stream" }, output: [], usage: { ...EMPTY_RESPONSE },
    };
  }

  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let totalBytes = 0;
  let readError = null;
  let idleError = null;
  let abortError = null;

  const state = {
    responseId: "",
    created: Math.floor(Date.now() / 1000),
    model: "",
    status: "in_progress",
    usage: { ...EMPTY_RESPONSE },
    items: new Map(),
    error: null,
    incompleteDetails: null,
  };

  try {
    while (true) {
      const { done, value } = await readResponsesJsonChunk(reader, signal);
      if (done) break;
      totalBytes += value?.byteLength || 0;
      if (totalBytes > maxBytes) {
        readError = { message: "Responses SSE-to-JSON byte limit exceeded" };
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const { events, buffer: remaining } = splitSSEEventBuffer(buffer);
      buffer = remaining;
      for (const event of events) processSSEMessage(event, state);
      if (state.status !== "in_progress") break;
    }

    buffer += decoder.decode();
    if (buffer.trim()) processSSEMessage(buffer, state);
  } catch (error) {
    if (error instanceof ResponsesJsonIdleTimeoutError) {
      // A stalled buffered body is the upstream's failure to answer, not a bad
      // conversion: let it reach the caller so it reports 504 (retryable/routable)
      // instead of the generic 502 an unparseable body deserves.
      idleError = error;
    } else if (error?.name === "AbortError") {
      // The client hung up while the body was being buffered; the chunk reader
      // already cancelled the upstream stream. Caller answers 499.
      abortError = error;
    } else {
      readError = { message: error?.message || "Failed to read Responses stream" };
    }
  } finally {
    if (readError || state.status !== "in_progress") {
      try { await reader.cancel(readError || state.error); } catch { /* best effort */ }
    }
    reader.releaseLock();
  }

  if (abortError) throw abortError;
  if (idleError) throw idleError;

  if (readError) {
    state.status = "failed";
    state.error = readError;
  } else if (state.status === "in_progress") {
    state.status = "incomplete";
    state.incompleteDetails ||= { reason: "stream_ended" };
  }

  const output = [];
  const maxIndex = state.items.size > 0 ? Math.max(...state.items.keys()) : -1;
  for (let i = 0; i <= maxIndex; i++) {
    output.push(state.items.get(i) || { type: "message", content: [], role: "assistant" });
  }

  return {
    id: state.responseId || `resp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    object: "response",
    created_at: state.created,
    ...(state.model ? { model: state.model } : {}),
    status: state.status,
    ...(state.error ? { error: state.error } : {}),
    ...(state.incompleteDetails ? { incomplete_details: state.incompleteDetails } : {}),
    output,
    usage: state.usage,
  };
}
