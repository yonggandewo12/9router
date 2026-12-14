import { Readable } from "stream";
import https from "https";
import { createHash } from "node:crypto";
import {
  MEMORY_CONFIG,
  FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
  STALE_SOCKET_ERROR_CODES,
  NON_STALE_SOCKET_ERROR_CODES,
  STALE_SOCKET_ERROR_SUBSTRINGS,
  TLS_CURVE_ALTERNATE_COOLDOWN_MS,
  TLS_CURVE_LEARNED_TTL_MS,
  resolveKeepAliveTimeouts,
  isFreshSocketReplayEnabled,
} from "../config/runtimeConfig.js";
import { dbg } from "./debugLog.js";
import { ensureClaudeCliVersion, applyClaudeCliVersion } from "./claudeCliVersion.js";
import {
  buildTlsConnectOptions,
  normalizeCaPem,
  tlsPolicyFromProxyOptions,
} from "./tlsTrust.js";

const CLAUDE_UA_PROBE = /claude-cli\/\d/;
function hasClaudeCliHeader(headers) {
  if (!headers) return false;
  const values = headers instanceof Headers ? [...headers.values()] : Array.isArray(headers) ? headers.map((h) => h[1]) : Object.values(headers);
  return values.some((v) => typeof v === "string" && CLAUDE_UA_PROBE.test(v));
}

const proxyDispatchers = new Map();
const directDispatchers = new Map();

// Captured before the patch at the bottom of this module replaces globalThis.fetch.
// Bun's native fetch ignores undici dispatchers but honours a `tls` option, so the
// runtime-specific branch below needs the untouched implementation.
const ORIGINAL_FETCH = globalThis.fetch;

/** Bun ignores undici dispatchers; its fetch takes TLS options directly. */
export function isBunRuntime() {
  return typeof Bun !== "undefined" || Boolean(process.versions?.bun);
}

export function resetDirectDispatchersForTests() {
  directDispatchers.clear();
  proxyDispatchers.clear();
  derivedCurveByHost.clear();
  learnedCurveByLane.clear();
  curveCooldownByLane.clear();
  DNS_CACHE.clear();
  DNS_INFLIGHT.clear();
}

export function isStaleSocketError(error) {
  if (!error || error.name === "AbortError" || isTlsCertError(error)) return false;
  // A refused handshake is a connect-phase refusal, not a dead pooled socket:
  // replaying it on a fresh socket would only repeat the same refusal.
  if (isTlsHandshakeRefusal(error)) return false;
  const code = error?.cause?.code || error?.code || "";
  if (NON_STALE_SOCKET_ERROR_CODES.has(code)) return false;
  if (STALE_SOCKET_ERROR_CODES.has(code)) return true;
  const msg = `${error?.message || ""} ${error?.cause?.message || ""}`.toLowerCase();
  return STALE_SOCKET_ERROR_SUBSTRINGS.some((sub) => msg.includes(sub));
}

// Always fetch through the package's own undici instance so fetch and the
// Agents below come from the same copy — dispatcher options are only guaranteed
// to match within one undici version.
let undiciFetch = null;
async function rawFetch(url, options) {
  undiciFetch ??= (await import("undici")).fetch;
  return undiciFetch(url, options);
}

// ─── TLS fingerprinting via got-scraping (browser-like JA3) ───────────────
// Disabled: not in use. Kept commented for future re-enable.
// Restore the original block to re-enable per-host JA3 spoofing.
/*
let _gotScraping = null;
let _gotScrapingChecked = false;
const _gotScrapingLoggedHosts = new Set();

async function getGotScraping() {
  if (_gotScrapingChecked) return _gotScraping;
  _gotScrapingChecked = true;
  try {
    const mod = await import("got-scraping");
    _gotScraping = typeof mod.gotScraping === "function" ? mod.gotScraping : null;
    if (_gotScraping) dbg("TLS", "got-scraping loaded (browser-like JA3 enabled)");
  } catch (e) {
    console.warn(`[ProxyFetch] got-scraping unavailable, falling back to native fetch: ${e.message}`);
    _gotScraping = null;
  }
  return _gotScraping;
}

async function gotScrapingFetch(url, options) {
  const gs = await getGotScraping();
  if (!gs) return null;

  const method = (options.method || "GET").toUpperCase();
  const headersInit = options.headers || {};
  const headers = headersInit instanceof Headers
    ? Object.fromEntries(headersInit.entries())
    : { ...headersInit };

  return new Promise((resolve, reject) => {
    let settled = false;
    const stream = gs.stream({
      url,
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : options.body,
      throwHttpErrors: false,
      retry: { limit: 0 },
      timeout: { request: undefined },
      followRedirect: false,
      decompress: true,
    });

    if (options.signal) {
      const onAbort = () => { try { stream.destroy(new Error("aborted")); } catch { } };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    stream.once("response", (res) => {
      if (settled) return;
      settled = true;
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (Array.isArray(v)) v.forEach((x) => resHeaders.append(k, String(x)));
        else if (v != null) resHeaders.set(k, String(v));
      }
      const body = Readable.toWeb(stream);
      resolve(new Response(body, { status: res.statusCode, statusText: res.statusMessage || "", headers: resHeaders }));
    });

    stream.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function tryGotScrapingFetch(url, options) {
  try {
    const res = await gotScrapingFetch(url, options);
    if (res) {
      try {
        const host = new URL(typeof url === "string" ? url : url.toString()).hostname;
        if (!_gotScrapingLoggedHosts.has(host)) {
          _gotScrapingLoggedHosts.add(host);
          dbg("TLS", `using got-scraping for ${host}`);
        }
      } catch { }
    }
    return res;
  } catch (e) {
    console.warn(`[ProxyFetch] got-scraping request failed, fallback to native fetch: ${e.message}`);
    return null;
  }
}
*/

// DNS cache — use Map to avoid prototype pollution via malformed hostnames
const DNS_CACHE = new Map();
const DNS_INFLIGHT = new Map();
const TLS_CERT_ERRORS = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function isTlsCertError(err) {
  const code = err?.cause?.code || err?.code;
  return TLS_CERT_ERRORS.has(code);
}

// A cancelled request must not be re-issued on a fallback route: the caller has
// already gone away, and replaying it would double the upstream work.
function isAbortError(err) {
  return err?.name === "AbortError" || err?.code === "ABORT_ERR";
}
const MITM_BYPASS_HOSTS = [
  "cloudcode-pa.googleapis.com",
  "daily-cloudcode-pa.googleapis.com",
  "api.individual.githubcopilot.com",
  "q.us-east-1.amazonaws.com",
  "codewhisperer.us-east-1.amazonaws.com",
  "api2.cursor.sh",
];
const GOOGLE_DNS_SERVERS = ["8.8.8.8", "8.8.4.4"];
const HTTPS_PORT = 443;
const HTTP_SUCCESS_MIN = 200;
const HTTP_SUCCESS_MAX = 300;

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/** scheme://host:port only — never credentials. */
function safeProxyHost(proxyUrl) {
  try {
    const parsed = new URL(String(proxyUrl));
    return `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "unparseable-proxy-url";
  }
}

/** Destination host only, never the full URL (which may carry a query/path). */
function safeTargetHost(url) {
  try {
    return new URL(typeof url === "string" ? url : url.toString()).host;
  } catch {
    return "unparseable-url";
  }
}

/**
 * Resolve real IP using Google DNS (bypass system DNS)
 */
async function resolveRealIP(hostname) {
  const cached = DNS_CACHE.get(hostname);
  if (cached && Date.now() < cached.expiry) {
    DNS_CACHE.delete(hostname);
    DNS_CACHE.set(hostname, cached);
    return cached.ip;
  }
  DNS_CACHE.delete(hostname);

  const existing = DNS_INFLIGHT.get(hostname);
  if (existing) return existing;

  const pending = (async () => {
    let resolver;
    let timer;
    try {
      const { Resolver } = await import("dns/promises");
      resolver = new Resolver();
      resolver.setServers(GOOGLE_DNS_SERVERS);
      const addresses = await Promise.race([
        resolver.resolve4(hostname),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("DNS resolve timeout")), MEMORY_CONFIG.dnsResolveTimeoutMs);
        }),
      ]);
      const ip = addresses[0];
      if (!ip) return null;
      if (DNS_CACHE.size >= MEMORY_CONFIG.dnsCacheMaxSize) {
        DNS_CACHE.delete(DNS_CACHE.keys().next().value);
      }
      DNS_CACHE.set(hostname, { ip, expiry: Date.now() + MEMORY_CONFIG.dnsCacheTtlMs });
      return ip;
    } catch (error) {
      console.warn(`[ProxyFetch] DNS resolve failed for ${hostname}:`, error.message);
      return null;
    } finally {
      clearTimeout(timer);
      try { resolver?.cancel?.(); } catch { /* noop */ }
    }
  })();

  DNS_INFLIGHT.set(hostname, pending);
  try {
    return await pending;
  } finally {
    if (DNS_INFLIGHT.get(hostname) === pending) DNS_INFLIGHT.delete(hostname);
  }
}

/**
 * Check if request should bypass MITM DNS redirect
 */
function shouldBypassMitmDns(url) {
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return MITM_BYPASS_HOSTS.includes(hostname);
  } catch { return false; }
}

function shouldBypassByNoProxy(targetUrl, noProxyValue) {
  const noProxy = normalizeString(noProxyValue);
  if (!noProxy) return false;

  let hostname;
  try { hostname = new URL(targetUrl).hostname.toLowerCase(); } catch { return false; }
  const patterns = noProxy.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);

  return patterns.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.startsWith(".")) return hostname.endsWith(pattern) || hostname === pattern.slice(1);
    return hostname === pattern || hostname.endsWith(`.${pattern}`);
  });
}

/**
 * Get proxy URL from environment
 */
function getEnvProxyUrl(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  let protocol;
  try { protocol = new URL(targetUrl).protocol; } catch { return null; }

  if (protocol === "https:") {
    return process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.ALL_PROXY || process.env.all_proxy;
  }

  return process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy;
}

/**
 * Normalize proxy URL (allow host:port)
 */
export function normalizeProxyUrl(proxyUrl) {
  const normalizedInput = normalizeString(proxyUrl);
  if (!normalizedInput) return null;

  try {

    new URL(normalizedInput);
    return normalizedInput;
  } catch {
    // Allow "127.0.0.1:7890" style values
    return `http://${normalizedInput}`;
  }
}

export function resolveConnectionProxyUrl(targetUrl, proxyOptions) {
  const enabled = proxyOptions?.enabled === true || proxyOptions?.connectionProxyEnabled === true;
  if (!enabled) return { url: null, bypassed: false };

  const proxyUrlRaw = normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
  if (!proxyUrlRaw) return { url: null, bypassed: false };

  const noProxy = normalizeString(proxyOptions?.noProxy ?? proxyOptions?.connectionNoProxy);
  if (noProxy && shouldBypassByNoProxy(targetUrl, noProxy)) return { url: null, bypassed: true };

  return { url: normalizeProxyUrl(proxyUrlRaw), bypassed: false };
}

// Curve policy, per target host:
//
// - anthropic.com keeps the narrow single-curve ClientHello. It was measured for
//   an ISP DPI that resets Node's default ClientHello to api.anthropic.com
//   (default agent = ECONNRESET 100%, X25519 = through 100%).
// - every other host gets an explicit classical list. Node's own default group
//   list leads with the PQ-hybrid X25519MLKEM768 on current releases, and some
//   ISP DPI resets that too — a reset never reaches the handshake-refusal
//   fallback below, so the default must not depend on it. X25519 stays first
//   for the networks that needed it, and the NIST curves are what corporate
//   gateways (P-256-only TLS inspection appliances) require.
//
// The old behaviour applied the narrow set to every host, which meant every
// ClientHello offered exactly one group: a P-256-only gateway had nothing in
// common with the client and answered a fatal alert 40 (handshake_failure)
// before any certificate was looked at — which is why "skip certificate
// verification" could never help.
//
// NINEROUTER_TLS_ECDH_CURVE overrides both (operator escape hatch, applied to
// every host).
const DPI_CURVE_HOSTS = ["anthropic.com"];
const NARROW_ECDH_CURVE = "X25519";
const CLASSICAL_ECDH_CURVE = "X25519:P-256:P-384";

// Read once at module load. This module patches globalThis.fetch, so EVERY
// outbound request in the app runs through it; a per-request env read plus a
// URL parse was measurable on that path (see the hot-path note on
// targetHostname). Restart the process to change it.
const PINNED_ECDH_CURVE = process.env.NINEROUTER_TLS_ECDH_CURVE || null;

// curve === null means "do not set ecdhCurve", i.e. Node's default group list.
function isDpiCurveHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  return DPI_CURVE_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

// Host policy (derived from the hostname) and handshake-learned sets live in
// separate stores:
//   derivedCurveByHost — memoised policy, one Map lookup per request.
//   learnedCurveByLane — a set learned from a refused handshake, scoped to the
//     egress lane as well as the host: the same hostname reached directly and
//     through a proxy that terminates TLS differently must not share one value,
//     or the lanes would keep overwriting each other's choice and pay a failed
//     handshake on every flip. It expires after TLS_CURVE_LEARNED_TTL_MS so a
//     transient blip cannot disable the host policy for the life of the process.
//   curveCooldownByLane — after both sets were refused on a lane, the second
//     handshake is skipped for a while.
const derivedCurveByHost = new Map();
const learnedCurveByLane = new Map();
const curveCooldownByLane = new Map();

// The egress lane for a request: the host plus the proxy it leaves through.
// Uses the resolved proxy string as-is (normalising it would cost a URL parse
// on the universal fetch path); two spellings of one proxy only cost an extra
// handshake, never a wrong policy.
function curveLane(hostname, proxyUrl) {
  return proxyUrl ? `${hostname}|${proxyUrl}` : hostname;
}

// Refresh FIFO order on rewrite; evict the oldest entry instead of clearing the
// whole map, so one burst of new keys cannot drop every other entry.
function setBounded(cache, key, value) {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= MEMORY_CONFIG.curveHostCacheMaxSize) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, value);
}

function rememberLearnedCurve(lane, curve) {
  if (!lane) return;
  setBounded(learnedCurveByLane, lane, { curve, expiresAt: Date.now() + TLS_CURVE_LEARNED_TTL_MS });
}

function resolveCurve(hostname, lane) {
  if (PINNED_ECDH_CURVE) return PINNED_ECDH_CURVE;
  const learned = learnedCurveByLane.get(lane);
  if (learned !== undefined) {
    // Only a learned value carries a clock read.
    if (learned.expiresAt > Date.now()) return learned.curve;
    learnedCurveByLane.delete(lane);
  }
  let derived = derivedCurveByHost.get(hostname);
  if (derived === undefined) {
    derived = { curve: isDpiCurveHost(hostname) ? NARROW_ECDH_CURVE : CLASSICAL_ECDH_CURVE };
    setBounded(derivedCurveByHost, hostname, derived);
  }
  return derived.curve;
}

/**
 * The curve set a URL would use right now: the host policy, or the set learned
 * from a refused handshake on that lane. Exported for diagnostics and for tests
 * that need the same variant a request would pick without hardcoding the policy.
 */
export function curvePolicyForUrl(url, proxyUrl = null) {
  const hostname = targetHostname(url);
  return resolveCurve(hostname, curveLane(hostname, proxyUrl));
}

// The set to try when the server refused the handshake. Only meaningful when
// the operator has not pinned a curve explicitly.
//
// Narrow → classical (the DPI lane reaching a gateway that needs P-256);
// classical → Node's own list, a superset with P-521 and the hybrid group, for
// the rare endpoint that needs something the two lists above do not carry.
// A learned null (Node's list) has nothing further to try, so it returns itself.
function alternateCurve(current) {
  if (PINNED_ECDH_CURVE) return current;
  return current === NARROW_ECDH_CURVE ? CLASSICAL_ECDH_CURVE : null;
}

// Both curve sets were refused: stop paying the second handshake for this lane
// until the cooldown expires, so a permanently broken endpoint costs one
// handshake per request instead of two.
function isCurveAlternationCoolingDown(lane) {
  const until = curveCooldownByLane.get(lane);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  curveCooldownByLane.delete(lane);
  return false;
}

function coolDownCurveAlternation(lane) {
  if (!lane) return;
  setBounded(curveCooldownByLane, lane, Date.now() + TLS_CURVE_ALTERNATE_COOLDOWN_MS);
}

// Hostname without constructing a URL. Runs on every request of the universal
// fetch path; `new URL()` parses the whole URL (scheme, path, query) and
// allocates, which showed up as pure overhead in the per-request measurement.
// Only the authority is needed here, and only to decide the curve set — an IDN
// host that a URL would punycode-encode cannot end in "anthropic.com" either
// way, so the fast path cannot hand the narrow set to a host that does not own
// that domain.
function targetHostname(url) {
  if (url instanceof URL) return url.hostname.toLowerCase();
  if (typeof url !== "string") {
    try {
      return new URL(url.toString()).hostname.toLowerCase();
    } catch {
      return "";
    }
  }
  const schemeEnd = url.indexOf("://");
  if (schemeEnd < 0) return "";
  const start = schemeEnd + 3;
  let end = url.length;
  for (let i = start; i < url.length; i++) {
    const code = url.charCodeAt(i);
    // '/', '?', '#'
    if (code === 47 || code === 63 || code === 35) {
      end = i;
      break;
    }
  }
  let authority = url.slice(start, end);
  const userinfoEnd = authority.lastIndexOf("@");
  if (userinfoEnd >= 0) authority = authority.slice(userinfoEnd + 1);
  // IPv6 literal: keep the brackets, exactly as URL.hostname reports them.
  if (authority.charCodeAt(0) === 91) {
    const close = authority.indexOf("]");
    return close > 0 ? authority.slice(0, close + 1).toLowerCase() : "";
  }
  const portStart = authority.indexOf(":");
  return (portStart >= 0 ? authority.slice(0, portStart) : authority).toLowerCase();
}

// autoSelectFamilyAttemptTimeout = happy eyeballs (RFC 8305): race both address
// families, fall over in 250ms — replaces the old global ipv4first flag, which fixed
// one broken-family network by breaking the other (see claude-code#20240).
// requestTls must stay TLS-options-only (connect-level options belong in `connect`).
const EYEBALLS_CONNECT = { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 };
function buildConnectOptions(insecure, tlsCa, curve) {
  return {
    ...EYEBALLS_CONNECT,
    ...(curve ? { ecdhCurve: curve } : {}),
    ...buildTlsConnectOptions({ ca: tlsCa, insecure }),
  };
}

// Dispatcher cache key fragment. The full PEM is too large for a Map key that is
// also logged/compared often, so hash it; collisions are irrelevant here.
function tlsCacheKey(tlsCa) {
  if (!tlsCa) return "none";
  return createHash("sha256").update(tlsCa).digest("hex").slice(0, 16);
}

// The curve set is part of the agent's identity: two agents with different
// ecdhCurve options cannot share a cache entry. The unset case gets its own
// sentinel that cannot collide with a pinned value the operator typed.
function curveCacheKey(curve) {
  return curve ? `set:${curve}` : "unset";
}

function evictOldest(cacheMap) {
  if (cacheMap.size < MEMORY_CONFIG.proxyDispatchersMaxSize) return;
  const oldestKey = cacheMap.keys().next().value;
  const oldest = cacheMap.get(oldestKey);
  cacheMap.delete(oldestKey);
  // Deleting the reference is not enough. An undici Agent keeps its pooled
  // sockets until close() runs, so without this each eviction (now more
  // frequent, since the cache key carries the endpoint CA) leaks a live pool.
  Promise.resolve(oldest?.close?.()).catch(() => {});
}

async function getOrCreateDirectAgent(key, insecure, keepAliveTimeout, keepAliveMaxTimeout, tlsCa, curve) {
  const cached = directDispatchers.get(key);
  if (cached) {
    // Refresh insertion order. Eviction is FIFO, and once the cache key carries a
    // per-endpoint CA (>20 CA keys in rotation) a hot key would be dropped on the
    // next insert and the connection re-handshaked every request.
    directDispatchers.delete(key);
    directDispatchers.set(key, cached);
    return cached;
  }
  const { Agent } = await import("undici");
  evictOldest(directDispatchers);
  const agent = new Agent({
    connect: buildConnectOptions(insecure, tlsCa, curve),
    keepAliveTimeout,
    keepAliveMaxTimeout,
  });
  directDispatchers.set(key, agent);
  return agent;
}

/**
 * Shared direct dispatcher with capped keep-alive TTL. Prevents undici from
 * reusing idle sockets that upstream edges (NVIDIA NIM, Cloudflare) silently
 * dropped without sending a TCP RST. `tlsCa` trusts a per-endpoint CA on top of
 * the system store; it never disables chain or hostname verification.
 */
export function getDirectDispatcher(insecure = false, tlsCa = null, curve = null) {
  const { keepAliveTimeout, keepAliveMaxTimeout } = resolveKeepAliveTimeouts();
  const key = `direct::${insecure ? "insecure" : "secure"}::${keepAliveTimeout}::${keepAliveMaxTimeout}::ca=${tlsCacheKey(tlsCa)}::curve=${curveCacheKey(curve)}`;
  return getOrCreateDirectAgent(key, insecure, keepAliveTimeout, keepAliveMaxTimeout, tlsCa, curve);
}

/**
 * No-keep-alive retry dispatcher (`keepAliveTimeout: 1ms`) — guarantees a fresh
 * TCP/TLS connection after a poisoned pooled socket or a connect timeout.
 */
export function getFreshRetryDispatcher(insecure = false, tlsCa = null, curve = null) {
  const key = `fresh::${insecure ? "insecure" : "secure"}::ca=${tlsCacheKey(tlsCa)}::curve=${curveCacheKey(curve)}`;
  return getOrCreateDirectAgent(
    key,
    insecure,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    tlsCa,
    curve
  );
}

/**
 * Create proxy or direct dispatcher lazily (undici-compatible).
 * Always returns a dispatcher — the direct path needs the custom Agent too,
 * otherwise the default global agent's ClientHello gets RST-ed by DPI.
 */
async function getDispatcher(proxyUrl, insecure = false, forceFreshSocket = false, tlsCa = null, curve = null) {
  const normalized = normalizeProxyUrl(proxyUrl);
  if (!normalized) {
    return forceFreshSocket
      ? getFreshRetryDispatcher(insecure, tlsCa, curve)
      : getDirectDispatcher(insecure, tlsCa, curve);
  }

  // A fresh-socket retry must not reuse the pooled proxy agent: the dead socket it
  // holds is exactly what the retry is trying to escape. Give the fresh variant its
  // own cache entry and the no-keep-alive TTL, mirroring the direct path's
  // getFreshRetryDispatcher — without this, forceFreshSocket is a no-op behind a
  // proxy and the retry reuses the very connection that just died. The CA and the
  // negotiated curve set are part of the key too, or a pinned endpoint's policy
  // would be served to an unrelated host.
  const key = `${normalized}::${insecure ? "insecure" : "secure"}::${forceFreshSocket ? "fresh" : "pooled"}::ca=${tlsCacheKey(tlsCa)}::curve=${curveCacheKey(curve)}`;
  if (!proxyDispatchers.has(key)) {
    // Evict oldest entry if max size reached — and actually close it, or its
    // pooled sockets stay open for the life of the process.
    if (proxyDispatchers.size >= MEMORY_CONFIG.proxyDispatchersMaxSize) {
      const [oldestKey, oldest] = proxyDispatchers.entries().next().value;
      proxyDispatchers.delete(oldestKey);
      Promise.resolve(oldest?.close?.()).catch(() => {});
    }
    const { ProxyAgent } = await import("undici");
    const dispatcher = new ProxyAgent({
      uri: normalized,
      ...(forceFreshSocket
        ? { keepAliveTimeout: FRESH_RETRY_KEEPALIVE_TIMEOUT_MS, keepAliveMaxTimeout: FRESH_RETRY_KEEPALIVE_TIMEOUT_MS }
        : resolveKeepAliveTimeouts()),
      connect: EYEBALLS_CONNECT,
      // ecdhCurve belongs here: inside a CONNECT tunnel this is the only TLS
      // handshake that gets a ClientHello we control (see note above).
      requestTls: { ...(curve ? { ecdhCurve: curve } : {}), ...buildTlsConnectOptions({ ca: tlsCa, insecure }) },
    });
    proxyDispatchers.set(key, dispatcher);
  } else {
    // Same LRU touch as the direct cache: keep hot proxy+CA keys alive.
    const cached = proxyDispatchers.get(key);
    proxyDispatchers.delete(key);
    proxyDispatchers.set(key, cached);
  }

  return proxyDispatchers.get(key);
}

function isBodyReplaySafe(body) {
  return !(body && typeof body.getReader === "function" && body.locked);
}

function isReplaySafeRequest(options) {
  const method = String(options.method || "GET").toUpperCase();
  if (["GET", "HEAD", "OPTIONS"].includes(method)) return true;
  if (options.headers instanceof Headers) return options.headers.has("Idempotency-Key");
  return Object.entries(options.headers || {}).some(([name, value]) =>
    name.toLowerCase() === "idempotency-key" && Boolean(value)
  );
}

const relayTlsWarnedHosts = new Set();
function warnRelayTlsOnce(hostname, insecure) {
  if (relayTlsWarnedHosts.has(hostname)) return;
  if (relayTlsWarnedHosts.size > 64) relayTlsWarnedHosts.clear();
  relayTlsWarnedHosts.add(hostname);
  console.warn(
    `[ProxyFetch] ${insecure ? "skip-verify" : "custom CA"} is ignored for ${hostname}: ` +
    "the Vercel relay terminates TLS at its own edge, so that policy cannot travel with the request"
  );
}

function isStrictTls(options, tlsCa, tlsInsecure) {
  return options.strictTls === true
    || process.env.STRICT_SSL === "true"
    || process.env.STRICT_SSL === "1"
    || Boolean(tlsCa)
    || tlsInsecure === true;
}

// A fatal alert 40 (handshake_failure) means the server refused the negotiation:
// there was no common TLS parameter (curve group, cipher or protocol version).
// It happens during the handshake, before any certificate is exchanged, so it is
// not a trust problem and "skip certificate verification" cannot influence it.
// Node spells it ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE (older builds:
// ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE), Bun ERR_SSL_SSL/TLS_ALERT_...
//
// Only a refusal raised by the connect phase counts. A TLS alert that arrives
// after the request was written surfaces through undici's socket-error path, and
// replaying that request could deliver (and bill) it twice — so those are
// excluded here even when the alert text matches.
function isTlsHandshakeRefusal(err) {
  if (err?.name === "SocketError" || err?.code === "UND_ERR_SOCKET") return false;
  const code = String(err?.cause?.code || err?.code || "");
  if (/ALERT_HANDSHAKE_FAILURE/i.test(code)) return true;
  const message = `${err?.cause?.message || ""} ${err?.message || ""}`;
  return /alert handshake failure/i.test(message);
}

/**
 * Whether a refused handshake may be retried with the other curve set.
 *
 * The retry replays the request, so it is only allowed when nothing can have
 * reached the upstream:
 * - a caller that owns its transport (pinned dispatcher / protocol adapter) is
 *   never swapped out — the alternate attempt would lose its DNS pinning;
 * - a stream body is never replayed: undici may already have drained part of it;
 * - an aborted caller must not have a second request issued on its behalf.
 */
function canRetryWithAlternateCurve(options) {
  if (options.dispatcher || options.directFetch) return false;
  if (options.signal?.aborted) return false;
  if (options.body && typeof options.body.getReader === "function") return false;
  return true;
}

/**
 * Bun's fetch is not undici: it ignores `dispatcher` for both the proxy and the
 * TLS policy, but accepts `proxy` and `tls` directly. Without this branch a Bun
 * deployment silently loses its CA, its skip-verification flag, AND its proxy —
 * the request would leave over the direct interface.
 */
async function bunFetchWithTlsFallback(url, options, proxyUrl, tlsCa, tlsInsecure) {
  const init = { ...options };
  delete init.dispatcher;
  delete init.directFetch;
  const tlsConnect = buildTlsConnectOptions({ ca: tlsCa, insecure: tlsInsecure });
  if (Object.keys(tlsConnect).length) init.tls = tlsConnect;
  if (proxyUrl) init.proxy = proxyUrl;
  try {
    return await ORIGINAL_FETCH(url, init);
  } catch (err) {
    const isStrictSsl = isStrictTls(options, tlsCa, tlsInsecure);
    if (!isStrictSsl && isTlsCertError(err) && isBodyReplaySafe(options.body)) {
      console.warn(`[ProxyFetch] TLS cert verification failed (${err.cause?.code || err.code}), retrying with insecure TLS: ${safeTargetHost(url)}`);
      return await ORIGINAL_FETCH(url, { ...init, tls: { rejectUnauthorized: false } });
    }
    throw err;
  }
}

async function fetchWithTlsFallback(url, options, proxyUrl, forceFreshSocket = false, tls = null, curveOverride = undefined, alternated = false) {
  const tlsCa = normalizeCaPem(tls?.ca);
  const tlsInsecure = tls?.insecure === true;
  // Bun ignores undici dispatchers entirely (proxy and TLS alike), so hand both
  // to its own fetch. Kept outside the try on purpose: its fallback is complete,
  // and re-entering the Node catch would retry a third time through undici.
  // Bun's fetch takes no curve option at all, so the host policy is resolved
  // only on the Node path below — resolving it here would be dead work.
  if (isBunRuntime() && !options.directFetch) {
    return await bunFetchWithTlsFallback(url, options, proxyUrl, tlsCa, tlsInsecure);
  }
  // The curve set is decided per target host: the narrow single-curve
  // ClientHello is scoped to the DPI lane it was measured for, every other
  // host keeps Node's default group list. `curveOverride` carries the alternate
  // set into the retry, so the retry does not re-resolve (and re-learn) the host.
  const hostname = targetHostname(url);
  const lane = curveLane(hostname, proxyUrl);
  const curve = curveOverride === undefined ? resolveCurve(hostname, lane) : curveOverride;
  try {
    // Protocol adapters may need Node's HTTP/1 transport on the direct path.
    // Keep proxy/no-proxy resolution and strict-proxy enforcement here.
    if (!proxyUrl && options.directFetch) return await options.directFetch(url, options);
    // A resolved proxy outranks a caller-supplied dispatcher. The proxy is an
    // egress policy (#4333: "never leave over the direct IP"); a caller
    // dispatcher (the pinned-IP image fetch) is only a transport detail, and
    // letting it win silently routes that request around the proxy. With no
    // proxy the caller's dispatcher is kept, else we attach the shared agent.
    // A caller dispatcher also outranks the endpoint TLS policy, so anything that
    // builds one has to attach that policy itself — fetchPublic does it through
    // its `tls` option (ssrfGuard.js), which is how search/image downloads keep
    // their DNS pinning AND honour a node's CA.
    if (!proxyUrl && options.dispatcher && (tlsCa || tlsInsecure)) {
      dbg("TLS", "caller dispatcher wins over the endpoint TLS policy — it must carry the policy itself");
    }
    const dispatcher = (proxyUrl || !options.dispatcher)
      ? await getDispatcher(proxyUrl, tlsInsecure, forceFreshSocket, tlsCa, curve)
      : options.dispatcher;
    return await rawFetch(url, { ...options, dispatcher });
  } catch (err) {
    // The server refused the handshake (fatal alert 40): no common TLS parameter.
    // Retrying with the other curve set is a transport-level fix and changes
    // nothing about certificate verification. The retry re-enters this function
    // so the alternate attempt keeps the rest of the fallback chain (cert
    // downgrade, stale-socket replay) instead of reporting its own failure.
    if (!alternated && isTlsHandshakeRefusal(err) && canRetryWithAlternateCurve(options)) {
      const alternate = alternateCurve(curve);
      if (alternate !== curve && !isCurveAlternationCoolingDown(lane)) {
        console.warn(
          `[ProxyFetch] TLS handshake refused by ${safeTargetHost(url)} (${err?.cause?.code || err?.code}), ` +
          `retrying with ${alternate ? `curve ${alternate}` : "the platform default curve set"}`
        );
        try {
          const res = await fetchWithTlsFallback(url, options, proxyUrl, forceFreshSocket, tls, alternate, true);
          rememberLearnedCurve(lane, alternate);
          curveCooldownByLane.delete(lane);
          return res;
        } catch (retryError) {
          // A caller abort during the retry is a cancellation, not an upstream
          // failure: surface it as such instead of the original TLS error, or the
          // chat lane would cool an account down for a request the client dropped.
          if (isAbortError(retryError)) throw retryError;
          // The other curve set did not help either — report the original failure,
          // it describes the connection the endpoint actually rejected. Stop
          // paying the second handshake for this host until the cooldown expires.
          if (isTlsHandshakeRefusal(retryError)) coolDownCurveAlternation(lane);
          console.warn(`[ProxyFetch] alternate curve set failed too: ${retryError?.cause?.code || retryError?.code || retryError?.message}`);
        }
      }
    }
    // An explicit CA means the caller asked for verification; never trade it for
    // the insecure retry below (that would silently ignore a bad/hostname-only
    // mismatch). tlsInsecure already never verifies, so it needs no retry either.
    const isStrictSsl = isStrictTls(options, tlsCa, tlsInsecure);
    if (!isStrictSsl && isTlsCertError(err)) {
      if (!isBodyReplaySafe(options.body)) {
        throw err;
      }
      // ponytail: in-memory insecure agent fallback for self-signed MITM corporate/antivirus certs
      console.warn(`[ProxyFetch] TLS cert verification failed (${err.cause?.code || err.code}), retrying with insecure TLS: ${safeTargetHost(url)}`);
      const insecureDispatcher = await getDispatcher(proxyUrl, true, forceFreshSocket, tlsCa, curve);
      return await rawFetch(url, { ...options, dispatcher: insecureDispatcher });
    }

    // Stale keep-alive recovery: a pooled socket died before returning headers. Replay
    // once on the fresh-socket dispatcher instead of waiting out the connect timeout —
    // including through the proxy, where forceFreshSocket gets its own no-keep-alive
    // tunnel for exactly this case. A caller-supplied dispatcher is excluded: the image
    // fetch pins a validated IP through it, and swapping in the shared agent would
    // re-resolve DNS and could land on the private address that pinning exists to refuse.
    if (
      !options.dispatcher
      && !forceFreshSocket
      && !options.directFetch
      && !options.signal?.aborted
      && isReplaySafeRequest(options)
      && isBodyReplaySafe(options.body)
      && isFreshSocketReplayEnabled()
      && isStaleSocketError(err)
    ) {
      dbg("FETCH", `stale keep-alive socket (${err.cause?.code || err.code || err.message}), retrying on fresh socket: ${safeTargetHost(url)}`);
      return await fetchWithTlsFallback(url, options, proxyUrl, true, tls);
    }
    throw err;
  }
}

// One pooled agent for every DNS-bypassed request: Node keys keep-alive sockets
// by servername (verified locally), so different pinned hosts can never share a
// TLS session, while repeated calls to the same host stop paying a full
// TCP+TLS handshake each time.
const bypassAgent = new https.Agent({ keepAlive: true });

/**
 * HTTPS request to a resolved real IP (bypass DNS)
 */
async function createBypassRequest(parsedUrl, realIP, options) {
  return new Promise((resolve, reject) => {
    const reqOptions = {
      agent: bypassAgent,
      host: realIP,
      port: HTTPS_PORT,
      // SNI + cert hostname are validated against the hostname the caller
      // asked for, not the IP we connect to. This keeps the DNS bypass (avoiding
      // /etc/hosts interception) while still rejecting an on-path attacker that
      // presents a different certificate. MITM_BYPASS_HOSTS are all public-CA
      // issued (Google / GitHub / AWS / Cursor), so default verification works.
      servername: parsedUrl.hostname,
      path: parsedUrl.pathname + parsedUrl.search,
      method: options.method || "POST",
      headers: {
        ...options.headers,
        Host: parsedUrl.hostname,
      },
    };

    // The bypass path used to be uncancellable: an aborted client left the
    // request running until the provider closed the connection on its own.
    const onAbort = () => req.destroy(new DOMException("Aborted", "AbortError"));
    if (options.signal?.aborted) return reject(new DOMException("Aborted", "AbortError"));

    const req = https.request(reqOptions, (res) => {
      const response = {
        ok: res.statusCode >= HTTP_SUCCESS_MIN && res.statusCode < HTTP_SUCCESS_MAX,
        status: res.statusCode,
        statusText: res.statusMessage,
        headers: new Map(Object.entries(res.headers)),
        body: Readable.toWeb(res),
        text: async () => {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          return Buffer.concat(chunks).toString();
        },
        json: async () => JSON.parse(await response.text()),
      };
      res.once("close", () => {
        if (options.signal) options.signal.removeEventListener("abort", onAbort);
      });
      resolve(response);
    });

    if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    if (options.body) {
      req.write(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

/**
 * True when this request must leave through a proxy (connection proxy, env
 * proxy, Vercel relay, or an unresolved strict pool). Transports that cannot
 * route through a proxy (grokTlsFetch / wreq-js) have to check this and fall
 * back to proxyAwareFetch, otherwise the request leaves over the direct IP.
 */
export function hasProxyEgress(targetUrl, proxyOptions = null) {
  const connectionProxy = resolveConnectionProxyUrl(targetUrl, proxyOptions);
  if (connectionProxy.bypassed) return false;
  if (normalizeString(proxyOptions?.vercelRelayUrl)) return true;
  if (connectionProxy.url) return true;
  if (normalizeProxyUrl(getEnvProxyUrl(targetUrl))) return true;
  const proxyIntended = proxyOptions?.proxyPoolId
    || proxyOptions?.enabled === true
    || proxyOptions?.connectionProxyEnabled === true
    || !!normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
  return proxyOptions?.strictProxy === true && !!proxyIntended;
}

export async function proxyAwareFetch(url, options = {}, proxyOptions = null) {
  // Keep the spoofed Claude Code version current (new models require a minimum CLI version).
  // Refresh in the background: the request uses the version already known, so an
  // unreachable npm registry can never add latency to the chat path.
  if (hasClaudeCliHeader(options?.headers)) {
    void ensureClaudeCliVersion(rawFetch);
    options = { ...options, headers: applyClaudeCliVersion(options.headers) };
  }
  const targetUrl = typeof url === "string" ? url : url.toString();

  // Per-endpoint TLS policy set from the connection/node UI: `tlsCa` adds a
  // private CA on top of the system store (chain and hostname still verified),
  // `tlsInsecure` skips verification for this endpoint only. Both stay scoped to
  // this request.
  const tlsOptions = tlsPolicyFromProxyOptions(proxyOptions);

  // Connection-level NO_PROXY is an explicit direct route. Resolve it before
  // relay/env handling so a bypass cannot accidentally leave through either.
  const connectionProxy = resolveConnectionProxyUrl(targetUrl, proxyOptions);
  const connectionProxyUrl = connectionProxy.url;
  const explicitDirect = connectionProxy.bypassed;

  // Vercel relay: forward request via relay headers
  const vercelRelayUrl = explicitDirect ? null : normalizeString(proxyOptions?.vercelRelayUrl);
  if (vercelRelayUrl) {
    const parsed = new URL(targetUrl);
    const baseHeaders = options.headers instanceof Headers
      ? Object.fromEntries(options.headers.entries())
      : { ...(options.headers || {}) };
    const relayHeaders = {
      ...baseHeaders,
      "x-relay-target": `${parsed.protocol}//${parsed.host}`,
      "x-relay-path": `${parsed.pathname}${parsed.search}`,
      "x-9router-redirect": options.redirect || "follow",
    };
    // The relay terminates TLS on its own edge, so neither an endpoint CA nor
    // skip-verification can travel with the request. Say so once per host instead
    // of letting a private-CA node fail with an unrelated-looking relay error.
    if (tlsOptions.ca || tlsOptions.insecure) {
      warnRelayTlsOnce(parsed.hostname, Boolean(tlsOptions.insecure));
    }
    return await rawFetch(vercelRelayUrl, { ...options, headers: relayHeaders });
  }

  const envProxyUrl = connectionProxyUrl || explicitDirect ? null : normalizeProxyUrl(getEnvProxyUrl(targetUrl));
  const proxyUrl = connectionProxyUrl || envProxyUrl;
  const forceFreshSocket = proxyOptions?.forceFreshSocket === true || options?.forceFreshSocket === true;

  // Protocol adapters that own their transport (wreq-js TLS impersonation)
  // cannot use an undici dispatcher: they must drive the proxy themselves.
  // Only adapters that declare `proxyCapable` opt in — any other adapter
  // ignores the proxy URL and would leave over the direct interface, so they
  // keep the undici path below.
  if (proxyUrl && options?.directFetch?.proxyCapable === true) {
    try {
      const res = await options.directFetch(url, { ...options, proxyUrl, ...(forceFreshSocket ? { forceFreshSocket } : {}) }, proxyUrl);
      // Reported only after the adapter that holds the tunnel returned.
      const via = res?.headers?.get?.("x-9r-proxy-via");
      dbg("PROXY", `PROXY ROUTING VERIFIED | ${safeTargetHost(targetUrl)} | transport=adapter | proxy=${via || safeProxyHost(proxyUrl)} | status=${res?.status}`);
      return res;
    } catch (err) {
      if (proxyOptions?.strictProxy === true) {
        throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${err.message}`);
      }
      throw err;
    }
  }

  // MITM DNS bypass: for known MITM-intercepted hosts, resolve real IP to avoid DNS spoof
  if (shouldBypassMitmDns(targetUrl)) {
    if (proxyUrl) {
      // Proxy resolves DNS externally (not affected by /etc/hosts) — use proxy directly
      try {
        return await fetchWithTlsFallback(url, options, proxyUrl, forceFreshSocket, tlsOptions);
      } catch (proxyError) {
        if (proxyOptions?.strictProxy === true) {
          throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${proxyError.message}`);
        }
        console.warn(`[ProxyFetch] Proxy failed, falling back to direct bypass: ${proxyError.message}`);
      }
    }
    // No proxy — manually resolve real IP to bypass DNS spoof
    try {
      const parsedUrl = new URL(targetUrl);
      const realIP = await resolveRealIP(parsedUrl.hostname);
      if (realIP) return await createBypassRequest(parsedUrl, realIP, options);
    } catch (error) {
      if (isAbortError(error)) throw error;
      console.warn(`[ProxyFetch] MITM bypass failed: ${error.message}`);
    }
  }

  if (proxyUrl) {
    try {
      return await fetchWithTlsFallback(url, options, proxyUrl, forceFreshSocket, tlsOptions);
    } catch (proxyError) {
      // If strictProxy is enabled, fail hard instead of falling back to direct
      if (proxyOptions?.strictProxy === true) {
        throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${proxyError.message}`);
      }
      console.warn(`[ProxyFetch] Proxy failed, falling back to direct: ${proxyError.message}`);
      return fetchWithTlsFallback(url, options, null, forceFreshSocket, tlsOptions);
    }
  }

  // Strict mode means "never leave over the direct IP". Reaching here with a
  // proxy configured but unresolved is exactly that case — an inactive or
  // empty pool, or every proxy removed — so refuse instead of silently
  // exposing the real address (#4333). The catch blocks above only cover a
  // proxy that was actually tried.
  //
  // Gate on a proxy being *intended*: callers like the Qoder executor set
  // strictProxy to mean "do not replay this request directly if the proxy
  // fails" (a replayed COSY signature returns 403), not "a proxy is required".
  // With nothing configured they must keep working.
  const proxyIntended = proxyOptions?.proxyPoolId
    || proxyOptions?.enabled === true
    || proxyOptions?.connectionProxyEnabled === true
    || !!normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
  if (!explicitDirect && proxyOptions?.strictProxy === true && proxyIntended) {
    throw new Error("[ProxyFetch] Proxy required but none resolved (strictProxy=true)");
  }

  // got-scraping disabled — use native fetch directly
  // (Re-enable per-host by wrapping with tryGotScrapingFetch when needed)
  return fetchWithTlsFallback(url, options, null, forceFreshSocket, tlsOptions);
}

/**
 * Patched global fetch with env-proxy support and MITM DNS bypass
 */
async function patchedFetch(url, options = {}) {
  return proxyAwareFetch(url, options, null);
}

// Idempotency guard — only patch once to avoid wrapping multiple times
if (globalThis.fetch !== patchedFetch) {
  globalThis.fetch = patchedFetch;
}

export default patchedFetch;
