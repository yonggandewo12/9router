// 商汤小浣熊 (SenseTime Raccoon Work) — desktop browser authorization.
//
// The desktop client exchanges a one-time authorization code for a bearer token
// at /api/web/auth/v1/login_with_authorization_code, then calls the OpenAI-compatible
// /api/web/llm/v2/chat/completions. The model catalog is account-scoped
// (GET /api/web/llm/v2/model_catalog, 401 without a token), so this registry
// carries no hardcoded model list — add the ids the account exposes via the
// dashboard's custom-model entry, or let a live catalog resolver supply them.

// LLM-lane fingerprint reproduced from the desktop client (商汤小浣熊.app 1.3.1),
// captured on the wire 2026-12-13. The app splits traffic across two surfaces:
// renderer/telemetry calls (setting_info, metrics, …) use the Electron identity,
// but /llm/v2/chat/completions is issued by the bundled Python agent
// (AsyncOpenAI 2.8.0, CPython 3.12.13) and carries the SDK identity plus
// x-client-* below — no Origin/Referer/Sec-Fetch/sec-ch-ua. Per-request
// X-RACCOON-Session-ID/Turn-ID/Title are added by the executor.
const LLM_CLIENT_HEADERS = {
  "User-Agent": "AsyncOpenAI/Python 2.8.0",
  "X-Stainless-Lang": "python",
  "X-Stainless-Package-Version": "2.8.0",
  "X-Stainless-OS": "MacOS",
  "X-Stainless-Arch": "arm64",
  "X-Stainless-Runtime": "CPython",
  "X-Stainless-Runtime-Version": "3.12.13",
  "X-Stainless-Async": "async:asyncio",
  "X-Stainless-Raw-Response": "true",
  "x-stainless-retry-count": "0",
  "x-stainless-read-timeout": "1200.0",
  "x-client-name": "@raccoon/office-desktop",
  "x-client-version": "v1.3.1",
  "x-client-platform": "desktop-macos-arm64",
  "x-client-os-version": "27.2.1",
  "x-client-channel": "official",
  Accept: "application/json",
  "Accept-Encoding": "gzip, deflate",
  Connection: "keep-alive",
};

export default {
  id: "xiaohuanxiong",
  alias: "xhx",
  aliases: ["raccoon", "sense-raccoon"],
  uiAlias: "xhx",
  priority: 220,
  category: "oauth",
  authType: "oauth",
  authModes: ["oauth"],
  hasOAuth: true,
  authHint:
    "Use “通过浏览器登录” in the dashboard: a browser opens xiaohuanxiong.com, you sign in and confirm the desktop authorization, and 9router exchanges the one-time code for the session token. The upstream is OpenAI-compatible; the model list is refreshed live from your account catalog.",
  display: {
    name: "商汤小浣熊 (Xiaohuanxiong)",
    icon: "auto_awesome",
    color: "#6D4AFF",
    textIcon: "浣熊",
    website: "https://xiaohuanxiong.com",
  },
  transport: {
    baseUrl: "https://xiaohuanxiong.com/api/web/llm/v2/chat/completions",
    format: "openai",
    headers: LLM_CLIENT_HEADERS,
  },
  models: [
    { id: "raccoon-090dd3", name: "Raccoon-Work" },
    { id: "raccoon-19b265", name: "Raccoon-Work-260817-A" },
    { id: "raccoon-405a1c", name: "Raccoon-Work-260817-B" },
    { id: "sn-sensenova-6-8-flash", name: "SenseNova-6.8-Flash" },
    { id: "sn-sensenova-6-8-flash-lite", name: "SenseNova-6.8-Flash-Lite" },
    { id: "sn-sensenova-6-9-flash", name: "SenseNova-6.9-Flash" },
    { id: "sn-qwen4-max", name: "Qwen4-Max" },
    { id: "sn-minimax-m4", name: "MiniMax-M4" },
    { id: "sn-glm-5-3", name: "GLM-5.3" },
    { id: "sn-kimi-k3-1-pro", name: "Kimi-K3.1-Pro" },
    { id: "sn-glm-5-3-flash", name: "GLM-5.3-Flash" },
    { id: "sn-deepseek-v4-1-flash-1017", name: "DeepSeek-V4.1-Flash-1017" },
  ],
};
