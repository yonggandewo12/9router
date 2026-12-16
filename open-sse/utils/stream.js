import { translateResponse, initState } from "../translator/index.js";
import { FORMATS } from "../translator/formats.js";
import { PROVIDERS } from "../config/providers.js";
import { liftReasoningAliases, extractReasoningText } from "../translator/concerns/reasoning.js";
import { extractUsage, mergeUsage, hasValidUsage, estimateUsage, logUsage, addBufferToUsage, filterUsageForFormat, canonicalizeUsage, COLORS } from "./usageTracking.js";
import { parseSSEEvent, splitSSEEventBuffer, splitLineBuffer, hasValuableContent, fixInvalidId, formatSSE, ensureStreamToolCallIds, buildStreamErrorBytes } from "./streamHelpers.js";
import { restoreToolNames } from "./opencodeFingerprint.js";
import { getOpenAIResponsesEventName, isOpenAIResponsesTerminalEvent, formatIncompleteOpenAIResponsesStreamFailure } from "./responsesStreamHelpers.js";
import { dbg, isDebugEnabled } from "./debugLog.js";

import { SSE_DONE, SSE_HEADERS, SSE_HEADERS_NO_BUFFER } from "./sseConstants.js";

export { COLORS, formatSSE };
export { SSE_DONE, SSE_HEADERS, SSE_HEADERS_NO_BUFFER };

// sharedEncoder is stateless — safe to share across streams
const sharedEncoder = new TextEncoder();

/**
 * Stream modes
 */
const STREAM_MODE = {
  TRANSLATE: "translate",    // Full translation between formats
  PASSTHROUGH: "passthrough" // No translation, normalize output, extract usage
};

// Upper bound on the deferred response.completed wait: a chat->responses stream
// that saw finish_reason without usage must not hold the client's terminal event
// forever when the upstream stalls with no usage trailer and no [DONE].
const PENDING_COMPLETION_FLUSH_MS = 3000;
const CLAUDE_MESSAGE_STOP = "message_stop";

function valueLength(value) {
  if (typeof value === "string") return value.length;
  if (value == null || typeof value !== "object") return 0;
  try { return JSON.stringify(value).length; } catch { return 0; }
}

/**
 * Account for exactly what this stream sends to the client. Raw upstream chunks
 * are not accumulated: a translator may split, rename, drop or synthesize output,
 * and tool/audio/Responses payloads are output even when they are not prose.
 */
function createOutputAccumulator() {
  const acc = {
    content: "",
    thinking: "",
    length: 0,
    responsesItemsCounted: false,
    responsesStreamedItems: new Set(),
    responsesCountedItems: new Set(),
    add(text, thinking = false) {
      if (typeof text !== "string" || !text) return;
      acc.length += text.length;
      if (thinking) acc.thinking += text;
      else acc.content += text;
    },
    count(value) {
      acc.length += valueLength(value);
    },
  };

  const countResponseItem = (item) => {
    if (!item || typeof item !== "object") return;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (part?.type === "output_text" || typeof part?.text === "string") acc.add(part.text);
      }
    } else if (item.type === "reasoning") {
      for (const part of item.summary || []) acc.add(part?.text, true);
      if (typeof item.content === "string") acc.add(item.content, true);
    } else if (item.type === "function_call") {
      acc.count(item.arguments);
    } else if (item.type === "custom_tool_call") {
      acc.count(item.input);
    }
  };

  acc.push = (chunk, format) => {
    if (!chunk || typeof chunk !== "object") return;

    // OpenAI Chat Completions (also the normalized CommandCode/Kiro pivot).
    const delta = chunk.choices?.[0]?.delta;
    if (delta) {
      acc.add(delta.content);
      acc.add(extractReasoningText(delta), true);
      for (const call of delta.tool_calls || []) acc.count(call?.function?.arguments);
      acc.count(delta.function_call?.arguments);
      if (delta.audio?.transcript) acc.add(delta.audio.transcript);
      else acc.count(delta.audio?.data || delta.audio?.chunk);
    }

    // Anthropic messages.
    if (format === FORMATS.CLAUDE) {
      if (chunk.delta?.text) acc.add(chunk.delta.text);
      if (chunk.delta?.thinking) acc.add(chunk.delta.thinking, true);
      if (chunk.delta?.partial_json) acc.count(chunk.delta.partial_json);
    }

    // Gemini / Antigravity.
    for (const part of chunk.candidates?.[0]?.content?.parts || []) {
      if (typeof part?.text === "string") acc.add(part.text, part.thought === true);
      else acc.count(part?.inlineData?.data || part?.inline_data?.data);
      acc.count(part?.functionCall?.args || part?.function_call?.args);
    }

    // OpenAI Responses deltas and completed items.
    if (chunk.type === "response.output_text.delta") {
      acc.add(chunk.delta);
      if ((chunk.item_id ?? chunk.output_index) !== undefined) acc.responsesStreamedItems.add(chunk.output_index ?? chunk.item_id);
    }
    if (chunk.type === "response.reasoning_summary_text.delta" || chunk.type === "response.reasoning_text.delta") {
      acc.add(chunk.delta, true);
      if ((chunk.item_id ?? chunk.output_index) !== undefined) acc.responsesStreamedItems.add(chunk.output_index ?? chunk.item_id);
    }
    if (chunk.type === "response.function_call_arguments.delta") {
      acc.count(chunk.delta);
      if ((chunk.item_id ?? chunk.output_index) !== undefined) acc.responsesStreamedItems.add(chunk.output_index ?? chunk.item_id);
    }
    if (chunk.type === "response.audio.delta") acc.count(chunk.delta);
    if (chunk.type === "response.output_item.done") {
      const key = chunk.output_index ?? chunk.item?.id;
      const itemId = chunk.item?.id;
      const alreadyStreamed = acc.responsesStreamedItems.has(key)
        || (itemId && acc.responsesStreamedItems.has(itemId));
      if (!alreadyStreamed) {
        countResponseItem(chunk.item);
        acc.responsesCountedItems.add(key);
      }
      if (itemId && acc.responsesStreamedItems.has(itemId)) acc.responsesStreamedItems.add(key);
      acc.responsesItemsCounted = true;
    }
    const response = chunk.response || chunk;
    if (Array.isArray(response.output)) {
      // Terminal Responses events repeat items already sent as deltas/done events.
      for (let index = 0; index < response.output.length; index++) {
        const item = response.output[index];
        const itemId = item?.id;
        if (acc.responsesStreamedItems.has(index)
          || acc.responsesCountedItems.has(index)
          || (itemId && (acc.responsesStreamedItems.has(itemId) || acc.responsesCountedItems.has(itemId)))) continue;
        countResponseItem(item);
        acc.responsesCountedItems.add(index);
        if (itemId) acc.responsesCountedItems.add(itemId);
      }
      acc.responsesItemsCounted = true;
    }
  };

  return acc;
}

/**
 * Create unified SSE transform stream
 * @param {object} options
 * @param {string} options.mode - Stream mode: translate, passthrough
 * @param {string} options.targetFormat - Provider format (for translate mode)
 * @param {string} options.sourceFormat - Client format (for translate mode)
 * @param {string} options.provider - Provider name
 * @param {object} options.reqLogger - Request logger instance
 * @param {string} options.model - Model name
 * @param {string} options.connectionId - Connection ID for usage tracking
 * @param {object} options.body - Request body (for input token estimation)
 * @param {function} options.onStreamComplete - Callback when stream completes (content, usage)
 * @param {string} options.apiKey - API key for usage tracking
 * @param {AbortSignal} options.abortSignal - Aborted when the client disconnects or the stream is torn down
 */
export function createSSEStream(options = {}) {
  const {
    mode = STREAM_MODE.TRANSLATE,
    targetFormat,
    sourceFormat,
    provider = null,
    reqLogger = null,
    toolNameMap = null,
    customToolNames = null,
    model = null,
    connectionId = null,
    body = null,
    onStreamComplete = null,
    onTerminal = null,
    apiKey = null,
    credentials = null,
    abortSignal = null
  } = options;

  let buffer = "";
  let usage = null;
  // An in-band failure frame (OpenAI/Responses `{error}` or Claude `{type:"error"}`)
  // arrives after HTTP 200 was already committed, so it can no longer change the
  // status code the client sees — but it must stop being filed as a successful
  // request: the request detail, the monitor's error badge and any later triage read
  // what this stream reports.
  let streamError = null;
  const noteInBandError = (parsed) => {
    if (streamError || !parsed || typeof parsed !== "object") return;
    const err = parsed.error || parsed.response?.error;
    if (!err) return;
    const message = typeof err === "string"
      ? err
      : String(err.message || err.type || err.error?.message || err.code || "");
    const status = Number(typeof err === "object" ? (err.status ?? err.code) : null) || null;
    // A bare `error: {}` carries no failure signal and must not fail the request.
    if (!message && !status) return;
    streamError = { message: (message || "Upstream stream error").slice(0, 300), status };
  };

  // Tool-call ids already sent to the client, keyed by the tool-call index.
  // A late fragment that opens a NEW index without an id must not reach the
  // client as-is: strict OpenAI-compatible SDKs abort the turn on a
  // tool_call without a string id (#4992).
  const seenToolCallIds = new Map();

  // Per-stream decoder with stream:true to correctly handle multi-byte chars split across chunks
  const decoder = new TextDecoder("utf-8", { fatal: false });

  const state = mode === STREAM_MODE.TRANSLATE
    ? { ...initState(sourceFormat), provider, toolNameMap, customToolNames: new Set(customToolNames || []), model, sessionId: credentials?._clientSessionId || null,
        // Which upstream format this stream came from. A response translator can be
        // reached either directly (target === its registered source) or as the second
        // hop of a pivot, and on the terminal null chunk the pivot drops it — so a
        // translator that defers closing events until flush needs to know which case
        // it is in. Absent/undefined means "unknown", i.e. do not defer.
        targetFormat }
    : null;

  const outputAccumulator = createOutputAccumulator();
  let ttftAt = null;
  let sseLineCount = 0;
  let sseEmittedCount = 0;
  const eventTypeCounts = {};

  // Track Responses API event framing for same-format passthrough (codex)
  let currentOpenAIResponsesEvent = null;
  let openAIResponsesTerminalSeen = false;
  let openAIResponsesDoneSent = false;
  let sawOpenAIResponsesEvent = false;
  let streamDoneSent = false;  // track duplicate [DONE] across transform + flush
  let streamFailed = false;
  let finalized = false;
  let completionFlushTimer = null;

  if (mode === STREAM_MODE.TRANSLATE && targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.CLAUDE) {
    state.deferClaudeTerminalForUsage = true;
  }

  // Lane quirk: upstream streams thinking under the OpenRouter aliases
  // (`reasoning` / `reasoning_details[]`) instead of reasoning_content — OpenCode
  // Free's MiMo route does. Lift it on every passthrough delta so OpenAI-shaped
  // clients, the thinking accumulation below and usage accounting see the text.
  const liftAliases = mode === STREAM_MODE.PASSTHROUGH && !!PROVIDERS[provider]?.quirks?.reasoningAliasFields;

  // Usage/logging tail, callable from transform() as well as flush(): a client that
  // closes right after the terminal event cancels the reader, and flush() never runs.
  let abortListener = null;
  const finalizeStream = (aborted = false) => {
    if (completionFlushTimer) { clearTimeout(completionFlushTimer); completionFlushTimer = null; }
    if (abortSignal && abortListener) { abortSignal.removeEventListener("abort", abortListener); abortListener = null; }
    if (finalized) return;
    finalized = true;
    // The pending-request handle belongs to chatCore; finishing it here with a
    // per-stream stop would release whichever request the shared group yields
    // first, which is another in-flight turn on the same account+model. The
    // failure flag keeps the dashboard's error highlight.
    onTerminal?.(Boolean(streamError));

    const isPassthrough = mode === STREAM_MODE.PASSTHROUGH;
    let finalUsage = isPassthrough ? usage : state?.usage;
    const wasEstimated = Boolean(finalUsage?.estimated);
    // Translators may temporarily expose client-native usage. The ledger always
    // receives the cache-inclusive canonical representation exactly once.
    finalUsage = canonicalizeUsage(finalUsage) || finalUsage;
    if (wasEstimated && finalUsage && typeof finalUsage === "object") finalUsage.estimated = true;

    if (!hasValidUsage(finalUsage) && outputAccumulator.length > 0) {
      finalUsage = estimateUsage(body, outputAccumulator.length, isPassthrough ? FORMATS.OPENAI : sourceFormat);
      if (isPassthrough) usage = finalUsage; else state.usage = finalUsage;
    }

    // A turn that spent no tokens is recorded by buildOnStreamComplete just below;
    // this path only prints the ones that have usage to show.
    if (hasValidUsage(finalUsage)) {
      logUsage(isPassthrough ? provider : (state?.provider || targetFormat), finalUsage, model, connectionId, apiKey);
    }

    if (onStreamComplete) {
      onStreamComplete({
        content: outputAccumulator.content,
        thinking: outputAccumulator.thinking
      }, finalUsage, ttftAt, { aborted, streamError });
    }
  };

  // Aborted mid-stream = the fetch died, so flush() never runs and the tokens the
  // upstream already spent would vanish from the ledger. finalizeStream() is
  // idempotent, so the normal completion path is unaffected.
  if (abortSignal) {
    if (abortSignal.aborted) finalizeStream(true);
    else {
      abortListener = () => finalizeStream(true);
      abortSignal.addEventListener("abort", abortListener, { once: true });
    }
  }

  const failStream = (controller, error, status = 502) => {
    if (streamFailed) return;
    streamFailed = true;
    streamError = {
      message: String(error?.message || error || "Upstream stream failed").slice(0, 300),
      status,
    };
    try {
      const bytes = buildStreamErrorBytes(status, streamError.message, sourceFormat || FORMATS.OPENAI);
      reqLogger?.appendConvertedChunk?.(new TextDecoder().decode(bytes));
      controller.enqueue(bytes);
      sseEmittedCount++;
    } catch { /* downstream already closed */ }
    streamDoneSent = sourceFormat !== FORMATS.CLAUDE;
    finalizeStream();
  };

  const noteResponsesPassthroughEvent = (eventName, payload) => {
    if (eventName?.startsWith("response.") || payload?.type?.startsWith("response.")) {
      sawOpenAIResponsesEvent = true;
    }
    if (isOpenAIResponsesTerminalEvent(eventName, payload)) openAIResponsesTerminalSeen = true;
  };

  const appendIncompleteResponsesFailure = (controller) => {
    if (!sawOpenAIResponsesEvent || openAIResponsesTerminalSeen) return;
    streamError ||= { message: "Upstream Responses stream ended before a terminal event", status: 502 };
    const failedOutput = formatIncompleteOpenAIResponsesStreamFailure();
    reqLogger?.appendConvertedChunk?.(failedOutput);
    controller.enqueue(sharedEncoder.encode(failedOutput));
    openAIResponsesTerminalSeen = true;
    sseEmittedCount++;
  };

  const clientUsage = (usage) => {
    const buffered = addBufferToUsage(usage);
    if (sourceFormat === FORMATS.CLAUDE) {
      if (buffered.input_tokens !== undefined) return filterUsageForFormat(buffered, sourceFormat);
      const cached = buffered.cached_tokens || 0;
      const cacheCreation = buffered.cache_creation_input_tokens || 0;
      return filterUsageForFormat({
        input_tokens: Math.max(0, (buffered.prompt_tokens || 0) - cached - cacheCreation),
        output_tokens: buffered.completion_tokens || 0,
        ...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
        ...(cacheCreation > 0 ? { cache_creation_input_tokens: cacheCreation } : {}),
        ...(buffered.estimated ? { estimated: true } : {}),
      }, sourceFormat);
    }
    if (sourceFormat === FORMATS.OPENAI_RESPONSES) {
      const cached = buffered.cached_tokens ?? buffered.prompt_tokens_details?.cached_tokens;
      return {
        input_tokens: buffered.prompt_tokens ?? buffered.input_tokens ?? 0,
        output_tokens: buffered.completion_tokens ?? buffered.output_tokens ?? 0,
        total_tokens: buffered.total_tokens ?? 0,
        ...(typeof cached === "number" ? { input_tokens_details: { cached_tokens: cached } } : {}),
        ...(buffered.estimated ? { estimated: true } : {}),
      };
    }
    return filterUsageForFormat(buffered, sourceFormat);
  };

  const applyFinishUsage = (item) => {
    if (!item || typeof item !== "object") return;
    const isResponses = typeof item.type === "string" && item.type.startsWith("response.");
    const isFinishChunk = item.type === "message_delta"
      || Boolean(item.choices?.[0]?.finish_reason)
      || item.type === "response.completed"
      || item.type === "response.done";
    if (!isFinishChunk) return;
    const container = isResponses ? (item.response ||= {}) : item;
    if (hasValidUsage(container.usage)) return;

    let formattedUsage;
    if (hasValidUsage(state?.usage)) {
      formattedUsage = clientUsage(state.usage);
    } else if (sourceFormat !== FORMATS.OPENAI_RESPONSES && outputAccumulator.length > 0) {
      const estimated = estimateUsage(body, outputAccumulator.length, sourceFormat === FORMATS.OPENAI_RESPONSES ? FORMATS.OPENAI : sourceFormat);
      state.usage = estimated;
      formattedUsage = sourceFormat === FORMATS.OPENAI_RESPONSES
        ? {
            input_tokens: estimated.prompt_tokens,
            output_tokens: estimated.completion_tokens,
            total_tokens: estimated.total_tokens,
            estimated: true,
          }
        : clientUsage(estimated);
    } else {
      return;
    }
    container.usage = formattedUsage;
  };

  const emitTranslated = (item, controller) => {
    if (item === null || item === undefined) return;
    if (item?.error && item.type !== "error") {
      const status = Number(item.error.status) || 502;
      failStream(controller, new Error(item.error.message || "Upstream stream failed"), status);
      return;
    }
    if (!hasValuableContent(item, sourceFormat)) return;
    const payload = item.event && item.data ? item.data : item;
    outputAccumulator.push(payload, sourceFormat);
    applyFinishUsage(payload);
    const output = formatSSE(item, sourceFormat);
    reqLogger?.appendConvertedChunk?.(output);
    controller.enqueue(sharedEncoder.encode(output));
    sseEmittedCount++;
    if (item.type === CLAUDE_MESSAGE_STOP ||
        (sourceFormat === FORMATS.OPENAI_RESPONSES && isOpenAIResponsesTerminalEvent(item.event, item.data ?? item))) {
      onTerminal?.(Boolean(streamError));
    }
  };

  // Emit the deferred response.completed now — at [DONE], or when the watchdog
  // below gives up on a usage trailer that never arrives.
  const flushPendingCompletion = (controller) => {
    const completed = translateResponse(targetFormat, sourceFormat, null, state);
    for (const item of completed || []) emitTranslated(item, controller);
    finalizeStream();
  };

  const transformStream = new TransformStream({
    transform(chunk, controller) {
      if (!ttftAt) ttftAt = Date.now();
      const text = decoder.decode(chunk, { stream: true });
      buffer += text;
      reqLogger?.appendProviderChunk?.(text);

      const { events, buffer: remaining } = targetFormat === FORMATS.OLLAMA
        ? splitLineBuffer(buffer)
        : splitSSEEventBuffer(buffer);
      buffer = remaining;

      for (const rawEvent of events) {
        if (streamFailed) break;
        const trimmed = rawEvent.trim();
        if (isDebugEnabled && trimmed) {
          sseLineCount++;
          if (trimmed.startsWith("event:")) {
            const evt = trimmed.slice(6).trim();
            eventTypeCounts[evt] = (eventTypeCounts[evt] || 0) + 1;
          }
        }

        const parsedEvent = parseSSEEvent(rawEvent, mode === STREAM_MODE.TRANSLATE ? targetFormat : null);
        if (parsedEvent?.error) {
          failStream(controller, parsedEvent.error);
          break;
        }
        // Comment-only heartbeat events have no data. Passthrough forwards them;
        // translate mode intentionally drops them.
        if (!parsedEvent) {
          if (mode === STREAM_MODE.PASSTHROUGH && trimmed) {
            const output = `${rawEvent.replace(/\r\n/g, "\n")}\n\n`;
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
          }
          continue;
        }
        const parsed = parsedEvent.data;

        // Capture Responses API event name to preserve framing in same-format passthrough
        if (mode === STREAM_MODE.TRANSLATE && targetFormat === FORMATS.OPENAI_RESPONSES && parsedEvent.event) {
          currentOpenAIResponsesEvent = parsedEvent.event;
        }

        // Passthrough mode: normalize and forward
        if (mode === STREAM_MODE.PASSTHROUGH) {
          if (parsed.done) {
            appendIncompleteResponsesFailure(controller);
            streamDoneSent = true;
            const output = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(output);
            controller.enqueue(sharedEncoder.encode(output));
            finalizeStream();
            controller.terminate();
            return;
          }

          noteInBandError(parsed);
          let payload = parsed;
          const idFixed = fixInvalidId(payload);
          const toolCallIdFixed = ensureStreamToolCallIds(payload, seenToolCallIds);

          // The fingerprint pass renames a colliding caller tool to an alias.
          let toolNameRestored = false;
          if (toolNameMap?.size) {
            const restored = restoreToolNames(payload, toolNameMap);
            if (restored !== payload) {
              payload = restored;
              toolNameRestored = true;
            }
          }

          // Ensure OpenAI-required fields are present on streaming chunks (Letta compat)
          let fieldsInjected = false;
          if (payload.choices !== undefined) {
            if (!payload.object) { payload.object = "chat.completion.chunk"; fieldsInjected = true; }
            if (!payload.created) { payload.created = Math.floor(Date.now() / 1000); fieldsInjected = true; }
          }

          // Strip Azure-specific non-standard fields from streaming chunks
          if (payload.prompt_filter_results !== undefined) {
            delete payload.prompt_filter_results;
            fieldsInjected = true;
          }
          for (const choice of payload?.choices || []) {
            if (choice.content_filter_results !== undefined) {
              delete choice.content_filter_results;
              fieldsInjected = true;
            }
          }

          // Alias lanes: expose thinking as reasoning_content (additive).
          if (liftAliases && payload?.choices) {
            for (const choice of payload.choices) {
              if (choice?.delta) {
                const lifted = liftReasoningAliases(choice.delta);
                if (lifted !== choice.delta) {
                  choice.delta = lifted;
                  fieldsInjected = true;
                }
              }
            }
          }

          // Empty tool_calls arrays break AI SDK reasoning tracking.
          for (const choice of payload?.choices || []) {
            if (Array.isArray(choice.delta?.tool_calls) && choice.delta.tool_calls.length === 0) {
              delete choice.delta.tool_calls;
              fieldsInjected = true;
            }
          }

          // Stop the activity indicator without closing the transport or finalizing
          // usage early (Claude passthrough carries its terminal as message_stop).
          if (payload?.type === CLAUDE_MESSAGE_STOP) onTerminal?.(Boolean(streamError));
          if (!hasValuableContent(payload, FORMATS.OPENAI)) continue;

          // Accumulate only the normalized payload that is actually forwarded.
          outputAccumulator.push(payload, FORMATS.OPENAI);
          const extracted = extractUsage(payload);
          if (extracted) {
            // A usage-only trailer (choices: []) arrives after the finish chunk on
            // OpenAI-style streams; its counts are authoritative and must replace
            // the estimate the finish chunk was already stamped with.
            const usageOnlyTrailer = (!Array.isArray(payload.choices) || payload.choices.length === 0)
              && Number.isFinite(Number(extracted?.prompt_tokens))
              && Number.isFinite(Number(extracted?.completion_tokens));
            usage = usageOnlyTrailer ? extracted : mergeUsage(usage, extracted);
          }

          noteResponsesPassthroughEvent(parsedEvent.event, payload);
          const responsesTerminal = isOpenAIResponsesTerminalEvent(parsedEvent.event, payload);
          const isFinishChunk = Boolean(payload.choices?.[0]?.finish_reason);
          if (isFinishChunk && !hasValidUsage(payload.usage)) {
            const finishUsage = hasValidUsage(usage)
              ? usage
              : estimateUsage(body, outputAccumulator.length, FORMATS.OPENAI);
            if (!hasValidUsage(usage)) usage = finishUsage;
            payload.usage = filterUsageForFormat(addBufferToUsage(finishUsage), FORMATS.OPENAI);
            fieldsInjected = true;
          } else if (isFinishChunk && usage) {
            payload.usage = filterUsageForFormat(addBufferToUsage(usage), FORMATS.OPENAI);
            fieldsInjected = true;
          }

          let output;
          if (parsedEvent.event) {
            output = formatSSE({ event: parsedEvent.event, data: payload }, FORMATS.OPENAI_RESPONSES);
          } else if (idFixed || fieldsInjected || toolCallIdFixed || toolNameRestored) {
            output = formatSSE(payload, FORMATS.OPENAI);
          } else {
            output = `${rawEvent.replace(/\r\n/g, "\n")}\n\n`;
          }

          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          if (responsesTerminal) {
            finalizeStream();
            controller.terminate();
            return;
          }
          continue;
        }

        // Translate mode. Raw payloads are used for translation/usage only; the
        // output accumulator runs exclusively on normalized client chunks below.
        noteInBandError(parsed);

        // Responses API same-format passthrough: preserve event framing + track terminal state
        const isOpenAIResponsesStream = targetFormat === FORMATS.OPENAI_RESPONSES;
        const keepsOpenAIResponsesFormat = isOpenAIResponsesStream && sourceFormat === FORMATS.OPENAI_RESPONSES;
        const openAIResponsesEventName = isOpenAIResponsesStream
          ? getOpenAIResponsesEventName(currentOpenAIResponsesEvent, parsed)
          : null;

        if (isOpenAIResponsesStream && isOpenAIResponsesTerminalEvent(openAIResponsesEventName, parsed)) {
          openAIResponsesTerminalSeen = true;
        }

        // Stop the activity indicator without closing the transport or finalizing
        // usage early. parsed.done is left to finalizeStream below so a synthesized
        // incomplete-Responses failure still reaches onTerminal with failed=true.
        if (parsed.type === CLAUDE_MESSAGE_STOP || openAIResponsesTerminalSeen) onTerminal?.(Boolean(streamError));

        // For Ollama: done=true is the final chunk with finish_reason/usage, must translate
        // For other formats: done=true is the [DONE] sentinel, skip
        if (parsed && parsed.done && targetFormat !== FORMATS.OLLAMA) {
          if (sourceFormat === FORMATS.CLAUDE && targetFormat === FORMATS.OPENAI && state.claudeFinishPending) {
            const terminal = translateResponse(targetFormat, sourceFormat, null, state);
            for (const item of terminal || []) emitTranslated(item, controller);
          }
          // A direct Chat-to-Responses translation can defer response.completed
          // while waiting for a usage trailer. [DONE] ends that opportunity even
          // if the upstream keeps the HTTP connection open, so finish now.
          if (targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.OPENAI_RESPONSES &&
              state.completionPending && !state.completedSent) {
            flushPendingCompletion(controller);
          }

          // Synthesize response.failed if the Responses stream never sent a terminal event
          if (keepsOpenAIResponsesFormat && !openAIResponsesTerminalSeen) {
            streamError = {
              message: "stream closed before response.completed",
              status: 502,
            };
            const failedOutput = formatIncompleteOpenAIResponsesStreamFailure();
            reqLogger?.appendConvertedChunk?.(failedOutput);
            controller.enqueue(sharedEncoder.encode(failedOutput));
            openAIResponsesTerminalSeen = true;
            sseEmittedCount++;
          }

          if (keepsOpenAIResponsesFormat && !streamDoneSent) {
            const doneOutput = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(doneOutput);
            controller.enqueue(sharedEncoder.encode(doneOutput));
          }
          streamDoneSent = true;
          if (keepsOpenAIResponsesFormat) openAIResponsesDoneSent = true;
          finalizeStream();
          controller.terminate();
          return;
        }

        // Extract usage into the canonical ledger shape. Client-format usage is
        // constructed independently by each response translator.
        const extracted = extractUsage(parsed);
        if (extracted) state.usage = mergeUsage(state.usage, canonicalizeUsage(extracted));

        // Responses same-format passthrough: re-emit with original event framing
        if (keepsOpenAIResponsesFormat && openAIResponsesEventName) {
          outputAccumulator.push(parsed, sourceFormat);
          applyFinishUsage(parsed);
          const output = formatSSE({ event: openAIResponsesEventName, data: parsed }, sourceFormat);
          reqLogger?.appendConvertedChunk?.(output);
          controller.enqueue(sharedEncoder.encode(output));
          currentOpenAIResponsesEvent = null;
          sseEmittedCount++;
          // Responses clients (codex) close on response.completed instead of [DONE]
          if (openAIResponsesTerminalSeen) {
            finalizeStream();
            controller.terminate();
            return;
          }
          continue;
        }

        currentOpenAIResponsesEvent = null;

        // Translate: targetFormat -> openai -> sourceFormat. A translator failure
        // after HTTP 200 must become an in-band terminal, not a cancelled reader:
        // finalizeStream still needs to persist the usage already spent.
        let translated;
        try {
          translated = translateResponse(targetFormat, sourceFormat, parsed, state);
        } catch (error) {
          failStream(controller, error);
          break;
        }

        // Log OpenAI intermediate chunks (if available). formatSSE is a stringify per
        // chunk, so this only runs when the logger is a real one — the no-op logger
        // returned with request logging off has a null sessionPath.
        if (reqLogger?.sessionPath && translated?._openaiIntermediate) {
          for (const item of translated._openaiIntermediate) {
            const openaiOutput = formatSSE(item, FORMATS.OPENAI);
            reqLogger?.appendOpenAIChunk?.(openaiOutput);
          }
        }

        if (translated?.length > 0) {
          for (const item of translated) emitTranslated(item, controller);
        }

        // The completion deferral can outlive the upstream: a broken chat upstream
        // may stall after finish_reason with no usage trailer and no [DONE], holding
        // the connection open. Bound the wait so the client still gets a terminal event.
        if (targetFormat === FORMATS.OPENAI && sourceFormat === FORMATS.OPENAI_RESPONSES &&
            state?.completionPending && !state?.completedSent && !completionFlushTimer) {
          completionFlushTimer = setTimeout(() => {
            completionFlushTimer = null;
            if (state?.completedSent) return;
            try { flushPendingCompletion(controller); } catch { /* controller already closed */ }
          }, PENDING_COMPLETION_FLUSH_MS);
        }
      }
    },

    flush(controller) {
      const evtSummary = Object.entries(eventTypeCounts).map(([k, v]) => `${k}=${v}`).join(",") || "none";
      dbg("SSE", `flush | provider=${provider} | model=${model} | recvLines=${sseLineCount} | emitted=${sseEmittedCount} | events=[${evtSummary}]`);
      if (finalized) return;
      try {
        const remaining = decoder.decode();
        if (remaining) buffer += remaining;

        if (mode === STREAM_MODE.PASSTHROUGH) {
          if (buffer.trim()) {
            const parsedEvent = parseSSEEvent(buffer);
            if (parsedEvent?.error) {
              failStream(controller, parsedEvent.error);
              return;
            }
            if (parsedEvent?.data?.done) {
              if (!streamDoneSent) {
                const output = "data: [DONE]\n\n";
                reqLogger?.appendConvertedChunk?.(output);
                controller.enqueue(sharedEncoder.encode(output));
              }
              streamDoneSent = true;
            } else if (parsedEvent?.data) {
              const payload = parsedEvent.data;
              noteInBandError(payload);
              noteResponsesPassthroughEvent(parsedEvent.event, payload);
              outputAccumulator.push(payload, FORMATS.OPENAI);
              const extracted = extractUsage(payload);
              if (extracted) usage = mergeUsage(usage, extracted);
              if (payload.choices?.[0]?.finish_reason && !hasValidUsage(payload.usage)) {
                const finishUsage = hasValidUsage(usage)
                  ? usage
                  : estimateUsage(body, outputAccumulator.length, FORMATS.OPENAI);
                if (!hasValidUsage(usage)) usage = finishUsage;
                payload.usage = filterUsageForFormat(addBufferToUsage(finishUsage), FORMATS.OPENAI);
              }
              const output = parsedEvent.event
                ? formatSSE({ event: parsedEvent.event, data: payload }, FORMATS.OPENAI_RESPONSES)
                : formatSSE(payload, FORMATS.OPENAI);
              reqLogger?.appendConvertedChunk?.(output);
              controller.enqueue(sharedEncoder.encode(output));
            } else {
              const output = `${buffer.replace(/\r\n/g, "\n")}\n\n`;
              reqLogger?.appendConvertedChunk?.(output);
              controller.enqueue(sharedEncoder.encode(output));
            }
          }

          appendIncompleteResponsesFailure(controller);
          // Some clients require the OpenAI-style sentinel. Gemini-family clients
          // (Antigravity, Vertex, Gemini, Google AI Plan) reject it with a 400, so
          // they never get one, and an upstream sentinel is never duplicated.
          const isGeminiFamily = provider === "antigravity" || provider === "gemini" || provider === "vertex" || provider === "google-ai-plan";
          if (!streamDoneSent && !isGeminiFamily) {
            const doneOutput = "data: [DONE]\n\n";
            reqLogger?.appendConvertedChunk?.(doneOutput);
            controller.enqueue(sharedEncoder.encode(doneOutput));
          }

          finalizeStream();
          return;
        }

        if (buffer.trim()) {
          const parsedEvent = parseSSEEvent(buffer, targetFormat);
          if (parsedEvent?.error) {
            failStream(controller, parsedEvent.error);
            return;
          }
          const parsed = parsedEvent?.data;
          const isDoneSentinel = parsed?.done && targetFormat !== FORMATS.OLLAMA;
          if (parsed && !isDoneSentinel) {
            noteInBandError(parsed);
            const extracted = extractUsage(parsed);
            if (extracted) state.usage = mergeUsage(state.usage, canonicalizeUsage(extracted));

            const keepsResponsesFraming = targetFormat === FORMATS.OPENAI_RESPONSES
              && sourceFormat === FORMATS.OPENAI_RESPONSES
              && parsedEvent.event;
            if (keepsResponsesFraming) {
              const eventName = getOpenAIResponsesEventName(parsedEvent.event, parsed);
              outputAccumulator.push(parsed, sourceFormat);
              applyFinishUsage(parsed);
              const output = formatSSE({ event: eventName, data: parsed }, sourceFormat);
              reqLogger?.appendConvertedChunk?.(output);
              controller.enqueue(sharedEncoder.encode(output));
              if (isOpenAIResponsesTerminalEvent(eventName, parsed)) openAIResponsesTerminalSeen = true;
            } else {
              let translated;
              try {
                translated = translateResponse(targetFormat, sourceFormat, parsed, state);
              } catch (error) {
                failStream(controller, error);
                return;
              }
              if (translated?._openaiIntermediate) {
                for (const item of translated._openaiIntermediate) {
                  reqLogger?.appendOpenAIChunk?.(formatSSE(item, FORMATS.OPENAI));
                }
              }
              for (const item of translated || []) emitTranslated(item, controller);
            }
          }
        }

        const keepsOpenAIResponsesFormat = targetFormat === FORMATS.OPENAI_RESPONSES && sourceFormat === FORMATS.OPENAI_RESPONSES;
        // A terminal Responses event closes the protocol stream immediately. Do not
        // run translator flush or append the Chat Completions [DONE] sentinel.
        if (keepsOpenAIResponsesFormat && openAIResponsesTerminalSeen) {
          finalizeStream();
          return;
        }

        // An in-band error already supplied the terminal frame. Do not append a
        // translator's successful message_stop/response.completed after it.
        if (!streamError) {
          const flushed = translateResponse(targetFormat, sourceFormat, null, state);
          if (flushed?._openaiIntermediate) {
            for (const item of flushed._openaiIntermediate) {
              reqLogger?.appendOpenAIChunk?.(formatSSE(item, FORMATS.OPENAI));
            }
          }
          for (const item of flushed || []) emitTranslated(item, controller);
        }

        // Synthesize response.failed if a Responses passthrough stream never reached a terminal event.
        if (keepsOpenAIResponsesFormat && !openAIResponsesTerminalSeen) {
          streamError ||= { message: "Upstream Responses stream ended before a terminal event", status: 502 };
          const failedOutput = formatIncompleteOpenAIResponsesStreamFailure();
          reqLogger?.appendConvertedChunk?.(failedOutput);
          controller.enqueue(sharedEncoder.encode(failedOutput));
          openAIResponsesTerminalSeen = true;
        }

        if (keepsOpenAIResponsesFormat && !openAIResponsesDoneSent && !streamDoneSent) {
          const doneOutput = "data: [DONE]\n\n";
          reqLogger?.appendConvertedChunk?.(doneOutput);
          controller.enqueue(sharedEncoder.encode(doneOutput));
          openAIResponsesDoneSent = true;
          streamDoneSent = true;
        }

        finalizeStream();
      } catch (error) {
        console.log("Error in flush:", error);
        if (!streamError) failStream(controller, error);
        else finalizeStream();
      }
    }
  });

  // pipeWithDisconnect uses this to avoid releasing the same pending request a
  // second time when downstream cancellation races the transform's finalize.
  Object.defineProperty(transformStream, "isFinalized", { get: () => finalized });
  return transformStream;
}

export function createSSETransformStreamWithLogger(targetFormat, sourceFormat, provider = null, reqLogger = null, toolNameMap = null, model = null, connectionId = null, body = null, onStreamComplete = null, apiKey = null, customToolNames = null, credentials = null, onTerminal = null, abortSignal = null) {
  return createSSEStream({
    mode: STREAM_MODE.TRANSLATE,
    targetFormat,
    sourceFormat,
    provider,
    reqLogger,
    toolNameMap,
    customToolNames,
    model,
    connectionId,
    body,
    onStreamComplete,
    onTerminal,
    apiKey,
    credentials,
    abortSignal
  });
}

export function createPassthroughStreamWithLogger(provider = null, reqLogger = null, model = null, connectionId = null, body = null, onStreamComplete = null, apiKey = null, toolNameMap = null, onTerminal = null, abortSignal = null) {
  return createSSEStream({
    mode: STREAM_MODE.PASSTHROUGH,
    provider,
    reqLogger,
    toolNameMap,
    model,
    connectionId,
    body,
    onStreamComplete,
    onTerminal,
    apiKey,
    abortSignal
  });
}
