/**
 * QoderExecutor — sends OpenAI-format chat requests to Qoder's COSY-signed
 * inference endpoint at api3.qoder.sh, then unwraps Qoder's `{statusCodeValue,
 * body}` SSE envelope back into plain OpenAI SSE for the rest of the pipeline.
 *
 * Differences vs the previous placeholder:
 *   - URL is api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation
 *     with `&Encode=1` so we can ship the body through the WAF-bypass
 *     encoder.
 *   - Authentication is COSY (RSA + AES + MD5 + ~17 Cosy-* headers), not
 *     a static HMAC.
 *   - The request shape Qoder expects is non-trivial (chat_context with
 *     mirrored modelConfig, business block with stable IDs, system text
 *     hoisted out of the messages array). All ported from the reference.
 *   - Model identifier is one of the canonical Qoder keys (auto / ultimate /
 *     performance / efficient / lite + frontier "*model" ids); the
 *     translator layer feeds us "qoder/<key>" so we strip the prefix.
 *   - Per-model `model_config` is fetched live from /algo/api/v2/model/list
 *     and cached. Sending the wrong block silently downgrades to a
 *     different model upstream, so a missing entry is a hard error.
 */

import { qoderEncodeBody } from "../shared/qoder/encoding.js";
import { v4 as uuidv4 } from "uuid";
import { createHash } from "crypto";

import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { connectTimeoutGuard, readResponseTextLimited } from "../utils/fetchTimeout.js";
import { buildErrorBody } from "../utils/error.js";
import { SSE_DONE } from "../utils/sseConstants.js";
import { FETCH_CONNECT_TIMEOUT_MS, HTTP_STATUS, SSE_PEEK_BUFFER_LIMIT } from "../config/runtimeConfig.js";
import {
  QODER_CHAT_SIG_PATH,
  QODER_CONTEXT_TIER_ENV,
  getQoderStaticModelConfig,
  qoderInferenceBase,
} from "../shared/qoder/constants.js";
import { getQoderModelConfig, resolveQoderModels, isQoderPat, resolveQoderCredentials, QoderAuthError } from "../services/qoderModels.js";
import { refreshQoderDeviceToken } from "../shared/qoder/refresh.js";
import { OPENAI_BLOCK, CLAUDE_BLOCK } from "../translator/schema/blocks.js";
import { encodeDataUri } from "../translator/concerns/image.js";
import { buildCosyHeaders, deriveMachineId } from "../shared/qoder/cosy.js";
import {
  computeQoderQueueDelayMs,
  isQoderQueuedBody,
  parseQoderQueueInfo,
  parseQoderQueueStatus,
  qoderQueueMaxWaitMs,
  qoderQueueStatusUrl,
} from "../shared/qoder/queue.js";
import { createQoderSseCoalescer } from "../shared/qoder/sse.js";
import { rewriteQoderMessageAttachments } from "../shared/qoder/attachments.js";
import { resolveQoderContextTier, applyQoderContextTier } from "../shared/qoder/contextTier.js";

/**
 * Hoist role:"system" messages out of the messages array (Qoder rejects
 * system in messages) and flatten multipart content arrays — EXCEPT image
 * blocks, which are preserved (see normalizeContent).
 */
function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { messages: [], systemText: "" };
  }
  const systemParts = [];
  const out = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "system") {
      const text = extractText(msg.content);
      if (text) systemParts.push(text);
      continue;
    }
    const cloned = { ...msg };
    cloned.content = normalizeContent(msg.content);
    out.push(cloned);
  }
  return { messages: out, systemText: systemParts.join("\n\n") };
}

/**
 * Normalize one message's content for Qoder.
 *
 * Text-only content is flattened to a plain string (Qoder's historical
 * shape). When images are present the content stays an array and image
 * blocks are kept as OpenAI-style `image_url` parts. Native qodercli
 * uploads inlined bytes to `/api/v2/image/upload` first and then sends
 * the OSS URL — `buildQoderRequestBody` does that rewrite before this
 * runs. Tiny leftover data URIs are still accepted. The legacy
 * top-level `image_urls` / `chat_context.imageUrls` slots stay null —
 * qodercli leaves them null too.
 *
 * Claude-style `{type:"image", source:{...}}` blocks are converted to
 * `image_url`. File/document blocks that survived rewrite become short
 * stubs so 30MB PDFs never land in agent_chat_generation.
 */
function normalizeContent(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (!Array.isArray(content)) return String(content);

  const blocks = [];
  const textParts = [];
  let hasImage = false;

  const pushText = (text) => {
    if (!text) return;
    if (hasImage || blocks.length) blocks.push({ type: OPENAI_BLOCK.TEXT, text });
    else textParts.push(text);
  };

  const imageUrlOf = (item) => {
    if (typeof item.image_url === "string" && item.image_url) return item.image_url;
    if (typeof item.image_url?.url === "string" && item.image_url.url) return item.image_url.url;
    return null;
  };

  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const imageUrl = item.type === OPENAI_BLOCK.IMAGE_URL ? imageUrlOf(item) : null;
    if (imageUrl) {
      blocks.push({ type: OPENAI_BLOCK.IMAGE_URL, image_url: { url: imageUrl } });
      hasImage = true;
    } else if (item.type === CLAUDE_BLOCK.IMAGE && item.source) {
      // Claude base64/url image → OpenAI image_url equivalent.
      const src = item.source;
      const url = src.type === "base64" && src.data
        ? encodeDataUri(src.media_type || "image/png", src.data)
        : typeof src.url === "string" && src.url ? src.url : null;
      if (url) {
        blocks.push({ type: OPENAI_BLOCK.IMAGE_URL, image_url: { url } });
        hasImage = true;
      }
    } else if (item.type === OPENAI_BLOCK.FILE) {
      const name = item.file?.filename || item.file?.name || "file";
      pushText(`[file omitted: ${name} — Qoder reads documents via its file API, not inlined bytes]`);
    } else if (item.type === CLAUDE_BLOCK.DOCUMENT) {
      const name = item.title || "document";
      pushText(`[file omitted: ${name} — Qoder reads documents via its file API, not inlined bytes]`);
    } else if (typeof item.text === "string" && item.text) {
      pushText(item.text);
    }
  }

  if (!hasImage) return textParts.join("\n");
  // Prepend any text collected before the first image block.
  if (textParts.length) blocks.unshift({ type: OPENAI_BLOCK.TEXT, text: textParts.join("\n") });
  return blocks;
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (item && typeof item === "object") {
        if (item.type === "text" && typeof item.text === "string") {
          parts.push(item.text);
        } else if (typeof item.text === "string") {
          parts.push(item.text);
        }
      }
    }
    return parts.join("\n");
  }
  return String(content);
}

function lastUserText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return extractText(m.content);
  }
  return "";
}

function stableHash(prefix, ...parts) {
  const h = createHash("sha256");
  h.update(prefix);
  for (const p of parts) {
    h.update("\0");
    h.update(String(p ?? ""));
  }
  return h.digest("hex").slice(0, 16);
}

function stableChatRecordId(model, messages, tools, maxTokens) {
  const h = createHash("sha256");
  h.update("qoder-record\0");
  h.update(String(model));
  for (const m of messages) {
    if (!m || typeof m !== "object") continue;
    if (m.role) { h.update("\0"); h.update(m.role); }
    if (typeof m.content === "string" && m.content) {
      h.update("\0"); h.update(m.content);
    } else if (Array.isArray(m.content)) {
      // Include image refs so the same prompt with a different image gets
      // a distinct chat_record_id.
      h.update("\0");
      try { h.update(JSON.stringify(m.content)); } catch {}
    }
  }
  if (tools) {
    h.update("\0");
    try { h.update(JSON.stringify(tools)); } catch {}
  }
  h.update(`\0mt=${maxTokens}`);
  return h.digest("hex").slice(0, 16);
}

/**
 * Sleep that aborts with the caller's signal, so a client hanging up during a
 * long queue wait releases the request instead of holding it for the budget.
 */
function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

function truncate(s, n) {
  return s && s.length > n ? `${s.slice(0, n)}...` : s || "";
}

/**
 * Map the OpenAI-style request body into the exact shape Qoder expects.
 */
async function buildQoderRequestBody({ model, body, credentials, log, proxyOptions, signal, uploadFn = null, region = "intl" }) {
  const qoderKey = String(model || "").replace(/^qoder\//, "");

  // Fetch model config from dynamic API instead of relying on static QODER_MODEL_MAP.
  // This allows support for new Qoder models (e.g., qmodel_latest) without code changes.
  let modelConfig = await getQoderModelConfig(credentials, qoderKey, { log, proxyOptions, signal, region });
  if (!modelConfig) {
    // Try a forced refresh once before giving up — the cache may simply
    // not be populated yet on first ever call for this credential.
    const refreshed = await resolveQoderModels(credentials, { forceRefresh: true, log, proxyOptions, signal, region });
    const retried = refreshed?.rawConfigs.get(qoderKey);
    if (retried) {
      modelConfig = { ...retried, key: qoderKey };
    } else {
      // Last resort: a static block for models the per-account catalog omits.
      // Sonus (smodel) / Cantus (cmodel) are the known cases — the chat
      // endpoint accepts them even when /model/list never mentions them, so
      // refusing here would make an available model look broken.
      modelConfig = getQoderStaticModelConfig(qoderKey);
      if (!modelConfig) {
        // An expired stored token also lands here when the catalog fetch
        // failed silently (network down, cache cold). Report it as the auth
        // failure it is — a 400 would be treated as request-scoped and leave
        // the dead connection showing "active" with no refresh attempt.
        const expiresMs = credentials?.expiresAt ? Date.parse(credentials.expiresAt) : NaN;
        if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
          throw new QoderAuthError("qoder: access token expired; re-authorize the connection");
        }
        throw new Error(
          `qoder: model_config for "${qoderKey}" not yet known (run a model list fetch or check upstream connectivity)`,
        );
      }
      log?.info?.("QODER", `using static model_config for "${qoderKey}" (absent from the account catalog)`);
    }
  }

  const incoming = Array.isArray(body.messages)
    ? body.messages.map((m) => {
      if (!m || typeof m !== "object") return m;
      return {
        ...m,
        content: Array.isArray(m.content)
          ? m.content.map((b) => (b && typeof b === "object" ? { ...b } : b))
          : m.content,
      };
    })
    : [];
  try {
    await rewriteQoderMessageAttachments(incoming, {
      credentials,
      log,
      proxyOptions,
      signal,
      uploadFn,
    });
  } catch (err) {
    log?.warn?.("QODER", `attachment rewrite failed: ${err.message}`);
  }

  const { messages, systemText } = normalizeMessages(incoming);
  const tools = body.tools;
  const isReasoning = !!modelConfig.is_reasoning;
  const maxOutputTokens = Number(modelConfig.max_output_tokens) || 0;

  let maxTokens = 32_768;
  if (maxOutputTokens > 0) maxTokens = maxOutputTokens;
  if (typeof body.max_tokens === "number" && body.max_tokens > 0 && body.max_tokens < maxTokens) {
    maxTokens = body.max_tokens;
  }
  if (typeof body.max_completion_tokens === "number" && body.max_completion_tokens > 0 && body.max_completion_tokens < maxTokens) {
    maxTokens = body.max_completion_tokens;
  }

  const lastUser = lastUserText(messages);
  const psd = credentials.providerSpecificData || {};
  const sessionId = stableHash("qoder-session", psd.userId, qoderKey);
  const recordId = stableChatRecordId(qoderKey, messages, tools, maxTokens);

  // Context-window tier (200K/400K/1M): the IDE picks one from model_config.context_config;
  // qodercli-style requests default to the smallest. Escalate when the prompt no longer fits.
  const tierChoice = resolveQoderContextTier(
    modelConfig,
    { system: systemText, messages, tools },
    { preference: process.env[QODER_CONTEXT_TIER_ENV] },
  );
  if (tierChoice) {
    log?.info?.(
      "QODER",
      `context tier ${tierChoice.tier.name} (${tierChoice.tier.tokenCount} tokens, ${tierChoice.reason}) for ~${tierChoice.estimatedTokens} prompt tokens`,
    );
  }

  const built = {
    qoderKey,
    payload: {
      request_id: uuidv4(),
      request_set_id: recordId,
      chat_record_id: recordId,
      session_id: sessionId,
      stream: true,
      chat_task: "FREE_INPUT",
      is_reply: true,
      is_retry: false,
      source: 1,
      version: "3",
      session_type: "qodercli",
      agent_id: "agent_common",
      task_id: "common",
      code_language: "",
      chat_prompt: "",
      image_urls: null,
      aliyun_user_type: "",
      system: systemText,
      messages,
      tools: Array.isArray(tools) ? tools : [],
      parameters: { max_tokens: maxTokens },
      chat_context: {
        chatPrompt: "",
        imageUrls: null,
        extra: {
          context: [],
          modelConfig: { key: qoderKey, is_reasoning: isReasoning },
          originalContent: lastUser,
        },
        features: [],
        text: lastUser,
      },
      model_config: modelConfig,
      business: {
        product: "cli",
        version: "1.0.0",
        type: "agent",
        stage: "start",
        id: uuidv4(),
        name: truncate(lastUser, 30),
        begin_at: Date.now(),
      },
    },
    modelConfig,
  };
  if (tierChoice) applyQoderContextTier(built.payload, tierChoice.tier);
  return built;
}

/**
 * Qoder nests these payloads several levels deep and each level keeps its own
 * `\"` escapes, so match on a backslash-stripped copy — a raw `"code":"10605"`
 * search misses the `\"code\":\"10605\"` form that arrives inside the envelope.
 */
function flattenQoderPayload(text) {
  return typeof text === "string" ? text.replace(/\\/g, "") : "";
}

/** Code 10605 = model congestion (`queueCount` in the thousands), not a credential problem. */
const QUEUE_THROTTLE_CODE_RE = /"code"\s*:\s*"10605"/;

/**
 * Check if a qoder error message indicates a billing/quota block.
 *
 * Signatures: code 110 (billing daily count exceeded), code 112 (quota
 * exhausted), or a `pricingUrl` field.
 *
 * Code 10605 is deliberately NOT here. It is the model-queue throttle
 * (`isQueued` / `RESOURCE_LIMIT`), a transient capacity signal: the model is
 * briefly unavailable and the very same request succeeds once it drains. The
 * billing branch turns the frame into a 403, chatCore reads 403 as
 * insufficient_quota and locks the model for minutes, so a queued request used
 * to fail permanently instead of waiting ~30s. See shared/qoder/queue.js.
 */
function isBillingBlock(inner) {
  if (!inner || typeof inner !== "string") return false;
  const flat = flattenQoderPayload(inner).toLowerCase();
  if (flat.includes("pricingurl")) return true;
  // Parsed code preferred over regex: matches numeric or string "110"/"112".
  try {
    const parsed = JSON.parse(inner);
    const code = String(parsed?.code ?? "");
    if (code === "110" || code === "112") return true;
  } catch { /* not JSON — fall through to the flattened shape match */ }
  // Escaped/nested payloads keep a `\"` at every level; match the stripped
  // copy. 10605 is the model queue (shared/qoder/queue.js), not billing.
  return /"code"\s*:\s*"?(110|112)\b/.test(flat);
}

function isQueueThrottle(text) {
  return QUEUE_THROTTLE_CODE_RE.test(flattenQoderPayload(text));
}

function isExplicitQoderAuthFailure(inner) {
  const flat = flattenQoderPayload(inner).toLowerCase();
  const authNoun = /\b(?:unauthorized|unauthenticated|authentication|authorization|auth|credentials?|token|session|login)\b/;
  const authState = /\b(?:invalid|expired|revoked|missing|required|failed|unauthorized|unauthenticated)\b/;
  return (authNoun.test(flat) && authState.test(flat))
    || /\bnot authorized\b|\bplease (?:log|sign) in\b|\blogged out\b/.test(flat);
}

function shouldSkipAuthRefresh(status, inner) {
  // A 403 is not inherently an authentication failure (code 103 duplicate
  // requests, billing, model access, WAF rules). Only explicit auth/token
  // semantics may spend a rotating refresh token and replay the request.
  return status === HTTP_STATUS.FORBIDDEN && !isExplicitQoderAuthFailure(inner);
}

async function readForbiddenBodyForAuthClassification(response) {
  let clone;
  try {
    clone = response.clone();
  } catch {
    return "";
  }
  let timer;
  let timedOut = false;
  try {
    return await Promise.race([
      readResponseTextLimited(clone),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve("");
        }, 1000);
        timer.unref?.();
      }),
    ]);
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
    if (timedOut) clone.body?.cancel?.().catch(() => {});
  }
}

async function markNonAuthForbiddenResponse(response) {
  if (response?.status !== HTTP_STATUS.FORBIDDEN) return response;
  // Inspect a bounded clone so chatCore still receives the original error body.
  // If the body cannot be inspected, fail closed and do not rotate a possibly
  // healthy refresh token merely because the upstream chose status 403.
  const text = await readForbiddenBodyForAuthClassification(response);
  if (!shouldSkipAuthRefresh(response.status, text)) return response;
  const headers = new Headers(response.headers);
  headers.set("X-Auth-Refresh-Skip", "1");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Qoder's queue throttle (code 10605) carries an exact `retryAfterSeconds`.
 * Callers use it as the cooldown instead of the generic 403 rule.
 * Returns null when the payload has no usable hint.
 */
function parseQueueRetryAfterMs(text) {
  const flat = flattenQoderPayload(text);
  if (!QUEUE_THROTTLE_CODE_RE.test(flat)) return null;
  const sec = flat.match(/"retryAfterSeconds"\s*:\s*(\d+)/);
  const s = sec ? Number(sec[1]) : 0;
  return s > 0 ? s * 1000 : null; // no duration → let the status rules decide
}

const QODER_FIRST_FRAME_TIMEOUT_MS = 15_000;
const QODER_STALL_TIMEOUT_MS = 60_000;
const QODER_QUEUE_STATUS_TIMEOUT_MS = 10_000;

function timeoutError(message) {
  const error = new Error(message);
  error.name = "TimeoutError";
  return error;
}

function withDeadline(task, timeoutMs, message) {
  if (timeoutMs === Infinity) return Promise.resolve(task);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(timeoutError(message)), Math.max(0, timeoutMs));
    timer.unref?.();
    Promise.resolve(task).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

async function readStreamChunk(reader, { deadline = Infinity, signal } = {}) {
  if (signal?.aborted) throw signal.reason;
  const remaining = deadline === Infinity ? Infinity : deadline - Date.now();
  if (remaining <= 0) throw timeoutError("Qoder stream deadline exceeded");
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
  try {
    return await withDeadline(Promise.race([reader.read(), aborted]), remaining, "Qoder stream stalled");
  } finally {
    if (onAbort) signal?.removeEventListener?.("abort", onAbort);
  }
}

/**
 * Peek the first SSE data line to detect upstream errors before piping.
 * Returns { isError, isBilling, statusVal, message, consumed } — `consumed` is every
 * byte read so far (including the peeked line) so the caller can re-process
 * it and nothing is dropped from the stream.
 */
async function peekFirstQoderFrame(reader, decoder, { signal, timeoutMs = QODER_FIRST_FRAME_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  let consumed = "";
  let offset = 0;
  let upstreamDone = false;
  while (true) {
    let nl = consumed.indexOf("\n", offset);
    if (nl === -1 && !upstreamDone) {
      // Heartbeats only, and too many of them: give up on detection rather than
      // buffering forever. The caller replays `consumed`, so nothing is lost.
      if (consumed.length > SSE_PEEK_BUFFER_LIMIT) return { isError: false, isBilling: false, consumed };
      const { done, value } = await readStreamChunk(reader, { deadline, signal });
      upstreamDone = done;
      consumed += done ? decoder.decode() : decoder.decode(value, { stream: true });
      continue;
    }
    if (offset >= consumed.length) return { isError: false, consumed, upstreamDone };
    if (nl === -1) nl = consumed.length;

    const line = consumed.slice(offset, nl).replace(/\r$/, "").trim();
    offset = nl + 1;
    if (!line.startsWith("data:")) continue;

    const data = line.slice(5).trimStart();
    if (data === "[DONE]") return { isError: false, consumed, upstreamDone };

    let envelope;
    try { envelope = JSON.parse(data); } catch { return { isError: false, consumed, upstreamDone }; }

    // statusCodeValue is documented numeric, but accept numeric strings defensively.
    const raw = Number(envelope?.statusCodeValue);
    const statusVal = Number.isNaN(raw) ? 200 : raw;
    const inner = typeof envelope?.body === "string"
      ? envelope.body
      : envelope?.body != null ? JSON.stringify(envelope.body) : "";

    if (statusVal !== 200) {
      return { isError: true, isBilling: isBillingBlock(inner), statusVal, message: inner || `upstream status ${statusVal}` };
    }
    return { isError: false, consumed, upstreamDone };
  }
}

/**
 * Wrap the upstream's `{statusCodeValue, body}` SSE envelope into plain
 * OpenAI SSE chunks the rest of the chatCore pipeline understands.
 *
 * Each upstream line looks like:
 *   data: {"statusCodeValue":200,"body":"{\"choices\":[{\"delta\":{...}}]}"}
 * The inner body is an OpenAI streaming chunk (or "[DONE]"). We unwrap it
 * and re-emit as `data: <inner>\n\n`. First-frame errors become HTTP errors;
 * errors after streaming starts retain the synthetic chunk + [DONE] path.
 *
 * Critical: Qoder's SSE often keeps the socket open after the terminal
 * [DONE]/error frame (agent keepalive). Non-streaming clients drain via
 * response.text() which hangs until the socket closes — so on terminal
 * events we cancel the upstream reader and close our stream immediately.
 *
 * Usage: Qoder puts finish_reason on `delta` and sends token counts on a
 * later `choices: []` frame. Downstream OpenAI/Claude clients only read
 * usage from the finish chunk, so we coalesce those two frames (see
 * createQoderSseCoalescer) before forwarding.
 *
 * Peek the first frame for errors before committing to HTTP 200. Preserve
 * upstream error statuses so chatCore can handle failures instead of recording
 * error text as a successful completion. Billing blocks retain the existing
 * 403 mapping for quota/account fallback.
 */
async function wrapQoderSSE(response, model, log = null, { signal } = {}) {
  if (!response.ok || !response.body) return response;

  const decoder = new TextDecoder();
  const reader = response.body.getReader();

  // Detect errors before returning a successful streaming response.
  const peek = await peekFirstQoderFrame(reader, decoder, { signal });
  if (peek.isError) {
    await reader.cancel().catch(() => {});
    const status = peek.isBilling
      ? HTTP_STATUS.FORBIDDEN
      : Number.isInteger(peek.statusVal) && peek.statusVal >= HTTP_STATUS.BAD_REQUEST && peek.statusVal <= 599
        ? peek.statusVal : HTTP_STATUS.BAD_GATEWAY;
    return new Response(
      JSON.stringify({ error: { message: peek.message, code: peek.statusVal } }),
      {
        status,
        headers: {
          "Content-Type": "application/json",
          // Billing/duplicate/request-policy 403s ≠ auth failure.
          ...(shouldSkipAuthRefresh(status, peek.message) ? { "X-Auth-Refresh-Skip": "1" } : {}),
        },
      }
    );
  }

  // Normal flow: re-process every byte the peek consumed, then continue.
  let buffer = peek.consumed || "";
  let upstreamDrained = peek.upstreamDone === true;
  const encoder = new TextEncoder();
  let doneEmitted = false;
  let closed = false;
  const coalescer = createQoderSseCoalescer({ model, encoder, sseDone: SSE_DONE });

  const syncDone = () => {
    if (coalescer.doneEmitted) doneEmitted = true;
  };

  // Process one already-extracted SSE line (no trailing newline).
  const processLine = (line, controller) => {
    const trimmed = line.replace(/\r$/, "").trim();
    if (!trimmed) return;
    if (!trimmed.startsWith("data:")) return;
    if (doneEmitted) return;

    const data = trimmed.slice(5).trimStart();
    if (data === "[DONE]") {
      coalescer.flush(controller);
      syncDone();
      return;
    }

    let envelope;
    try { envelope = JSON.parse(data); } catch { return; }
    const statusVal = Number(envelope.statusCodeValue) || 200;
    const inner = typeof envelope.body === "string"
      ? envelope.body
      : envelope.body != null ? JSON.stringify(envelope.body) : "";
    if (statusVal !== 200) {
      // Always visible: error envelopes are rare and worth one stderr line at
        // any log level (response bodies carry no credentials).
      try {
        console.error(`[QODER] error envelope status=${statusVal} statusType=${typeof envelope.statusCodeValue} bodyType=${typeof envelope.body} body=${truncate(inner, 300)}`);
      } catch { /* logging must not break the stream */ }
      if (isBillingBlock(inner) && !isQueueThrottle(inner)) {
        // Billing/quota envelope at any stream position (peek only covers the
        // first frame): emit a structured error chunk, not fake assistant text.
        // parseSSEToOpenAIResponse understands chunk.error and turns it into a
        // non-200 result so chat.js locks the model and falls back. Streaming
        // clients receive a real SSE error instead of "[qoder error ...]" text.
        // Queue throttle (10605) is congestion with a retry hint, not exhausted
        // quota — it falls through to the 429 path below so clients back off
        // and retry instead of giving up on the key.
        const errObj = JSON.stringify({
          error: {
            message: inner || `qoder billing block (${statusVal})`,
            code: "qoder_billing_block",
            status: 403,
            type: "quota_error",
          },
        });
        controller.enqueue(encoder.encode(`data: ${errObj}\n\n`));
        controller.enqueue(encoder.encode(SSE_DONE));
        doneEmitted = true;
        return;
      }
      const msg = inner || `upstream status ${statusVal}`;
      // HTTP 200 is already committed by the time a mid-stream frame fails, so
      // the status code can no longer change. Emit an OpenAI error frame — that
      // is the in-band signal every client format understands (stream.js renders
      // `event: error` for Claude, `response.failed` for Responses, `{error}` +
      // [DONE] otherwise; the SSE→JSON paths turn it into an error result).
      // Putting the payload in delta.content with finish_reason:"stop" instead
      // wrote raw upstream JSON into the conversation and made the request look
      // successful. Only the peeked-first-frame path can still return a real
      // status, so only that one cools the account down.
      // A queue throttle is congestion with a retry hint, not exhausted quota:
      // report 429 so clients back off and retry instead of giving up on the key.
      const errStatus = isQueueThrottle(inner) ? HTTP_STATUS.RATE_LIMITED : statusVal;
      const errChunk = JSON.stringify({
        id: `qoder-error-${Date.now()}`,
        object: "chat.completion.chunk",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [],
        error: buildErrorBody(errStatus, `[qoder error ${statusVal}: ${truncate(msg, 200)}]`).error,
      });
      controller.enqueue(encoder.encode(`data: ${errChunk}\n\n`));
      controller.enqueue(encoder.encode(SSE_DONE));
      doneEmitted = true;
      return;
    }
    if (!inner) return;
    coalescer.handleInner(inner, controller);
    syncDone();
  };

  const stream = new ReadableStream({
    // Pull-driven: read only when the downstream consumer asks for more. A
    // start()-loop enqueues the whole generation regardless of client speed,
    // turning a slow HTTP reader into an unbounded in-memory response buffer.
    async pull(controller) {
      if (closed) return;
      try {
        while (!closed && !doneEmitted) {
          let nl;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl);
            buffer = buffer.slice(nl + 1);
            processLine(line, controller);
            if (doneEmitted) break;
            if (controller.desiredSize <= 0) return;
          }
          if (doneEmitted) break;

          if (upstreamDrained) {
            buffer += decoder.decode();
            if (buffer.length > 0) {
              processLine(buffer, controller);
              buffer = "";
            }
            break;
          }

          const { done, value } = await readStreamChunk(reader, {
            deadline: Date.now() + QODER_STALL_TIMEOUT_MS,
            signal,
          });
          if (done) {
            upstreamDrained = true;
            buffer += decoder.decode();
            continue;
          }
          buffer += decoder.decode(value, { stream: true });
        }
      } catch {
        // Preserve the existing fail-open stream termination: flush whatever
        // complete content was already decoded, then end the response.
      }

      if (!doneEmitted) {
        try {
          coalescer.flush(controller);
          doneEmitted = true;
        } catch { /* already closed */ }
      }
      if (doneEmitted && !closed) {
        closed = true;
        await reader.cancel().catch(() => {});
        try { controller.close(); } catch { /* already closed */ }
      }
    },
    cancel() {
      closed = true;
      return reader.cancel().catch(() => {});
    },
  });

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    },
  });
}

export class QoderExecutor extends BaseExecutor {
  constructor(provider = "qoder") {
    super(provider, PROVIDERS[provider]);
    this.region = provider === "qoder-cn" ? "cn" : "intl";
  }

  buildUrl(credentials) {
    return `${qoderInferenceBase(credentials, this.region)}/algo${QODER_CHAT_SIG_PATH}?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1`;
  }

  // Override execute entirely — Qoder needs:
  //   - body built from translated chat completion payload
  //   - body encoded with QoderEncodeBody before signing
  //   - COSY headers built from the *encoded* body bytes
  //   - response stream re-wrapped from {statusCodeValue, body} to OpenAI SSE
  async execute({ model, body, stream, credentials, signal, log, proxyOptions = null }) {
    // PAT (pt-...) → exchange for short-lived job token + resolve userId so
    // downstream COSY signing + catalog fetch work. Device tokens (dt-...) and
    // job tokens (jt-...) skip this and are used directly.
    const rawToken = credentials?.apiKey || credentials?.accessToken;
    if (isQoderPat(rawToken)) {
      try {
        credentials = await resolveQoderCredentials(credentials, proxyOptions, signal, this.region);
      } catch (err) {
        log?.error?.("QODER", `PAT exchange failed: ${err.message}`);
        const fakeResp = new Response(
          JSON.stringify({ error: { message: `qoder PAT exchange failed: ${err.message}` } }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
        return { response: fakeResp, url: this.buildUrl(credentials), headers: {}, transformedBody: body };
      }
    }

    const url = this.buildUrl(credentials);
    const psd = credentials?.providerSpecificData || {};
    if (!psd.userId) {
      // No user id → no way to sign. Surface a 401 so the dashboard nudges
      // the user back to OAuth.
      const fakeResp = new Response(
        JSON.stringify({ error: { message: "qoder credential is missing userId; reconnect the account" } }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
      return { response: fakeResp, url, headers: {}, transformedBody: body };
    }
    if (!credentials?.accessToken) {
      // Same shape as the userId guard — clean 401 so chatCore reports
      // "reconnect" rather than bubbling cosy.js's synchronous throw as 500.
      const fakeResp = new Response(
        JSON.stringify({ error: { message: "qoder credential is missing accessToken; reconnect the account" } }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
      return { response: fakeResp, url, headers: {}, transformedBody: body };
    }

    let qoderKey;
    let payload;
    try {
      ({ qoderKey, payload } = await buildQoderRequestBody({ model, body, credentials, log, proxyOptions, signal, region: this.region }));
    } catch (err) {
      // Auth failures must surface as 401 so chatCore tries a token refresh
      // and, failing that, locks the connection. A 400 here is request-scoped:
      // no refresh, no lock, and the dashboard keeps showing a dead token as
      // "active" behind a misleading "model_config not yet known" message.
      const status = err?.name === "QoderAuthError" ? HTTP_STATUS.UNAUTHORIZED : HTTP_STATUS.BAD_REQUEST;
      const fakeResp = new Response(
        JSON.stringify({ error: { message: err.message } }),
        { status, headers: { "Content-Type": "application/json" } },
      );
      return { response: fakeResp, url, headers: {}, transformedBody: body };
    }

    const label = `${this.provider}/${qoderKey}`;

    /**
     * One signed attempt. COSY signs the body, so every replay needs a fresh
     * signature — reusing one reuses its requestId and upstream answers
     * 403/code 103.
     */
    const sendOnce = async (attemptPayload) => {
      const attemptPlain = Buffer.from(JSON.stringify(attemptPayload), "utf8");
      const attemptEncoded = Buffer.from(qoderEncodeBody(attemptPlain), "latin1");

      let attemptHeaders;
      try {
        attemptHeaders = buildCosyHeaders(attemptEncoded, url, {
          userId: psd.userId,
          authToken: credentials.accessToken,
          name: credentials.displayName || "",
          email: credentials.email || "",
          machineId: psd.machineId || deriveMachineId(psd.userId),
        });
      } catch (err) {
        const fakeResp = new Response(
          JSON.stringify({ error: { message: `qoder cosy signing failed: ${err.message}` } }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
        return { error: fakeResp, url, headers: {}, transformedBody: body };
      }

      const attemptHeadersFull = {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Model-Key": qoderKey,
        "X-Model-Source": (attemptPayload.model_config && attemptPayload.model_config.source) || "system",
        // gzip triggers signature validation on Qoder's CDN; force identity.
        "Accept-Encoding": "identity",
        ...attemptHeaders,
      };

      // Abort if upstream doesn't return response headers within connect timeout.
      const timeoutMs = this.config?.timeoutMs || FETCH_CONNECT_TIMEOUT_MS;
      const guard = connectTimeoutGuard(signal, timeoutMs);

      let response;
      try {
        response = await proxyAwareFetch(
          url,
          { method: "POST", headers: attemptHeadersFull, body: attemptEncoded, signal: guard.signal },
          // A failed proxy request may already have reached Qoder. Replaying
          // the same COSY signature directly reuses its requestId and returns
          // 403/code 103. Let the caller retry through execute() with fresh signing.
          { ...proxyOptions, strictProxy: true },
        );
      } catch (err) {
        // strictProxy wraps transport errors; retain caller cancellation semantics
        // and report our own header deadline as a provider failure, not a 499.
        if (signal?.aborted) throw signal.reason ?? err;
        throw guard.settleError(err);
      } finally {
        guard.clear();
      }

      return { response, url, headers: attemptHeadersFull, transformedBody: attemptPayload };
    };

    /**
     * Poll the model-queue status endpoint qodercli uses. Returns
     * `{ endpointOk, info }`; endpointOk=false means "fall back to timed
     * replays" (endpoint missing, erroring, or answering an unknown shape).
     */
    const fetchQueueStatus = async (modelKey, queueType, requestSetId, requestId, sessionId) => {
      const statusUrl = qoderQueueStatusUrl(qoderInferenceBase(credentials, this.region), {
        requestSetId,
        modelKey,
        queueType,
      });
      const statusDeadline = Date.now() + Math.min(QODER_QUEUE_STATUS_TIMEOUT_MS, Math.max(0, queueDeadline - Date.now()));
      const statusSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, statusDeadline - Date.now()))].filter(Boolean));
      try {
        const statusResponse = await withDeadline(proxyAwareFetch(
          statusUrl,
          {
            method: "GET",
            headers: {
              Accept: "application/json",
              "Accept-Encoding": "identity",
              // qodercli correlates the poll with the original inference.
              "X-Request-ID": requestId,
              "X-Session-ID": sessionId || "",
              ...buildCosyHeaders(Buffer.alloc(0), statusUrl, {
                userId: psd.userId,
                authToken: credentials.accessToken,
                name: credentials.displayName || "",
                email: credentials.email || "",
                machineId: psd.machineId || deriveMachineId(psd.userId),
              }),
            },
            signal: statusSignal,
          },
          proxyOptions,
        ), Math.max(0, statusDeadline - Date.now()), "Qoder queue status timeout");
        if (!statusResponse.ok) return { endpointOk: false, info: null };
        const info = parseQoderQueueStatus(await withDeadline(
          statusResponse.text().catch(() => ""),
          Math.max(0, statusDeadline - Date.now()),
          "Qoder queue status timeout",
        ));
        return info ? { endpointOk: true, info } : { endpointOk: false, info: null };
      } catch (err) {
        if (signal?.aborted || Date.now() >= queueDeadline) throw err;
        return { endpointOk: false, info: null };
      }
    };

    // While a model is out of capacity the inference endpoint answers
    // 10605/isQueued instead of a completion. qodercli does not treat that as
    // fatal and does not replay blindly: it polls the queue-status endpoint
    // (keyed by the request set id) and replays only once that reports
    // isQueued:false, honouring the server's retryAfterSeconds. The poll is a
    // cheap GET that does not consume a queue slot.
    const maxQueueWaitMs = qoderQueueMaxWaitMs();
    const queueDeadline = Date.now() + maxQueueWaitMs;
    const waitStartedAt = Date.now();
    let lastQueueInfo = null;
    let statusPollsEnabled = true;
    // Guards the "status says ready" fast path: one free replay, then stop
    // believing an endpoint that has already been contradicted.
    let readyReplayUsed = false;
    // The queue is keyed by request_set_id, and qodercli keeps ONE request_id
    // for the whole recovery. A fresh id per replay makes the status poll look
    // at a queue entry nobody is waiting on, so it reports queued forever.
    let attemptPayload = payload;

    let activeReader = null;
    try {
      for (;;) {
        if (Date.now() >= queueDeadline) throw timeoutError("Qoder model queue total deadline exceeded");
        const sent = await sendOnce(attemptPayload);
      if (sent.error) return { response: sent.error, url: sent.url, headers: sent.headers, transformedBody: sent.transformedBody };
      if (!sent.response.ok) {
        // Pass error response through unchanged so chatCore can capture it,
        // except that a non-auth 403 must not spend a rotating refresh token.
        const response = await markNonAuthForbiddenResponse(sent.response);
        return { response, url: sent.url, headers: sent.headers, transformedBody: sent.transformedBody };
      }

      // Peek the first frame without consuming the stream: a queued model
      // announces itself there, and wrapQoderSSE would read the body to
      // completion — which loses the ability to hand the same response back
      // when it turns out to be a normal completion.
      const reader = sent.response.body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder();
      const peek = await peekFirstQoderFrame(reader, decoder, {
        signal,
        timeoutMs: Math.min(QODER_FIRST_FRAME_TIMEOUT_MS, Math.max(0, queueDeadline - Date.now())),
      });

      const queueInfo = peek.isError
        ? parseQoderQueueInfo(peek.message || "")
        : null;

      if (!queueInfo) {
        // Not a queue signal. A first-frame error is a genuine failure (billing
        // block, upstream error) — surface it so chatCore can fall back. A
        // successful peek means we consumed the head of a real completion, so
        // replay to get an intact stream.
        if (peek.isError) {
          const status = peek.isBilling ? HTTP_STATUS.FORBIDDEN
            : Number.isInteger(peek.statusVal) && peek.statusVal >= 400 && peek.statusVal <= 599
              ? peek.statusVal : HTTP_STATUS.BAD_GATEWAY;
          return {
            response: new Response(
              JSON.stringify({ error: { message: peek.message || "qoder upstream error", code: peek.statusVal } }),
              {
                status,
                headers: {
                  "Content-Type": "application/json",
                  // Only explicit auth/token failures may rotate credentials.
                  // Billing, duplicate-request and other 403s must not replay.
                  ...(shouldSkipAuthRefresh(status, peek.message) ? { "X-Auth-Refresh-Skip": "1" } : {}),
                },
              },
            ),
            url: sent.url,
            headers: sent.headers,
            transformedBody: sent.transformedBody,
          };
        }
        // Clean stream. The peek consumed the head, so hand the already-read
        // bytes back instead of re-sending — one upstream call per attempt.
        const reconstructed = new Response(
          new ReadableStream({
            start(controller) {
              let closed = false;
              const finish = () => {
                if (closed) return;
                closed = true;
                try { controller.close(); } catch { /* already closed */ }
              };
              const push = (chunk) => {
                if (closed) return false;
                try {
                  controller.enqueue(chunk);
                  return true;
                } catch {
                  closed = true;
                  return false;
                }
              };

              const enc = new TextEncoder();
              if (peek.consumed && !push(enc.encode(peek.consumed))) return;
              if (peek.upstreamDone) finish();
            },
            async pull(controller) {
              try {
                const { done, value } = await readStreamChunk(reader, {
                  deadline: Date.now() + QODER_STALL_TIMEOUT_MS,
                  signal,
                });
                if (done) {
                  try { controller.close(); } catch { /* already closed */ }
                  return;
                }
                controller.enqueue(value);
              } catch {
                await reader.cancel().catch(() => {});
                try { controller.close(); } catch { /* already closed */ }
              }
            },
            cancel() {
              return reader.cancel().catch(() => {});
            },
          }),
          { status: sent.response.status, statusText: sent.response.statusText, headers: sent.response.headers },
        );
        const wrapped = await wrapQoderSSE(reconstructed, label, log, { signal });
        return { response: wrapped, url: sent.url, headers: sent.headers, transformedBody: sent.transformedBody };
      }

      // The queued response will never be consumed. Release its socket before
      // polling/sleeping/replaying, otherwise every queue turn leaks one upstream
      // connection until GC and a long wait holds the pool's slots indefinitely.
      await reader.cancel().catch(() => {});
      lastQueueInfo = queueInfo;
      const waitedMs = Date.now() - waitStartedAt;
      if (waitedMs >= maxQueueWaitMs) {
        log?.warn?.(
          "QODER",
          `model queue wait timed out after ${Math.round(waitedMs / 1000)}s for ${label} ` +
            `(queueType=${lastQueueInfo.queueType || "?"}, waitTime=${lastQueueInfo.waitTime ?? "?"}s)`,
        );
        const budgetResp = new Response(
          JSON.stringify({
            error: {
              message: `qoder model "${qoderKey}" is still queued after ${Math.round(waitedMs / 1000)}s ` +
                `(queueType=${lastQueueInfo.queueType || "?"}); retry shortly`,
              code: "qoder_model_queued",
              type: "rate_limit_error",
            },
          }),
          { status: 503, headers: { "Content-Type": "application/json" } },
        );
        return { response: budgetResp, url: sent.url, headers: sent.headers, transformedBody: sent.transformedBody };
      }

      let delayMs = computeQoderQueueDelayMs(queueInfo);

      if (statusPollsEnabled) {
        const requestSetId = attemptPayload.request_set_id;
        const polled = await fetchQueueStatus(
          queueInfo.modelKey || qoderKey,
          queueInfo.queueType,
          requestSetId,
          attemptPayload.request_id,
          attemptPayload.session_id,
        );
        if (!polled.endpointOk) {
          // No usable status endpoint — keep the old timed-replay behaviour.
          statusPollsEnabled = false;
        } else if (polled.info.isQueued === false) {
          // The status endpoint says ready, but it has been observed saying that
          // while the inference call is still refused. Replay once, and if that
          // is refused too, stop trusting the endpoint and fall back to timed
          // replays — otherwise we spin on a hint that will never be true.
          if (readyReplayUsed) {
            statusPollsEnabled = false;
            log?.info?.(
              "QODER",
              `queue status claims ready but "${qoderKey}" is still refused; falling back to timed replays`,
            );
          } else {
            readyReplayUsed = true;
            log?.info?.(
              "QODER",
              `model "${qoderKey}" reported ready (queueType=${polled.info.queueType || "?"}); replaying`,
            );
            delayMs = 0;
          }
        } else {
          delayMs = computeQoderQueueDelayMs(polled.info, { fromStatus: true });
          log?.info?.(
            "QODER",
            `model "${qoderKey}" still queued (queueType=${polled.info.queueType || "?"}, ` +
              `queueCount=${polled.info.queueCount ?? "?"}); rechecking in ${Math.round(delayMs / 1000)}s`,
          );
        }
      }

      if (delayMs > 0) await sleep(Math.min(delayMs, Math.max(0, queueDeadline - Date.now())), signal);
      }
    } catch (error) {
      await activeReader?.cancel?.().catch(() => {});
      if (signal?.aborted) throw signal.reason ?? error;
      const timedOut = error?.name === "TimeoutError";
      log?.warn?.("QODER", `${timedOut ? "deadline exceeded" : "stream failed"}: ${error?.message || error}`);
      return {
        response: new Response(JSON.stringify({
          error: {
            message: `qoder ${timedOut ? "upstream deadline exceeded" : "stream failed"}: ${error?.message || error}`,
            code: timedOut ? "qoder_deadline_exceeded" : "qoder_stream_error",
            type: timedOut ? "timeout_error" : "server_error",
          },
        }), { status: timedOut ? 504 : 502, headers: { "Content-Type": "application/json" } }),
        url,
        headers: {},
        transformedBody: attemptPayload,
      };
    }
  }

  // Device tokens (dt-) renew through the openapi deviceToken/refresh endpoint
  // (plain JSON, rotates both tokens). PAT/job-token lanes have no stored
  // refresh material and return false.
  async refreshCredentials(credentials, log, proxyOptions = null) {
    return refreshQoderDeviceToken(credentials, { log, proxyOptions, region: this.region });
  }

  /**
   * Honor Qoder's own queue throttle duration. Without this the 403 lands on the
   * generic status rule and locks a healthy connection for 2 minutes while the
   * upstream only asked for a ~30s retry.
   */
  parseError(response, bodyText) {
    const base = super.parseError(response, bodyText);
    const retryAfterMs = parseQueueRetryAfterMs(bodyText);
    if (retryAfterMs) base.resetsAtMs = Date.now() + retryAfterMs;
    return base;
  }
}

export default QoderExecutor;

// Internals exposed for unit tests. Not part of the public API — callers
// should import QoderExecutor and use its public methods.
export const __test__ = {
  normalizeMessages,
  wrapQoderSSE,
  buildQoderRequestBody,
  isBillingBlock,
  parseQueueRetryAfterMs,
};
