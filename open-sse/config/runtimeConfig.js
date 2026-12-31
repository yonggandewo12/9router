// HTTP status codes
export const HTTP_STATUS = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PAYMENT_REQUIRED: 402,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  NOT_ACCEPTABLE: 406,
  REQUEST_TIMEOUT: 408,
  RATE_LIMITED: 429,
  // nginx's "client closed request": our marker for a turn the caller hung up on,
  // which must not be filed as a provider failure.
  CLIENT_CLOSED_REQUEST: 499,
  SERVER_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
  GATEWAY_TIMEOUT: 504
};

// Re-export error config (backward compat)
export { ERROR_TYPES, DEFAULT_ERROR_MESSAGES, BACKOFF_CONFIG, COOLDOWN_MS } from "./errorConfig.js";

// Cache TTLs (seconds)
export const CACHE_TTL = {
  userInfo: 300,    // 5 minutes
  modelAlias: 3600  // 1 hour
};

// Bound capture independently from client-supplied native history.
const REPLAY_FRAME_CHARS = 2 * 1024 * 1024;
export const THINKING_LIMITS = {
  frameChars: REPLAY_FRAME_CHARS,
  streamChars: 4 * REPLAY_FRAME_CHARS,
  nativeChars: 32 * 1024 * 1024,
  items: 256,
  entryBytes: 3 * 1024 * 1024,
  ttlMs: 7 * 24 * 60 * 60 * 1000,
  cleanupMs: 60 * 60 * 1000,
  maxRows: 30_000,
  maxBytes: 128 * 1024 * 1024,
  maxSqlJsBytes: 4 * 1024 * 1024,
};

// Memory management config
export const MEMORY_CONFIG = {
  sessionTtlMs: 2 * 60 * 60 * 1000,
  sessionCleanupIntervalMs: 30 * 60 * 1000,
  dnsCacheTtlMs: 5 * 60 * 1000,
  dnsCacheMaxSize: 128,
  dnsResolveTimeoutMs: 2000,
  // 20 was sized for (proxy × insecure × fresh). The cache key now also carries a
  // per-endpoint CA hash, so a deployment with N CA-configured nodes needs N slots:
  // below the working set, round-robin traffic evicts every entry on every pass and
  // each request pays a fresh TCP+TLS handshake (measured 88% miss at 21–25 CAs).
  // Agents connect lazily and their idle sockets close at keepAliveTimeout, so 64
  // slots cost nothing when unused.
  proxyDispatchersMaxSize: 64,
  // Resolved TLS curve sets are memoised per hostname so the universal fetch
  // path pays one Map lookup instead of re-deriving the host policy per request.
  curveHostCacheMaxSize: 256,
};

// After both TLS curve sets were refused by one host, stop paying the extra
// handshake for a while: the endpoint is unreachable with either set.
export const TLS_CURVE_ALTERNATE_COOLDOWN_MS = envMs("TLS_CURVE_ALTERNATE_COOLDOWN_MS", 60 * 1000);

// A curve set learned from one refused handshake is not permanent: a transient
// alert must not disable the host policy it overrode (for api.anthropic.com that
// policy is the DPI workaround, and its own failure mode is a TCP reset, which
// never triggers another alternation). After this TTL the host policy applies
// again and a genuinely needed override is re-learned at the cost of one
// handshake.
export const TLS_CURVE_LEARNED_TTL_MS = envMs("TLS_CURVE_LEARNED_TTL_MS", 10 * 60 * 1000);

// Parse a positive integer env override, falling back to a default.
function envMs(name, def) {
  const raw = process.env[name];
  if (raw == null || raw === "") return def;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}

function envUrl(name, def) {
  const raw = process.env[name]?.trim();
  return raw || def;
}

// SearXNG endpoint used by the unauthenticated web-search provider.
// Configure this for a separate Docker service or remote SearXNG instance.
export const SEARXNG_URL = envUrl("SEARXNG_URL", "http://localhost:8888/search");

// Inter-chunk stall timeout (once tokens are flowing). Generous headroom so
// slow reasoning models aren't aborted mid-stream. Env: STREAM_STALL_TIMEOUT_MS.
export const STREAM_STALL_TIMEOUT_MS = envMs("STREAM_STALL_TIMEOUT_MS", 360 * 1000);

// Idle deadline for Responses SSE buffered into a non-streaming reply.
export const RESPONSES_JSON_IDLE_TIMEOUT_MS = envMs("RESPONSES_JSON_IDLE_TIMEOUT_MS", 120 * 1000);

// Time-to-first-token timeout (prompt prefill). Env: STREAM_FIRST_CHUNK_TIMEOUT_MS.
export const STREAM_FIRST_CHUNK_TIMEOUT_MS = envMs("STREAM_FIRST_CHUNK_TIMEOUT_MS", 200 * 1000);

// Combo empty-content failover: how long a 2xx stream may be held while waiting for its first
// content-bearing frame before committing to that model (fail-open on expiry).
// Env: EMPTY_PEEK_DEADLINE_MS.
export const EMPTY_PEEK_DEADLINE_MS = envMs("EMPTY_PEEK_DEADLINE_MS", 45 * 1000);

// Ceiling for the user-authored custom system prompt. The text is appended to the
// system prompt of EVERY request the proxy sends, so an unbounded value bills,
// slows and can even get rejected by the upstream — across every API-key tenant.
// Env: CUSTOM_PROMPT_MAX_CHARS.
export const CUSTOM_PROMPT_MAX_CHARS = envMs("CUSTOM_PROMPT_MAX_CHARS", 20000);

// Fetch connect timeout: abort if upstream doesn't return response headers within this duration
export const FETCH_CONNECT_TIMEOUT_MS = envMs("FETCH_CONNECT_TIMEOUT_MS", 60 * 1000);

// Maximum bytes accepted when downloading provider-returned media URLs.
export const MEDIA_DOWNLOAD_MAX_BYTES = envMs("MEDIA_DOWNLOAD_MAX_BYTES", 20 * 1024 * 1024);

// MiniMax Code gateways can delay headers until generation has finished.
export const MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS = envMs(
  "MINIMAX_CODE_RESPONSE_HEADERS_TIMEOUT_MS",
  FETCH_CONNECT_TIMEOUT_MS
);

// AssemblyAI upload/submit/poll share one end-to-end deadline.
export const ASSEMBLYAI_TIMEOUT_MS = envMs("ASSEMBLYAI_TIMEOUT_MS", 120_000);
export const ASSEMBLYAI_POLL_INTERVAL_MS = envMs("ASSEMBLYAI_POLL_INTERVAL_MS", 2_000);

// Local-device TTS renders through short-lived OS subprocesses.
export const LOCAL_TTS_TIMEOUT_MS = envMs("LOCAL_TTS_TIMEOUT_MS", 120_000);

// How long an idle pooled socket to an upstream may be kept for reuse.
// undici honours an advertised `Keep-Alive: timeout=` from the upstream and only
// falls back to its own 4s default when the upstream says nothing — and none of
// the 11 gateways this install talks to says anything. So every turn-to-turn gap
// (always >4s in an agent session) re-did DNS+TCP+TLS: measured 67ms reused vs
// 121-136ms re-handshaked on tencent, 186-225ms vs 593-601ms on anthropic.
// Raising it does not risk writing into a socket the upstream already closed —
// undici reaps on the close event (400 POSTs straddling a 250ms server-side idle
// timeout: 0 failures, and 0 failures reusing live gateways after 20/40/55s idle).
// Boundary: an upstream that advertises a SHORTER timeout still wins, because it
// is telling us when it will hang up (advertised timeout=5 → re-handshake at a 6s
// gap; timeout=15 → reused). Providers that advertise <~8s get no benefit here.
export const UPSTREAM_KEEPALIVE_TIMEOUT_MS = envMs("UPSTREAM_KEEPALIVE_TIMEOUT_MS", 60 * 1000);

// Ceiling for the above when an upstream advertises its own `Keep-Alive: timeout`.
export const UPSTREAM_KEEPALIVE_MAX_MS = envMs("UPSTREAM_KEEPALIVE_MAX_MS", 600 * 1000);

// OpenCode CLI transport. `opencode run --format json` emits a text part only once it
// completes, so stdout is silent for the whole generation — idleMs is therefore a
// STARTUP grace (spawn → first byte, normally step_start), not an inter-chunk stall
// timeout, and totalMs is the only ceiling on a long/reasoning turn. totalMs stays
// under chatCore's STREAM_STALL_TIMEOUT_MS (360s) so the CLI's own timeout surfaces first.
// heartbeatMs is how often the SSE stream says "still working" while the CLI is silent
// (an SSE comment, ignored by spec-compliant clients) so proxies and clients do not
// read a batch turn as a hung connection. 0 disables it.
export const OPENCODE_CLI_CONFIG = {
  idleMs: envMs("OPENCODE_CLI_IDLE_TIMEOUT_MS", 180 * 1000),
  totalMs: envMs("OPENCODE_CLI_TOTAL_TIMEOUT_MS", 5 * 60 * 1000),
  versionProbeMs: envMs("OPENCODE_CLI_PROBE_TIMEOUT_MS", 8 * 1000),
  killGraceMs: envMs("OPENCODE_CLI_KILL_GRACE_MS", 2 * 1000),
  availabilityTtlMs: envMs("OPENCODE_CLI_PROBE_TTL_MS", 10 * 60 * 1000),
  heartbeatMs: envMs("OPENCODE_CLI_HEARTBEAT_MS", 15 * 1000),
  // How long to hold the (already-committed-to-200) response before the turn's first
  // frame decides. The free-tier gate answers in 1.2–1.5s (live-measured), so a short
  // peek turns a rejection into a real 4xx that the combo can fall back on and the
  // ledger can record, instead of an HTTP 200 carrying an error frame. Successful
  // turns are unaffected in substance: their first frame is the completed part, which
  // arrives later than this window anyway, so the answer still streams out at the same
  // time — only the response headers move back by peekMs. 0 disables the peek.
  peekMs: envMs("OPENCODE_CLI_PEEK_MS", 2500),
};

// Ceiling for the pre-first-frame SSE peek that looks for provider error
// envelopes. Only comment/heartbeat lines can accumulate here (a data line ends
// the peek), so exceeding it means upstream keeps emitting a heartbeat stream —
// stop scanning and let the normal pump take over instead of buffering forever.
export const SSE_PEEK_BUFFER_LIMIT = envMs("SSE_PEEK_BUFFER_LIMIT", 256 * 1024);

// Single accessor for the idle-socket policy above, so every dispatcher we build
// (direct, proxy, fresh-retry) reads the same pair. Upstream 963787f7 caps both at
// 4s because some edges (NVIDIA NIM, Cloudflare, AWS Global Accelerator) drop idle
// sockets WITHOUT a TCP RST, which undici cannot reap. This fork keeps the measured
// 60s/600s pair — the reuse win is 50-400ms per turn on its gateways — and takes
// upstream's recovery net instead: isStaleSocketError + the fresh-socket replay
// below, and BaseExecutor's forceFreshSocket retry after a connect timeout or 502.
// Residual cost on a silent-drop edge is one connect-timeout wait before that retry;
// set UPSTREAM_KEEPALIVE_TIMEOUT_MS=4000 to get upstream's behaviour verbatim.
// Idle TTL for the Claude Code TLS transport pool (api.anthropic.com). Env: CLAUDE_TLS_POOL_IDLE_TIMEOUT_MS.
export const CLAUDE_TLS_POOL_IDLE_TIMEOUT_MS = envMs("CLAUDE_TLS_POOL_IDLE_TIMEOUT_MS", 90 * 1000);

export function resolveKeepAliveTimeouts() {
  return {
    keepAliveTimeout: UPSTREAM_KEEPALIVE_TIMEOUT_MS,
    keepAliveMaxTimeout: UPSTREAM_KEEPALIVE_MAX_MS,
  };
}

// No-keep-alive retry dispatcher TTL: guarantees a fresh TCP/TLS connection after a
// poisoned pooled socket or a connect timeout.
export const FRESH_RETRY_KEEPALIVE_TIMEOUT_MS = 1;

// Escape hatch: FETCH_FRESH_RETRY=off disables the transport-level replay, leaving only the
// executor's own retry path (which still forces a fresh socket). Defaults to on.
export function isFreshSocketReplayEnabled() {
  const raw = String(process.env.FETCH_FRESH_RETRY ?? "").trim().toLowerCase();
  return !(raw === "off" || raw === "0" || raw === "false" || raw === "no");
}

// Dead keep-alive sockets surface as these codes/substrings; DNS, connect-refused and TLS
// failures are excluded so a real unreachable host is never mistaken for a stale socket.
export const UPSTREAM_ERROR_BODY_MAX_BYTES = 64 * 1024;
export const STALE_SOCKET_ERROR_CODES = new Set([
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_HEADERS_TIMEOUT",
]);

export const NON_STALE_SOCKET_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_INVALID_ARG",
]);

// Deliberately excludes a bare "fetch failed": with no error code the upstream may already
// hold the request, and replaying it would send (and bill) the same completion twice.
export const STALE_SOCKET_ERROR_SUBSTRINGS = [
  "other side closed",
  "socket hang up",
];

// Gemini native TTS fetch timeout: abort if Google does not return response headers in time.
export const GEMINI_NATIVE_TTS_FETCH_TIMEOUT_MS = envMs("GEMINI_NATIVE_TTS_FETCH_TIMEOUT_MS", 45 * 1000);

// Default token limits
export const DEFAULT_MAX_TOKENS = 64000;
export const DEFAULT_MIN_TOKENS = 32000;

export const TOKEN_SAVER_HEADER = "x-9router-token-saver";

// Retry config for 429 responses (legacy - kept for backward compatibility)
export const RETRY_CONFIG = {
  maxAttempts: 2,
  delayMs: 2000
};

// Default retry config by status code: { attempts, delayMs }
// Backward compat: if value is a number, treated as attempts with RETRY_CONFIG.delayMs
export const DEFAULT_RETRY_CONFIG = {
  429: { attempts: 0, delayMs: 0 },
  502: { attempts: 3, delayMs: 3000 },
  503: { attempts: 3, delayMs: 2000 },
  504: { attempts: 2, delayMs: 3000 }
};

// Normalize a retry entry to { attempts, delayMs }
export function resolveRetryEntry(entry) {
  if (entry == null) return { attempts: 0, delayMs: RETRY_CONFIG.delayMs };
  if (typeof entry === "number") return { attempts: entry, delayMs: RETRY_CONFIG.delayMs };
  return {
    attempts: entry.attempts || 0,
    delayMs: entry.delayMs != null ? entry.delayMs : RETRY_CONFIG.delayMs
  };
}

// Ceiling for exponential backoff so a long attempt chain can't park a request.
const RETRY_BACKOFF_CAP_MS = 30000;

/**
 * Exponential backoff with full jitter (AWS style): a uniform delay in
 * [0, min(cap, delayMs * 2^(attempt-1))].
 *
 * Without jitter every router instance that hit the same 503 woke on the same
 * timer, so one provider blip turned into a synchronized retry storm. A
 * configured delayMs of 0 stays 0, keeping instant-retry tests deterministic.
 */
export function jitteredRetryDelayMs(delayMs, attempt) {
  if (!(delayMs > 0)) return 0;
  const ceiling = Math.min(RETRY_BACKOFF_CAP_MS, delayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(Math.random() * ceiling);
}

// Requests containing these texts will bypass provider
export const SKIP_PATTERNS = [
  "Please write a 5-10 word title for the following conversation:"
];
