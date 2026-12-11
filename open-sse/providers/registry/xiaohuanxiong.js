// 商汤小浣熊 (SenseTime Raccoon Work) — desktop browser authorization.
//
// The desktop client exchanges a one-time authorization code for a bearer token
// at /api/web/auth/v1/login_with_authorization_code, then calls the OpenAI-compatible
// /api/web/llm/v2/chat/completions. The model catalog is account-scoped
// (GET /api/web/llm/v2/model_catalog, 401 without a token), so this registry
// carries no hardcoded model list — add the ids the account exposes via the
// dashboard's custom-model entry, or let a live catalog resolver supply them.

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
    "Use “通过浏览器登录” in the dashboard: a browser opens xiaohuanxiong.com, you sign in and confirm the desktop authorization, and 9router exchanges the one-time code for the session token. The upstream is OpenAI-compatible; add the model ids your account exposes as custom models if they are not listed.",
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
  },
  models: [],
};
