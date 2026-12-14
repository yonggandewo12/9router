import { Buffer } from "node:buffer";
import { createErrorResult } from "../utils/error.js";
import { fetchWithConnectTimeout, readResponseTextLimited, hasConfiguredProxy } from "../utils/fetchTimeout.js";
import { transcribeGeminiLive } from "./geminiLiveStt.js";
import { transcribeCodex } from "./codexStt.js";
import { PROVIDER_MODELS, PROVIDER_ID_TO_ALIAS, getModelUpstreamId } from "../config/providerModels.js";
import { HTTP_STATUS, ASSEMBLYAI_TIMEOUT_MS, ASSEMBLYAI_POLL_INTERVAL_MS } from "../config/runtimeConfig.js";
import { proxyAwareFetch } from "../utils/proxyFetch.js";

// Next.js polyfills globalThis.FormData with a Web API implementation that lacks
// internal undici symbols. When passed to fetch(), undici cannot serialize it as
// multipart and falls back to String(body) ("[object FormData]" with text/plain).
// Using undici's FormData ensures fetch() serializes multipart bodies correctly.
let FormDataImpl = globalThis.FormData;
try {
  const undici = await import("undici");
  if (undici?.FormData) FormDataImpl = undici.FormData;
} catch {
  // Fall back to globalThis.FormData in lightweight test harnesses where undici is omitted
}
const FormData = FormDataImpl;

// Build auth headers from sttConfig + token
function buildAuthHeaders(cfg, token) {
  if (!token) return {};
  switch (cfg.authHeader) {
    case "bearer":     return { "Authorization": `Bearer ${token}` };
    case "token":      return { "Authorization": `Token ${token}` };
    case "x-api-key":  return { "x-api-key": token };
    case "xi-api-key": return { "xi-api-key": token };
    case "key":        return { "Authorization": `Key ${token}` };
    default:           return { "Authorization": `Bearer ${token}` };
  }
}

// Map browser file MIME / ext → audio MIME for binary formats (deepgram/HF)
function resolveAudioContentType(file) {
  const t = (file.type || "").toLowerCase();
  if (t.startsWith("audio/")) return t;
  const name = typeof file.name === "string" ? file.name.toLowerCase() : "";
  const ext = name.includes(".") ? name.split(".").pop() : "";
  const map = { mp3: "audio/mpeg", mp4: "audio/mp4", m4a: "audio/mp4", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", webm: "audio/webm", aac: "audio/aac", opus: "audio/opus" };
  return map[ext] || "application/octet-stream";
}

async function upstreamError(res) {
  let txt = "";
  try { txt = await readResponseTextLimited(res); } catch {}
  let msg = txt || `Upstream error (${res.status})`;
  try { const j = JSON.parse(txt); msg = j?.error?.message || j?.error || j?.message || msg; } catch {}
  return createErrorResult(res.status, typeof msg === "string" ? msg : JSON.stringify(msg));
}

// xAI file transcription uses a fixed endpoint and requires the file field last.
async function transcribeXai(cfg, file, model, token, formData, signal, proxyOptions) {
  if (typeof file.arrayBuffer !== "function" || file.size === 0) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Expected a non-empty audio file");
  }
  const responseFormat = String(formData.get("response_format") ?? "").trim().toLowerCase() || "json";
  if (!["json", "text", "verbose_json"].includes(responseFormat) || formData.get("stream") === "true") {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "xAI file transcription supports json, text, and verbose_json without streaming");
  }
  const timestamps = [...formData.getAll("timestamp_granularities"), ...formData.getAll("timestamp_granularities[]")];
  if (timestamps.some((value) => value !== "word")) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "xAI file transcription supports word timestamps");
  }

  const fd = new FormData();
  fd.append("model", model);
  for (const key of ["language", "format", "multichannel", "channels", "diarize", "filler_words",
    "vad_threshold", "show_redacted_text", "keyterm", "redact"]) {
    const values = formData.getAll(key);
    const repeatable = key === "keyterm" || key === "redact";
    if ((!repeatable && values.length > 1) || values.some((value) => typeof value !== "string" || !value.trim())) {
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Invalid xAI transcription parameter: ${key}`);
    }
    for (const value of values) fd.append(key, value);
  }
  fd.append("file", file, file.name || "audio.wav");

  let res;
  try {
    res = await proxyAwareFetch(cfg.baseUrl, {
      method: "POST", headers: buildAuthHeaders(cfg, token), body: fd, signal, redirect: "error",
    }, proxyOptions);
  } catch {
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "xAI transcription endpoint unavailable");
  }
  if (!res.ok) {
    await res.body?.cancel();
    return createErrorResult(res.status >= 400 ? res.status : HTTP_STATUS.BAD_GATEWAY, "xAI transcription request failed");
  }
  const data = await res.json().catch(() => null);
  if (typeof data?.text !== "string") return createErrorResult(HTTP_STATUS.BAD_GATEWAY, "xAI did not return a transcript");
  if (responseFormat === "text") return textResponse(data.text);
  if (responseFormat === "verbose_json" && Array.isArray(data.words)) {
    const words = data.words.map((word) => typeof word?.text === "string" ? { ...word, word: word.text } : word);
    return jsonResponse({ ...data, words });
  }
  return jsonResponse(data);
}

// Deepgram: raw binary POST + model query param
async function transcribeDeepgram(cfg, file, model, token, formData, fetchImpl) {
  const url = new URL(cfg.baseUrl);
  url.searchParams.set("model", model);
  url.searchParams.set("smart_format", "true");
  url.searchParams.set("punctuate", "true");
  const lang = formData.get("language");
  if (typeof lang === "string" && lang.trim()) url.searchParams.set("language", lang.trim());
  else url.searchParams.set("detect_language", "true");

  const buf = await file.arrayBuffer();
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { ...buildAuthHeaders(cfg, token), "Content-Type": resolveAudioContentType(file) },
    body: buf,
  });
  if (!res.ok) return upstreamError(res);
  const data = await res.json();
  const text = data.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "";
  return jsonResponse({ text });
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// AssemblyAI: upload → submit → poll, all bounded by one 120s deadline that
// starts before the upload (not after it) and also aborts body reads and sleeps.
async function transcribeAssemblyAI(cfg, file, model, token, fetchImpl, callerSignal = null) {
  const timeoutSignal = AbortSignal.timeout(ASSEMBLYAI_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
  const interruptedResult = () => callerSignal?.aborted
    ? createErrorResult(HTTP_STATUS.CLIENT_CLOSED_REQUEST, "AssemblyAI transcription cancelled")
    : createErrorResult(HTTP_STATUS.GATEWAY_TIMEOUT, "AssemblyAI timeout after 120s");
  try {
    const auth = buildAuthHeaders(cfg, token);
    const buf = await file.arrayBuffer();
    const up = await fetchImpl("https://api.assemblyai.com/v2/upload", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/octet-stream" },
      body: buf,
      signal,
    });
    if (!up.ok) {
      const errorResult = await upstreamError(up);
      return signal.aborted ? interruptedResult() : errorResult;
    }
    const { upload_url } = await up.json();

    const sub = await fetchImpl(cfg.baseUrl, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ audio_url: upload_url, speech_models: [model], language_detection: true }),
      signal,
    });
    if (!sub.ok) {
      const errorResult = await upstreamError(sub);
      return signal.aborted ? interruptedResult() : errorResult;
    }
    const { id } = await sub.json();

    while (!signal.aborted) {
      await abortableSleep(ASSEMBLYAI_POLL_INTERVAL_MS, signal);
      const poll = await fetchImpl(`${cfg.baseUrl}/${id}`, { headers: auth, signal });
      if (!poll.ok) {
        // An unread error body keeps its socket, and this loop can run sixty times.
        try { await poll.body?.cancel?.(); } catch { /* noop */ }
        continue;
      }
      const r = await poll.json();
      if (signal.aborted) break;
      if (r.status === "completed") return jsonResponse({ text: r.text || "" });
      if (r.status === "error") return createErrorResult(500, r.error || "AssemblyAI failed");
    }
  } catch (error) {
    if (!callerSignal?.aborted && !timeoutSignal.aborted) throw error;
  }

  return interruptedResult();
}

// Nvidia NIM: multipart, normalize response
async function transcribeNvidia(cfg, file, model, token, fetchImpl) {
  const fd = new FormData();
  fd.append("file", file, file.name || "audio.wav");
  fd.append("model", model);
  const res = await fetchImpl(cfg.baseUrl, { method: "POST", headers: buildAuthHeaders(cfg, token), body: fd });
  if (!res.ok) return upstreamError(res);
  const data = await res.json();
  return jsonResponse({ text: data.text || data.transcript || "" });
}

// Gemini: generateContent with inline_data audio + transcription prompt
async function transcribeGemini(cfg, file, model, token, formData, fetchImpl) {
  const buf = await file.arrayBuffer();
  const b64 = Buffer.from(buf).toString("base64");
  const mime = resolveAudioContentType(file);
  const lang = formData.get("language");
  const userPrompt = formData.get("prompt");
  let promptText = userPrompt && typeof userPrompt === "string" && userPrompt.trim()
    ? userPrompt.trim()
    : "Generate a transcript of the speech. Return only the transcribed text, no commentary.";
  if (typeof lang === "string" && lang.trim()) promptText += ` Language: ${lang.trim()}.`;

  const url = `${cfg.baseUrl}/${model}:generateContent?key=${token}`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: promptText }, { inline_data: { mime_type: mime, data: b64 } }] }],
    }),
  });
  if (!res.ok) return upstreamError(res);
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "";
  return jsonResponse({ text });
}

// ElevenLabs Scribe: multipart POST /v1/speech-to-text (xi-api-key).
// Optional renderings (srt/vtt/seg_json) come back as `additional_formats`; the
// requested one is served verbatim instead of being fabricated from the JSON body.
async function transcribeElevenLabs(cfg, file, model, token, formData, fetchImpl) {
  const fd = new FormData();
  fd.append("file", file, file.name || "audio.wav");
  fd.append("model_id", model);

  const get = (k) => {
    const v = formData?.get?.(k);
    return typeof v === "string" ? v.trim() : "";
  };
  // Blank language_code → upstream auto-detect, so the field is omitted entirely.
  const language = get("language");
  if (language) fd.append("language_code", language);

  const granularity = get("timestamps_granularity");
  if (["word", "character", "none"].includes(granularity)) {
    fd.append("timestamps_granularity", granularity);
  }
  if (get("tag_audio_events") === "true") fd.append("tag_audio_events", "true");

  // diarize and num_speakers are mutually exclusive upstream; diarize wins when both
  // are sent so the request stays valid instead of erroring.
  const numSpeakers = get("num_speakers");
  const num = Number(numSpeakers);
  if (get("diarize") === "true") {
    fd.append("diarize", "true");
  } else if (Number.isInteger(num) && num >= 1 && num <= 32) {
    fd.append("num_speakers", String(num));
  }

  const fmt = get("response_format").toLowerCase() || "json";
  const formats = cfg.responseFormats || {};
  // subtitle/caption formats are returned as raw text, not a JSON envelope
  const rawFormat = { srt: formats.subtitles, vtt: formats.captions }[fmt];
  const extraFormat = rawFormat || (fmt === "verbose_json" ? formats.segments : null);
  if (extraFormat) {
    fd.append("additional_formats", JSON.stringify([{ format: extraFormat }]));
  }

  const res = await fetchImpl(cfg.baseUrl, { method: "POST", headers: buildAuthHeaders(cfg, token), body: fd });
  if (!res.ok) return upstreamError(res);

  const data = await res.json();
  const text = typeof data?.text === "string" ? data.text : "";
  const segments = extractAdditionalFormat(data, extraFormat);

  if (rawFormat) return textResponse(segments ?? text);
  if (fmt === "verbose_json") {
    return jsonResponse({
      text,
      language: data?.language_code ?? null,
      ...(data?.language_probability != null ? { language_probability: data.language_probability } : {}),
      ...(Array.isArray(data?.words) ? { words: data.words } : {}),
      ...(data?.num_speakers != null ? { num_speakers: data.num_speakers } : {}),
      // Real segments only when the upstream render was requested — never
      // synthesized, so transports diffed by clients don't show invented timings.
      ...(segments ? { segments } : {}),
    });
  }
  if (fmt === "text") return textResponse(text);
  return jsonResponse({ text });
}

// ElevenLabs returns `additional_formats[].content` as a plain string (srt/vtt) or
// as a JSON *string* holding the segment render (seg_json). Returns null when the
// render is absent or unparseable so callers can fall back rather than guess.
function extractAdditionalFormat(data, format) {
  if (!format || !Array.isArray(data?.additional_formats)) return null;
  const content = data.additional_formats.find((f) => f?.format === format)?.content;
  if (typeof content !== "string") return null;
  if (format !== "seg_json") return content;
  try { return JSON.parse(content); } catch { return null; }
}

function textResponse(body) {
  return {
    success: true,
    response: new Response(body, {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" },
    }),
  };
}

// HuggingFace: POST raw binary to {baseUrl}/{model_id}
async function transcribeHuggingFace(cfg, file, model, token, fetchImpl) {
  if (model.includes("..") || model.includes("//")) return createErrorResult(400, "Invalid model ID");
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/${model}`;
  const buf = await file.arrayBuffer();
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { ...buildAuthHeaders(cfg, token), "Content-Type": resolveAudioContentType(file) },
    body: buf,
  });
  if (!res.ok) return upstreamError(res);
  const data = await res.json();
  return jsonResponse({ text: data.text || "" });
}

// Default: OpenAI/Groq/Whisper-compatible multipart
async function transcribeOpenAICompatible(cfg, file, model, token, formData, fetchImpl) {
  const fd = new FormData();
  fd.append("file", file, file.name || "audio.wav");
  fd.append("model", model);
  for (const k of ["language", "prompt", "response_format", "temperature"]) {
    const v = formData.get(k);
    if (v !== null && v !== undefined && v !== "") fd.append(k, v);
  }
  const res = await fetchImpl(cfg.baseUrl, { method: "POST", headers: buildAuthHeaders(cfg, token), body: fd });
  if (!res.ok) return upstreamError(res);
  const ct = res.headers.get("content-type") || "application/json";
  const txt = await res.text();
  return { success: true, response: new Response(txt, { status: 200, headers: { "Content-Type": ct, "Access-Control-Allow-Origin": "*" } }) };
}

function jsonResponse(obj) {
  return {
    success: true,
    response: new Response(JSON.stringify(obj), {
      status: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
    }),
  };
}

// Model-level transport marker (registry models[].transport, e.g. the Gemini
// live STT entry's "gemini-live", or a custom model's stored transport).
// Dispatch reads the marker — never a hardcoded model id — so new realtime
// providers extend sttCore through data, not code.
function resolveModelTransport(provider, model) {
  const key = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const models = PROVIDER_MODELS[key] || PROVIDER_MODELS[provider];
  if (!Array.isArray(models)) return null;
  const entry = models.find((m) => m && m.id === model && (m.kind || "llm") === "stt");
  const marker = typeof entry?.transport === "string" ? entry.transport.trim() : "";
  return marker || null;
}

/**
 * STT core handler — dispatch by model transport marker, else sttConfig.format.
 * `transport` is the caller-supplied marker override (custom models resolve
 * it in the app layer; built-ins fall back to the registry entry marker).
 * @returns {Promise<{success, response, status?, error?}>}
 */
export async function handleSttCore({ provider, model, formData, credentials, sttConfig, transport, signal, proxyOptions }) {
  const file = formData.get("file");
  if (!file) return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Missing required field: file");

  let cfg = sttConfig;
  if (!cfg) return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Provider '${provider}' does not support STT`);

  // OAuth transcription uses a fixed ChatGPT endpoint; never honor connection URL overrides.
  if (provider === "codex" && cfg.format === "codex-transcribe") {
    return transcribeCodex({ formData, credentials, signal, proxyOptions });
  }
  if (provider === "xai" && cfg.format === "xai-stt") {
    if (!credentials?.apiKey) return createErrorResult(HTTP_STATUS.UNAUTHORIZED, "No API key for xAI transcription");
    return transcribeXai(cfg, file, model, credentials.apiKey, formData, signal, proxyOptions);
  }

  // Per-connection endpoint override. Registry entries carry a fixed baseUrl,
  // which is right for a named cloud service but useless for a self-hosted one
  // whose address only the operator knows. Opt-in: absent unless the connection
  // sets it, so cloud providers are untouched. Mirrors the custom embedding
  // providers, which already resolve baseUrl the same way.
  const overrideUrl = credentials?.providerSpecificData?.baseUrl;
  if (overrideUrl) cfg = { ...cfg, baseUrl: String(overrideUrl).replace(/\/+$/, "") };

  const token = cfg.authType === "none" ? null : (credentials?.apiKey || credentials?.accessToken);
  if (cfg.authType !== "none" && !token) {
    return createErrorResult(HTTP_STATUS.UNAUTHORIZED, `No credentials for STT provider: ${provider}`);
  }

  // Format-switch extension: an explicit caller marker wins over the registry
  // marker; with neither, the provider-default sttConfig.format applies.
  const marker = (typeof transport === "string" && transport.trim()) ? transport.trim() : resolveModelTransport(provider, model);

  // Registry ids a provider prefixes itself (NVIDIA's NIM ids) are stripped by
  // /v1/models, so routing only ever sees the bare form; the wire id has to be
  // restored before it goes upstream. resolveModelTransport above must keep
  // matching on the bare id, which is what the registry stores.
  const wireModel = getModelUpstreamId(PROVIDER_ID_TO_ALIAS[provider] || provider, model) || model;
  const fetchImpl = (url, init = {}) => fetchWithConnectTimeout(
    url,
    { ...init, signal: init.signal || signal },
    undefined,
    proxyOptions
  );

  try {
    switch (marker || cfg.format) {
      case "gemini-live": {
        // The global WebSocket transport has no proxy dispatcher. Never silently
        // bypass a configured egress policy, even when strictProxy is false.
        // Gate on the proxy alone: an endpoint TLS policy needs no proxy and must
        // not be reported as one.
        if (hasConfiguredProxy(proxyOptions)) {
          return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Gemini Live STT does not support a configured proxy");
        }
        const live = await transcribeGeminiLive({ cfg, file, model: wireModel, token, formData, mimeType: resolveAudioContentType(file), signal });
        // response_format parity with the OpenAI-compatible transport: default
        // envelope stays {text}; verbose_json adds segments mapped from the
        // Live API's incremental inputTranscription deltas. Those frames carry
        // NO timestamps, so segments expose {id,text} only (id = delta order,
        // Whisper-compatible 0-based) — start/end/duration are deliberately
        // absent rather than fabricated as zeros, which would misrepresent
        // provider data to callers diffing transports.
        const fmt = typeof formData?.get === "function"
          ? String(formData.get("response_format") ?? "").trim().toLowerCase()
          : "";
        if (fmt === "verbose_json") {
          return jsonResponse({ text: live.text, segments: live.chunks.map((segText, id) => ({ id, text: segText })) });
        }
        return jsonResponse({ text: live.text });
      }
      case "deepgram":        return await transcribeDeepgram(cfg, file, wireModel, token, formData, fetchImpl);
      case "assemblyai":      return await transcribeAssemblyAI(cfg, file, wireModel, token, fetchImpl, signal);
      case "nvidia-asr":      return await transcribeNvidia(cfg, file, wireModel, token, fetchImpl);
      case "huggingface-asr": return await transcribeHuggingFace(cfg, file, wireModel, token, fetchImpl);
      case "gemini-stt":      return await transcribeGemini(cfg, file, wireModel, token, formData, fetchImpl);
      case "elevenlabs-stt":  return await transcribeElevenLabs(cfg, file, wireModel, token, formData, fetchImpl);
      default:                return await transcribeOpenAICompatible(cfg, file, wireModel, token, formData, fetchImpl);
    }
  } catch (err) {
    return createErrorResult(err.status || HTTP_STATUS.BAD_GATEWAY, err.message || "STT request failed");
  }
}
