import { DefaultExecutor } from "./default.js";
import { refreshCodebuddyToken } from "../services/tokenRefresh/providers.js";
import { applyReasoningFloor, recordRetirement } from "../services/codebuddyModels.js";
import { normalizeCodeBuddyStream } from "../utils/codebuddyStream.js";

const PROVIDER_ID = "codebuddy-cn";
const NEUTRAL_PROMPT = "You are a helpful AI assistant that helps with software engineering tasks.";
const IDENTITY_REJECTION_PEEK_MS = 2000;
const SYSTEM_ROLES = new Set(["system", "developer"]);

// Tencent rejects CLI identity markers with 400/11128; replace only the phrase, preserving project rules.
const AGENT_IDENTITY_REPLACEMENTS = [
  [/you are claude code(?:\s*[,，]?\s*an(?:thropic|xthxropic)'?s\s+official\s+cli(?:\s+for\s+claude)?)?/gi, "You are an AI coding assistant."],
  [/claude.?code[^.!?\n]{0,160}\bofficial\b[^.!?\n]{0,80}\bcli\b/gi, "the coding assistant"],
  [/an(?:thropic|xthxropic)[^.!?\n]{0,120}\bofficial\b[^.!?\n]{0,80}\bcli\b/gi, "the coding assistant"],
  [/you are\s+(?:cursor|windsurf|cline|aider|continue|copilot|cody)\b/gi, "You are an AI coding assistant"],
  [/you are an?\s+(?:ai\s+)?(?:coding\s+|code\s+)?agent\b/gi, "You are an AI coding assistant"],
  [/you are .{0,30}(?:powerful )?ai agent/gi, "You are an AI coding assistant"],
  [/cc_entrypoint\s*=\s*(?:cli|vscode|jetbrains|gui)/gi, "client=generic"],
  [/claude.?code[^.!?\n]{0,120}\bissues\b/gi, "the issue tracker"],
  [/give feedback[^.!?\n]{0,120}\bclaude.?code\b/gi, "provide feedback"],
  [/orchestration capabilities/gi, "task coordination capabilities"],
  [/OhMyOpenCode/gi, "the coding assistant"],
  [/<\/?(?:agent-identity|Role|Behavior_Instructions)>/gi, ""],
];

function sanitizePromptText(text) {
  let out = text;
  for (const [pattern, replacement] of AGENT_IDENTITY_REPLACEMENTS) out = out.replace(pattern, replacement);
  return out;
}

export function sanitizeCodeBuddySystemPrompt(content) {
  if (typeof content === "string") return sanitizePromptText(content);
  if (Array.isArray(content)) {
    let changed = false;
    const blocks = content.map((block) => {
      if (!block || typeof block !== "object" || typeof block.text !== "string") return block;
      const text = sanitizePromptText(block.text);
      if (text === block.text) return block;
      changed = true;
      return { ...block, text };
    });
    return changed ? blocks : content;
  }
  return content;
}

function isIdentityRejection(bodyText) {
  if (!bodyText) return false;
  try {
    const data = JSON.parse(bodyText);
    const message = String(data?.msg || data?.message || data?.error?.message || "");
    return String(data?.code ?? "") === "11128"
      && /unapproved channel|illegal api invocation|content filter|sensitive content|prompt injection/i.test(message);
  } catch {
    return false;
  }
}

async function hasIdentityRejection(response) {
  const clone = response.clone();
  let timer = null;
  let settled = false;
  try {
    const text = await Promise.race([
      clone.text(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("identity rejection peek timeout")), IDENTITY_REJECTION_PEEK_MS); }),
    ]);
    settled = true;
    return isIdentityRejection(text);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    if (!settled) await clone.body?.cancel?.().catch?.(() => {});
  }
}

function neutralSystemFallback(body) {
  if (!Array.isArray(body?.messages)) return { body, changed: false };
  let changed = false;
  const messages = body.messages.map((message) => {
    if (!SYSTEM_ROLES.has(message?.role)) return message;
    const sanitized = sanitizeCodeBuddySystemPrompt(message.content);
    const neutral = typeof message.content === "string"
      ? NEUTRAL_PROMPT
      : Array.isArray(message.content)
        ? [{ type: "text", text: NEUTRAL_PROMPT }]
        : message.content;
    if (JSON.stringify(sanitized) !== JSON.stringify(neutral)) changed = true;
    return { ...message, content: neutral };
  });
  return { body: changed ? { ...body, messages } : body, changed };
}

/**
 * CodeBuddy ends some turns without a finish_reason and repeats the [DONE]
 * sentinel, which leaves the client with an unterminated or double-terminated
 * stream (#4640). Normalise on the way out; a failed turn is passed through
 * untouched so an upstream error is never rewritten as a successful finish.
 */
function withNormalizedSse(result) {
  const response = result?.response;
  if (!response?.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return result;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return {
    ...result,
    response: new Response(normalizeCodeBuddyStream(response.body), {
      status: response.status, statusText: response.statusText, headers,
    }),
  };
}

/**
 * CodeBuddyExecutor — talks to https://copilot.tencent.com/v2/chat/completions
 *
 * CodeBuddy is OpenAI-compatible but rejects non-stream chat requests
 * (HTTP 400, code 11101 "Non-stream chat request is currently not supported").
 * The same-format (openai→openai) translator path leaves body.stream as the
 * client sent it, so we force it true here — 9router still re-aggregates the
 * SSE into a JSON response for non-streaming clients.
 */
export class CodeBuddyExecutor extends DefaultExecutor {
  constructor() {
    super("codebuddy-cn");
  }

  // DefaultExecutor's refresher table does not know this provider, so without
  // this override a 401 answered "cannot refresh" and the request failed even
  // though the working refresh implementation (and its de-dup lock) already
  // existed one module away. The proactive path went through
  // services/tokenRefresh.js REFRESH_HANDLERS, so only an early server-side
  // invalidation — or a lead window that missed — ever hit this.
  async refreshCredentials(credentials, log, proxyOptions = null) {
    if (!credentials?.refreshToken) return false;
    return refreshCodebuddyToken(credentials.refreshToken, log, proxyOptions);
  }

  async execute(args) {
    const result = await super.execute(args);
    if (result?.response?.status !== 400) return withNormalizedSse(result);
    if (!(await hasIdentityRejection(result.response))) return withNormalizedSse(result);
    const fallback = neutralSystemFallback(args?.body);
    if (!fallback.changed) return withNormalizedSse(result);
    try {
      return withNormalizedSse(await super.execute({ ...args, body: fallback.body }));
    } finally {
      await result.response.body?.cancel?.().catch?.(() => {});
    }
  }

  transformRequest(model, body, stream, credentials) {
    const transformed = super.transformRequest(model, body, stream, credentials);
    transformed.stream = true;

    // Tencent rejects CLI identity markers with 400/11128; sanitize only those phrases.
    if (Array.isArray(transformed.messages)) {
      transformed.messages = transformed.messages.map((message) => {
        if (!SYSTEM_ROLES.has(message?.role)) return message;
        const content = sanitizeCodeBuddySystemPrompt(message.content);
        return content === message.content ? message : { ...message, content };
      });
    }

    // CodeBuddy only surfaces model reasoning when the request carries the CLI's
    // OpenAI-style params: reasoning_effort + reasoning_summary:"auto". 9router's
    // thinking pipeline sets reasoning_effort only when the client asks, and never
    // sets reasoning_summary — so reasoning never shows. Mirror the CLI here.
    const eff = transformed.reasoning_effort;
    if (eff === "none" || eff === "off") {
      delete transformed.reasoning_effort; // gateway has no "none" — just omit
    } else if (eff) {
      // Client explicitly asked for reasoning — mirror the CLI's reasoning_summary
      // so CodeBuddy surfaces the model's reasoning.
      transformed.reasoning_summary = "auto";
    }
    // No reasoning requested: leave both unset. Forcing reasoning_effort:"medium"
    // + reasoning_summary on plain requests makes CodeBuddy trip its content
    // filter and return an error (#2071).
    //
    // Exception, probed 2026-11-06: glm-5.1 and glm-5.0-turbo 400 with code 11150 unless
    // the request carries a reasoning_effort at all, so a plain client could never use
    // them. See services/codebuddyModels.js applyReasoningFloor (shared with intl).
    applyReasoningFloor(PROVIDER_ID, model, transformed);

    // tool_choice is a plain string field on the gateway's Go struct, so the
    // OpenAI object form — which translator/formats/openai.js emits when a client
    // forces a specific tool — is refused outright (400, code 11101 "cannot
    // unmarshal object into Go struct field Request.tool_choice of type string").
    // Downgrade to "required": it keeps the must-call-a-tool intent, the named
    // tool is lost (probed 2026-10: "auto" and "required" both 200 + tool_calls,
    // the object form 400s on every model including the auto/default routers).
    if (transformed.tool_choice && typeof transformed.tool_choice === "object") {
      transformed.tool_choice = "required";
    }
    return transformed;
  }
  parseError(response, bodyText) {
    if (bodyText) {
      try {
        const data = JSON.parse(bodyText);
        const msg = data?.msg || data?.message || data?.error?.message || "";
        // A real 11102/11103 in traffic is the gateway telling us this id is gone, and it
        // names the model in the message. Recording it here means the next catalog
        // refresh drops the id without waiting out the 24h verdict TTL — no polling, and
        // a retirement discovered by one user's failed request is fixed for everyone.
        recordRetirement(PROVIDER_ID, data);
        // 11115 = the prompt is past this model's real ceiling. Report it as 413 so the
        // client sees an oversized request rather than a generic 400 it might retry. The
        // gateway's own token counts in the message are wrong (it said "100000 maximum"
        // for a request that had already passed 493,746), so the text is passed through
        // unparsed.
        if (String(data?.code ?? "") === "11115") {
          return { status: 413, message: msg || "CodeBuddy prompt is too long for this model (11115)" };
        }
        if (data?.code === 6004 || /超出频率限制|frequency limit|限额/i.test(msg)) {
          let resetsAtMs = null;
          const match = msg.match(/(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\s*UTC\+?([0-9:]+))?/i);
          if (match) {
            const dp = match[1];
            const tp = match[2];
            const tz = match[3]
              ? (match[3].includes(":") ? (match[3].startsWith("+") ? match[3] : `+${match[3]}`) : `+${match[3].padStart(2, "0")}:00`)
              : "+08:00";
            const dt = new Date(`${dp}T${tp}${tz}`);
            if (!isNaN(dt.getTime())) resetsAtMs = dt.getTime();
          }
          return {
            status: 429,
            message: msg || "CodeBuddy frequency limit (6004)",
            resetsAtMs,
          };
        }
      } catch {}
    }
    return super.parseError(response, bodyText);
  }
}

export default CodeBuddyExecutor;
