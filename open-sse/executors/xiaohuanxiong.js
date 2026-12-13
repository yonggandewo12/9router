import { createHash, randomUUID } from "node:crypto";
import { DefaultExecutor } from "./default.js";
import { refreshXiaohuanxiongToken } from "../services/tokenRefresh/providers.js";

// The desktop agent always sends a thinking level on chat calls; level_1 is the
// app profile's default and can be overridden by clients that pass the same field.
const DEFAULT_THINKING_LEVEL = "level_1";

function firstUserText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const message = messages.find((m) => m?.role === "user");
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join(" ");
  }
  return "";
}

// Header values travel as ByteStrings. The app sends the conversation title
// (Chinese included) as raw UTF-8 bytes in a latin1 header string; mapping each
// UTF-8 byte to one code point reproduces those exact bytes on the wire.
function byteString(value) {
  let out = "";
  for (const byte of new TextEncoder().encode(value)) out += String.fromCharCode(byte);
  return out;
}

function headerTitle(body) {
  const text = firstUserText(body).replace(/\s+/g, " ").trim();
  return byteString([...text].slice(0, 64).join("") || "chat");
}

// The app keeps one X-RACCOON-Session-ID per conversation and a fresh turn id per
// request. Relayed requests arrive stateless, so derive a stable session id from
// the first user message (or an explicit `user`) and mint a turn id per call.
function sessionId(body, model) {
  const explicit = typeof body?.user === "string" && body.user.trim() ? body.user.trim() : "";
  const seed = explicit || `${model}\n${firstUserText(body)}`;
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * 商汤小浣熊 — OpenAI-compatible bearer lane.
 *
 * DefaultExecutor's refresher table does not know this provider, so a 401 would
 * answer "cannot refresh" even though the browser login stored a refresh token.
 * Route it through the same handler REFRESH_HANDLERS uses.
 */
export class XiaohuanxiongExecutor extends DefaultExecutor {
  constructor() {
    super("xiaohuanxiong");
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials?.refreshToken) return false;
    return refreshXiaohuanxiongToken(credentials.refreshToken, log, proxyOptions);
  }

  transformRequest(model, body, stream, credentials, ctx) {
    const transformed = super.transformRequest(model, body, stream, credentials, ctx);
    if (!transformed || typeof transformed !== "object") return transformed;
    const next = { ...transformed };
    if (next.raccoon_thinking_level === undefined) next.raccoon_thinking_level = DEFAULT_THINKING_LEVEL;
    // The desktop agent asks for usage on every streaming call.
    if (stream === true && next.stream_options === undefined) next.stream_options = { include_usage: true };
    return next;
  }

  buildHeaders(credentials, stream = true, url, model, body = null, ctx = null) {
    const headers = super.buildHeaders(credentials, stream, url, model, body);
    // One turn id per execute() call: retries and URL fallbacks must resend the
    // same turn, matching the SDK's own retry behaviour.
    const turnId = ctx ? (ctx.xiaohuanxiongTurnId ??= randomUUID()) : randomUUID();
    headers["X-RACCOON-Session-ID"] = sessionId(body, model);
    headers["X-RACCOON-Turn-ID"] = turnId;
    headers["X-RACCOON-Title"] = headerTitle(body);
    return headers;
  }
}

export default XiaohuanxiongExecutor;
