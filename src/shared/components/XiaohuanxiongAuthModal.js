"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import PropTypes from "prop-types";
import { Modal, Button } from "@/shared/components";
import { translate } from "@/i18n/runtime";

/**
 * 商汤小浣熊 (xiaohuanxiong) connect modal — browser authorization-code login.
 *
 * 1. GET /authorize  → { state, authorizeUrl, port } (called when the modal opens)
 * 2. Open authorizeUrl in the browser; the user signs in and clicks「确认授权」,
 *    which redirects to a server-side loopback callback.
 * 3. GET /poll-status?state=… every 1.5s until done/error (capped at ~10 min).
 * 4. POST /exchange { state } once on "done" → onSuccess(connection) + onClose().
 */

const POLL_INTERVAL_MS = 1500;
const POLL_TIMEOUT_MS = 10 * 60 * 1000; // ~10 minutes

export default function XiaohuanxiongAuthModal({ isOpen, onSuccess, onClose }) {
  const [phase, setPhase] = useState("starting"); // starting | waiting | exchanging | error
  const [authorizeUrl, setAuthorizeUrl] = useState(null);
  const [error, setError] = useState(null);
  const [popupBlocked, setPopupBlocked] = useState(false);

  const timerRef = useRef(null);
  const flowIdRef = useRef(0); // invalidates stale async work / poll on retry or close
  const exchangedRef = useRef(false); // ensures /exchange runs at most once per flow
  const isOpenRef = useRef(isOpen);
  const onSuccessRef = useRef(onSuccess);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    isOpenRef.current = isOpen;
    onSuccessRef.current = onSuccess;
    onCloseRef.current = onClose;
  });

  const stopPolling = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const openBrowser = useCallback((url) => {
    if (!url) return;
    // Some browsers return null with `noopener` even on success; treat that as
    // "maybe blocked" and surface a clickable fallback link either way.
    const popup = window.open(url, "_blank", "noopener,noreferrer");
    setPopupBlocked(!popup);
  }, []);

  const exchange = useCallback(async (state, flowId) => {
    if (exchangedRef.current) return;
    exchangedRef.current = true;
    setPhase("exchanging");
    try {
      const res = await fetch("/api/oauth/xiaohuanxiong/exchange", {
        method: "POST",
        signal: AbortSignal.timeout(45000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "授权交换失败，请重试");
      if (flowId !== flowIdRef.current || !isOpenRef.current) return;
      onSuccessRef.current?.(data.connection);
      onCloseRef.current?.();
    } catch (err) {
      if (flowId !== flowIdRef.current) return;
      setError(err.message || "授权交换失败，请重试");
      setPhase("error");
    }
  }, []);

  // Fetch authorize + start polling. A fresh flowId cancels any previous run.
  const startFlow = useCallback(async () => {
    flowIdRef.current += 1;
    const flowId = flowIdRef.current;
    stopPolling();
    exchangedRef.current = false;

    // Keep the resets after an await so this stays out of the sync effect body.
    await Promise.resolve();
    if (flowId !== flowIdRef.current) return;
    setPhase("starting");
    setError(null);
    setPopupBlocked(false);
    setAuthorizeUrl(null);

    try {
      const res = await fetch("/api/oauth/xiaohuanxiong/authorize", {
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json();
      if (flowId !== flowIdRef.current || !isOpenRef.current) return;
      if (!res.ok || !data.authorizeUrl || !data.state) {
        throw new Error(data.error || "启动授权失败，请重试");
      }
      setAuthorizeUrl(data.authorizeUrl);
      setPhase("waiting");
      openBrowser(data.authorizeUrl);

      const startedAt = Date.now();
      const tick = async () => {
        if (flowId !== flowIdRef.current || !isOpenRef.current) return;
        if (Date.now() - startedAt > POLL_TIMEOUT_MS) {
          setError("授权超时，请重试");
          setPhase("error");
          return;
        }
        try {
          const pollRes = await fetch(
            `/api/oauth/xiaohuanxiong/poll-status?state=${encodeURIComponent(data.state)}`,
            { signal: AbortSignal.timeout(10000) },
          );
          const pollData = await pollRes.json();
          if (flowId !== flowIdRef.current || !isOpenRef.current) return;
          if (pollData.status === "done") {
            stopPolling();
            await exchange(data.state, flowId);
            return;
          }
          if (pollData.status === "error") {
            stopPolling();
            setError(pollData.error || "授权失败，请重试");
            setPhase("error");
            return;
          }
        } catch {
          // Transient poll/network errors behave like "pending" — keep polling.
        }
        timerRef.current = setTimeout(tick, POLL_INTERVAL_MS);
      };
      timerRef.current = setTimeout(tick, POLL_INTERVAL_MS);
    } catch (err) {
      if (flowId !== flowIdRef.current) return;
      setError(err.message || "启动授权失败，请重试");
      setPhase("error");
    }
  }, [exchange, openBrowser, stopPolling]);

  useEffect(() => {
    if (!isOpen) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- startFlow's setState calls land after awaits; it only kicks off the login flow
    startFlow();
    return () => {
      flowIdRef.current += 1;
      stopPolling();
    };
  }, [isOpen, startFlow, stopPolling]);

  const handleCancel = () => {
    flowIdRef.current += 1;
    stopPolling();
    // Release the loopback receiver; the next open starts a fresh flow.
    fetch("/api/oauth/xiaohuanxiong/stop-proxy").catch(() => {});
    onClose?.();
  };

  const busy = phase === "starting" || phase === "exchanging";

  return (
    <Modal isOpen={isOpen} title={translate("通过浏览器登录商汤小浣熊")} onClose={handleCancel} size="lg">
      <div className="flex flex-col gap-4">
        <p className="text-sm leading-relaxed text-text-muted">
          {translate("正在打开浏览器…请在网页中登录并点击「确认授权」，完成后本窗口会自动继续。")}
        </p>

        {busy && (
          <div className="flex items-center gap-2 px-3 py-2 border border-border rounded-lg bg-sidebar/50">
            <span className="material-symbols-outlined text-base text-primary animate-spin">
              progress_activity
            </span>
            <span className="text-sm">
              {translate(phase === "exchanging" ? "正在完成授权…" : "正在准备登录…")}
            </span>
          </div>
        )}

        {phase === "waiting" && (
          <div className="flex items-center gap-2 px-3 py-2 border border-border rounded-lg bg-sidebar/50">
            <span className="material-symbols-outlined text-base text-primary animate-spin">
              progress_activity
            </span>
            <span className="text-sm">{translate("等待网页授权完成…")}</span>
          </div>
        )}

        {error && (
          <div className="bg-red-50 dark:bg-red-900/20 p-3 rounded-lg border border-red-200 dark:border-red-800">
            <p className="text-sm text-red-600 dark:text-red-400 break-words">{translate(error)}</p>
          </div>
        )}

        {authorizeUrl && (
          <>
            <Button onClick={() => openBrowser(authorizeUrl)} variant="default" fullWidth>
              {translate("打开浏览器登录")}
            </Button>
            {popupBlocked && (
              <div className="bg-amber-50 dark:bg-amber-900/20 p-3 rounded-lg border border-amber-200 dark:border-amber-800">
                <p className="text-xs text-amber-700 dark:text-amber-300 mb-1">
                  {translate("浏览器可能拦截了弹窗，请点击下面的链接手动打开：")}
                </p>
                <a
                  href={authorizeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-sm text-primary hover:underline break-all inline-flex items-center gap-1"
                >
                  {translate("打开授权页面")}
                  <span className="material-symbols-outlined text-sm">open_in_new</span>
                </a>
              </div>
            )}
          </>
        )}

        <div className="flex gap-2">
          {phase === "error" && (
            <Button onClick={startFlow} variant="default" fullWidth>
              {translate("重试")}
            </Button>
          )}
          <Button onClick={handleCancel} variant="ghost" fullWidth>
            {translate("取消")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

XiaohuanxiongAuthModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onSuccess: PropTypes.func,
  onClose: PropTypes.func.isRequired,
};
