import { BaseExecutor } from "./base.js";
import { PROVIDERS } from "../config/providers.js";
import { hasChatGptPlanScope } from "../config/chatgpt.js";
import { refreshProviderCredentials } from "../services/oauthCredentialManager.js";
import { errorResponse } from "../utils/error.js";

// Params the ChatGPT plan endpoint rejects. Everything else passes through.
const OMIT_FIELDS = [
  "background", "max_output_tokens", "max_tokens", "max_completion_tokens",
  "max_tool_calls", "metadata", "moderation", "multi_agent", "prompt",
  "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs",
  "top_p", "truncation", "user",
];
// Server-side conversation state the plan endpoint (store:false) cannot honor.
// Dropping these silently loses context, so the request is rejected instead.
const STATEFUL_FIELDS = ["previous_response_id", "conversation"];
// Tools executed server-side by ChatGPT; client tools move into additional_tools.
const HOSTED_TOOL_TYPES = new Set(["web_search", "web_search_preview"]);
const CLIENT_TOOL_TYPES = new Set(["function", "custom"]);

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Keep only tool types the ChatGPT plan endpoint accepts. Unsupported types
// (tool_search, image_generation, code_interpreter, ...) are dropped instead of
// failing the whole request; namespace wrappers are flattened so their client
// tools can be moved into additional_tools consistently.
function sanitizeTools(tools, depth = 0) {
  if (!Array.isArray(tools) || depth > 5) throw new Error("Invalid ChatGPT tools.");
  const result = [];
  for (const item of tools) {
    if (!isRecord(item)) throw new Error("Invalid ChatGPT tools.");
    const type = String(item.type || "");
    if (type === "namespace") {
      result.push(...sanitizeTools(item.tools, depth + 1));
      continue;
    }
    if (HOSTED_TOOL_TYPES.has(type) || CLIENT_TOOL_TYPES.has(type)) result.push(item);
  }
  return result;
}

export function prepareChatGptRequest(model, source) {
  const src = source || {};
  // The plan endpoint runs store:false and cannot resume a stored response or
  // conversation. Reject rather than silently drop the continuation reference.
  // A null/empty value means "no continuation" and is harmless.
  for (const key of STATEFUL_FIELDS) {
    const v = src[key];
    if (typeof v === "string" ? v.trim() !== "" : v != null) {
      throw new Error(`ChatGPT plan does not support ${key}; send the full conversation as input.`);
    }
  }

  const body = { ...src, model, store: false, stream: true };
  for (const key of STATEFUL_FIELDS) delete body[key];
  for (const key of Object.keys(body)) if (key.startsWith("_")) delete body[key];
  for (const key of OMIT_FIELDS) delete body[key];

  const input = typeof body.input === "string"
    ? [{ role: "user", content: body.input }]
    : Array.isArray(body.input) ? body.input : [];
  body.input = input.map((value) => {
    if (!isRecord(value)) return value;
    const item = { ...value };
    if (item.type === "additional_tools") item.tools = sanitizeTools(item.tools);
    return item.role === "system" ? { ...item, role: "developer" } : item;
  });

  if (body.tools !== undefined) {
    const supportedTools = sanitizeTools(body.tools);
    const clientTools = supportedTools.filter((tool) => CLIENT_TOOL_TYPES.has(tool.type));
    body.tools = supportedTools.filter((tool) => !CLIENT_TOOL_TYPES.has(tool.type));
    if (clientTools.length) {
      body.input.unshift({ type: "additional_tools", role: "developer", tools: clientTools });
    }
  }
  return body;
}

export class ChatGptExecutor extends BaseExecutor {
  constructor() {
    super("chatgpt", PROVIDERS.chatgpt);
  }

  buildUrl() {
    return `${PROVIDERS.chatgpt.baseUrl}`;
  }

  buildHeaders(credentials, stream = true) {
    return {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${credentials.accessToken || credentials.apiKey || ""}`,
      "User-Agent": "9Router",
    };
  }

  transformRequest(model, body, stream, credentials, hookCtx = {}) {
    // Prepare once per execute() and reuse on retry. Executors are process-wide
    // singletons, so the prepared body lives in the per-call hookCtx, not `this`.
    if (hookCtx && hookCtx.__chatgptPrepared) return hookCtx.__chatgptPrepared;
    const prepared = prepareChatGptRequest(model, body);
    if (hookCtx) hookCtx.__chatgptPrepared = prepared;
    return prepared;
  }

  async refreshCredentials(credentials, log, proxyOptions = null) {
    // No refresh material (e.g. a pasted access token): answer `false` so the
    // retry loop stops immediately instead of sleeping 1s+2s on a dead token.
    if (!credentials?.refreshToken) return false;
    return refreshProviderCredentials("chatgpt", credentials, log, proxyOptions);
  }

  async execute(input) {
    const scopeOk = hasChatGptPlanScope(input.credentials?.providerSpecificData?.scopes);
    if (!scopeOk) {
      // Local authorization failure, not an upstream auth failure: skip the
      // refresh-and-retry path (it would burn a rotation + 3s and cool the account).
      return {
        response: errorResponse(
          403,
          "ChatGPT plan usage has not been authorized. Sign in again and allow plan usage.",
          { "x-auth-refresh-skip": "1" }
        ),
      };
    }
    // Validate + prepare once; transformRequest reuses this via hookCtx.
    const ctx = input.hookCtx || {};
    let prepared;
    try {
      prepared = prepareChatGptRequest(input.model, input.body);
    } catch (error) {
      return {
        response: errorResponse(
          400,
          error?.message || "This request contains unsupported ChatGPT input or tools. Check the ChatGPT preview limitations."
        ),
      };
    }
    ctx.__chatgptPrepared = prepared;
    return super.execute({ ...input, stream: true, hookCtx: ctx });
  }
}
