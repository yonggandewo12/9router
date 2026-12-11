// 商汤小浣熊 desktop authorization-code login.
//
// The desktop client itself uses this exact flow (verified from its app.asar):
//   GET  https://xiaohuanxiong.com/authorize?login_source=desktop&appname=…&desktop_callback=loopback&redirect=http://127.0.0.1:<port>/auth/callback&state=<64hex>
//   ← callback  /auth/callback?state=<64hex>&code=<one-time code>
//   POST https://xiaohuanxiong.com/api/web/auth/v1/login_with_authorization_code
//        {"authorization_code": code} → {code:0, data:{access_token, refresh_token, …}}
// The access token is then a plain OpenAI-compatible bearer token on
// https://xiaohuanxiong.com/api/web/llm/v2/chat/completions.

import crypto from "crypto";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { XIAOHUANXIONG_CONFIG } from "../constants/oauth.js";

const sessions = new Map();
const SESSION_TTL_MS = 10 * 60 * 1000;

let proxy = null;

function pruneSessions(now = Date.now()) {
  for (const [state, session] of sessions) {
    if (session.createdAt + SESSION_TTL_MS < now) sessions.delete(state);
  }
}

export function registerXiaohuanxiongSession(state) {
  if (typeof state !== "string" || !/^[a-f0-9]{64}$/.test(state)) return false;
  sessions.set(state, { state, status: "pending", code: null, error: null, createdAt: Date.now() });
  pruneSessions();
  return true;
}

export function getXiaohuanxiongSessionStatus(state) {
  pruneSessions();
  const session = sessions.get(state);
  if (!session) return null;
  return { status: session.status, error: session.error || null };
}

export function receiveXiaohuanxiongCallback(state, code) {
  const session = sessions.get(state);
  if (!session || session.status !== "pending") return false;
  const expected = Buffer.from(session.state);
  const received = Buffer.from(typeof state === "string" ? state : "");
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) return false;
  if (typeof code !== "string" || !code.trim() || code.length > 4096 || /[\x00-\x1f\x7f]/.test(code)) {
    session.status = "error";
    session.error = "Authorization code is invalid";
    return false;
  }
  session.code = code.trim();
  session.status = "done";
  return true;
}

// One-time consumption: a second /exchange with the same state must not mint a
// duplicate connection from a code the upstream has already burned.
export function takeXiaohuanxiongCode(state) {
  const session = sessions.get(state);
  if (!session || session.status !== "done" || !session.code) return null;
  const code = session.code;
  session.code = null;
  return code;
}

export function clearXiaohuanxiongSession(state) {
  sessions.delete(state);
}

export function buildXiaohuanxiongAuthorizeUrl(callbackUrl, state) {
  const url = new URL(XIAOHUANXIONG_CONFIG.authorizeUrl);
  url.searchParams.set("login_source", "desktop");
  url.searchParams.set("appname", XIAOHUANXIONG_CONFIG.appName);
  url.searchParams.set("desktop_callback", "loopback");
  url.searchParams.set("redirect", callbackUrl);
  url.searchParams.set("state", state);
  return url.toString();
}

/**
 * Start one loopback receiver for the browser redirect. Reuses the generic
 * server helper; only the callback path shape is provider-specific.
 */
export async function startXiaohuanxiongProxy() {
  // A receiver whose server died (port released, process-level error) must be
  // replaced, not reused: the browser would redirect into a dead port.
  if (proxy && proxy.server?.listening !== false) {
    return { success: true, port: proxy.port, callbackUrl: proxy.callbackUrl };
  }
  proxy = null;
  try {
    const { startLocalServer } = await import("../utils/server.js");
    const receiver = await startLocalServer((params = {}) => {
      receiveXiaohuanxiongCallback(params.state || "", params.code || "");
    });
    proxy = {
      ...receiver,
      callbackUrl: `http://127.0.0.1:${receiver.port}/auth/callback`,
    };
    return { success: true, port: proxy.port, callbackUrl: proxy.callbackUrl };
  } catch (error) {
    return { success: false, reason: error?.message || String(error) };
  }
}

/**
 * Close the receiver. `onlyIfIdle` is used after a successful exchange: another
 * authorization may still be waiting on the same loopback server, so the port
 * is only released when no session is pending or done-but-unexchanged.
 */
export function stopXiaohuanxiongProxy({ onlyIfIdle = false } = {}) {
  if (!proxy) return;
  if (onlyIfIdle) {
    pruneSessions();
    const busy = [...sessions.values()].some((s) => s.status === "pending" || (s.status === "done" && s.code));
    if (busy) return;
  }
  try { proxy.close(); } catch { /* already closed */ }
  proxy = null;
}

// IAM JWTs carry an exp; opaque tokens stay null and rely on the 401 refresh.
function tokenExpiryIso(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split(".")[1] || "", "base64url").toString("utf8"));
    if (typeof payload?.exp === "number" && Number.isFinite(payload.exp)) {
      return new Date(payload.exp * 1000).toISOString();
    }
  } catch { /* not a JWT */ }
  return null;
}

export async function exchangeXiaohuanxiongCode(code, proxyOptions = null) {
  if (typeof code !== "string" || !code.trim()) throw new Error("Missing authorization code");
  const url = `${XIAOHUANXIONG_CONFIG.authApiUrl}/login_with_authorization_code`;
  const response = await proxyAwareFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ authorization_code: code.trim() }),
    signal: AbortSignal.timeout(XIAOHUANXIONG_CONFIG.timeoutMs),
  }, proxyOptions);
  const text = await response.text();
  let payload = {};
  try { payload = JSON.parse(text); } catch { /* handled below */ }
  const data = payload?.data || {};
  if (!response.ok || payload?.code !== 0 || typeof data.access_token !== "string" || !data.access_token) {
    throw new Error(payload?.message || `Authorization code exchange failed (HTTP ${response.status})`);
  }
  let identity = {};
  if (typeof data.office_identity === "string") {
    try { identity = JSON.parse(data.office_identity) || {}; } catch { /* optional field */ }
  } else if (data.office_identity && typeof data.office_identity === "object") {
    identity = data.office_identity;
  }
  return {
    accessToken: data.access_token,
    expiresAt: tokenExpiryIso(data.access_token),
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : null,
    email: identity.email || identity.user_email || null,
    name: identity.name || identity.nickname || identity.user_name || null,
    orgName: typeof data.office_org_name === "string" ? data.office_org_name : null,
  };
}
