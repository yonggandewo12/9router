/**
 * `9router xai video` — generate a Grok Imagine video through the local
 * 9router gateway and save the result as an MP4 file.
 *
 * Flow: POST /v1/videos/generations → poll GET /v1/videos/{request_id}
 * until done/failed/timeout → download video.url → atomic rename.
 *
 * No OAuth tokens or Authorization headers are ever printed.
 */

const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");

const DEFAULT_PORT = 20128;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_MODEL = "xai/grok-imagine-video";
const DEFAULT_TIMEOUT_SEC = 600;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const MAX_JSON_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

function configuredByteLimit(name, fallback) {
  const match = String(process.env[name] || "").trim().match(/^(\d+)\s*(b|kb|mb|gb)?$/i);
  if (!match) return fallback;
  const units = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
  const value = Number(match[1]) * units[(match[2] || "b").toLowerCase()];
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function abortReason(signal, fallback = "aborted") {
  const reason = signal?.reason;
  return reason instanceof Error ? reason : new Error(fallback);
}

const TERMINAL_STATUSES = new Set(["done", "failed", "completed", "error", "expired", "cancelled"]);
const FAILED_STATUSES = new Set(["failed", "error", "expired", "cancelled"]);

const HELP = `
Usage: 9router xai video --prompt "..." [options]

Generate a Grok Imagine video via your local 9router gateway
(requires a connected xAI account — Grok Build OAuth or API key).

Options:
  --prompt <text>         Video description (required)
  --output <file>         Output MP4 path (default: video.mp4)
  --model <id>            Model (default: ${DEFAULT_MODEL})
  --duration <seconds>    Video duration
  --aspect-ratio <ratio>  e.g. 16:9, 9:16, 1:1
  --resolution <res>      480p | 720p | 1080p
  --image <path-or-url>   Image input for image-to-video
  --timeout <seconds>     Max wait for the job (default: ${DEFAULT_TIMEOUT_SEC})
  --port <port>           Gateway port (default: ${DEFAULT_PORT})
  --host <host>           Gateway host (default: ${DEFAULT_HOST})
  --api-key <key>         9router API key (or env NINE_ROUTER_API_KEY)
  -h, --help              Show this help
`;

function sanitizeText(text) {
  return String(text ?? "").replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]");
}

function parseArgs(argv) {
  const opts = {
    model: DEFAULT_MODEL,
    output: "video.mp4",
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
    apiKey: process.env.NINE_ROUTER_API_KEY || null,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--prompt") opts.prompt = next();
    else if (a === "--output" || a === "-o") opts.output = next();
    else if (a === "--model") opts.model = next();
    else if (a === "--duration") opts.duration = parseInt(next(), 10);
    else if (a === "--aspect-ratio") opts.aspectRatio = next();
    else if (a === "--resolution") opts.resolution = next();
    else if (a === "--image") opts.image = next();
    else if (a === "--timeout") opts.timeoutSec = parseInt(next(), 10) || DEFAULT_TIMEOUT_SEC;
    else if (a === "--port" || a === "-p") opts.port = parseInt(next(), 10) || DEFAULT_PORT;
    else if (a === "--host" || a === "-H") opts.host = next() || DEFAULT_HOST;
    else if (a === "--api-key") opts.apiKey = next();
    else if (a === "--poll-interval-ms") opts.pollIntervalMs = parseInt(next(), 10) || DEFAULT_POLL_INTERVAL_MS;
    else if (a === "-h" || a === "--help") opts.help = true;
    else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

/** Local file path → base64 data URL; URLs pass through untouched. */
function imageInputToUrl(input) {
  if (/^(https?:|data:)/i.test(input)) return input;
  const buf = fs.readFileSync(input);
  const ext = path.extname(input).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  return `data:${mime};base64,${buf.toString("base64")}`;
}

function readBoundedJsonResponse(res, req) {
  return new Promise((resolve, reject) => {
    let data = "";
    let bytes = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      res.destroy();
      req.destroy();
      reject(err);
    };
    res.on("data", (chunk) => {
      if (settled) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_JSON_RESPONSE_BYTES) {
        fail(new Error(`Gateway JSON response body exceeds the ${MAX_JSON_RESPONSE_BYTES}-byte limit`));
        return;
      }
      data += chunk;
    });
    res.once("end", () => {
      if (settled) return;
      settled = true;
      let parsed = null;
      try { parsed = data ? JSON.parse(data) : null; } catch { /* keep raw */ }
      resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: data });
    });
    res.once("error", fail);
    res.once("aborted", () => fail(new Error("Gateway response was interrupted")));
  });
}

/** Minimal JSON request against the local gateway. Returns { status, headers, body }. */
function gatewayRequest({ host, port, apiKey, method, reqPath, body, signal }) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const headers = { Accept: "application/json" };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const req = http.request({ hostname: host, port, path: reqPath, method, headers, signal }, (res) => {
      readBoundedJsonResponse(res, req).then(resolve, reject);
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(abortReason(signal));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });

/**
 * Poll GET /v1/videos/{id} until a terminal status or deadline.
 * @returns {Promise<object>} final poll body (status done) — throws on failed/timeout.
 */
async function pollUntilDone({ host, port, apiKey, requestId, connectionId, timeoutSec, pollIntervalMs, signal, onProgress }) {
  const deadline = Date.now() + timeoutSec * 1000;
  while (true) {
    if (signal?.aborted) throw abortReason(signal);
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutSec}s waiting for video job ${requestId}`);
    }

    const res = await gatewayRequestWithConnection({ host, port, apiKey, requestId, connectionId, signal });
    if (res.status === 200 && res.body) {
      const status = String(res.body.status || "").toLowerCase();
      onProgress?.(status || "pending", res.body.progress);
      if (FAILED_STATUSES.has(status)) {
        const msg = res.body.error?.message || res.body.error || "video generation failed";
        throw new Error(`Job ${requestId} failed: ${sanitizeText(typeof msg === "string" ? msg : JSON.stringify(msg))}`);
      }
      if (TERMINAL_STATUSES.has(status)) return res.body;
    } else if (res.status >= 400 && res.status !== 429 && res.status !== 503) {
      throw new Error(`Polling failed (HTTP ${res.status}): ${sanitizeText(res.raw?.slice(0, 300))}`);
    }
    await sleep(pollIntervalMs, signal);
  }
}

function gatewayRequestWithConnection({ host, port, apiKey, requestId, connectionId, signal }) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: "application/json" };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    if (connectionId) headers["x-connection-id"] = connectionId;
    const req = http.request(
      { hostname: host, port, path: `/v1/videos/${encodeURIComponent(requestId)}`, method: "GET", headers, signal },
      (res) => readBoundedJsonResponse(res, req).then(resolve, reject)
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * Download a URL to `outputPath` via a `.part` temp file with atomic rename.
 * The temp file is removed on any failure.
 */
async function downloadToFile(url, outputPath, { signal } = {}) {
  const partPath = `${outputPath}.part`;
  const maxBytes = configuredByteLimit("NINEROUTER_XAI_VIDEO_MAX_DOWNLOAD_BYTES", DEFAULT_MAX_DOWNLOAD_BYTES);
  await new Promise((resolve, reject) => {
    let settled = false;
    let out = null;
    let activeRequest = null;
    const cleanupAndReject = (err) => {
      if (settled) return;
      settled = true;
      try { activeRequest?.destroy(); } catch {}
      if (out) out.destroy();
      const done = () => {
        try { fs.unlinkSync(partPath); } catch { /* not created yet */ }
        reject(err);
      };
      if (out && !out.closed) out.once("close", done);
      else done();
    };
    const get = (target, redirectsLeft) => {
      if (signal?.aborted) return cleanupAndReject(abortReason(signal));
      const mod = target.startsWith("https:") ? https : http;
      const req = mod.get(target, { signal }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          return get(new URL(res.headers.location, target).toString(), redirectsLeft - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return cleanupAndReject(new Error(`Download failed: HTTP ${res.statusCode}`));
        }
        const declaredLength = Number(res.headers["content-length"] || 0);
        if (Number.isSafeInteger(declaredLength) && declaredLength > maxBytes) {
          res.resume();
          return cleanupAndReject(new Error(`Download exceeds the ${maxBytes}-byte size limit`));
        }
        out = fs.createWriteStream(partPath);
        activeRequest = req;
        let received = 0;
        res.on("data", (chunk) => {
          if (settled) return;
          received += chunk.length;
          if (received > maxBytes) {
            cleanupAndReject(new Error(`Download exceeds the ${maxBytes}-byte size limit`));
          }
        });
        res.pipe(out);
        out.once("finish", () => out.close((err) => {
          if (err) cleanupAndReject(err);
          else { settled = true; resolve(); }
        }));
        out.once("error", cleanupAndReject);
        res.once("error", cleanupAndReject);
        res.once("aborted", () => cleanupAndReject(new Error("Download was interrupted")));
      });
      activeRequest = req;
      req.once("error", cleanupAndReject);
    };
    get(url, 5);
  });
  try {
    fs.renameSync(partPath, outputPath);
  } catch (err) {
    try { fs.unlinkSync(partPath); } catch { /* already absent */ }
    throw err;
  }
}

async function run(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`❌ ${err.message}`);
    console.log(HELP);
    return 1;
  }
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (!opts.prompt) {
    console.error("❌ --prompt is required");
    console.log(HELP);
    return 1;
  }

  const controller = new AbortController();
  const timeoutMs = opts.timeoutSec * 1000;
  const deadlineTimer = setTimeout(() => {
    controller.abort(new Error(`Timed out after ${opts.timeoutSec}s for video job`));
  }, timeoutMs);
  const partPath = `${opts.output}.part`;
  let interrupted = false;
  const onSigint = () => {
    interrupted = true;
    controller.abort(new Error("Cancelled"));
  };
  process.on("SIGINT", onSigint);

  try {
    const body = { model: opts.model, prompt: opts.prompt };
    if (opts.duration) body.duration = opts.duration;
    if (opts.aspectRatio) body.aspect_ratio = opts.aspectRatio;
    if (opts.resolution) body.resolution = opts.resolution;
    if (opts.image) body.image = { url: imageInputToUrl(opts.image) };

    console.log(`🎬 Requesting video (${opts.model})…`);
    const create = await gatewayRequest({
      host: opts.host, port: opts.port, apiKey: opts.apiKey,
      method: "POST", reqPath: "/v1/videos/generations", body, signal: controller.signal,
    });

    if (create.status !== 200 || !create.body?.request_id) {
      const detail = create.body?.error?.message || create.body?.error || create.raw || `HTTP ${create.status}`;
      console.error(`❌ Create failed: ${sanitizeText(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 500)}`);
      if (create.status === 400 && /No credentials/i.test(String(detail))) {
        console.error("   Connect an xAI account first: dashboard → Providers → xAI (Grok).");
      }
      return 1;
    }

    const requestId = create.body.request_id;
    const connectionId = create.headers["x-9router-connection-id"] || null;
    console.log(`📋 Job accepted: ${requestId}`);

    let lastLine = "";
    const result = await pollUntilDone({
      host: opts.host, port: opts.port, apiKey: opts.apiKey,
      requestId, connectionId,
      timeoutSec: opts.timeoutSec, pollIntervalMs: opts.pollIntervalMs,
      signal: controller.signal,
      onProgress: (status, progress) => {
        const line = `⏳ ${status}${Number.isFinite(progress) ? ` ${progress}%` : ""}`;
        if (line !== lastLine) {
          lastLine = line;
          if (process.stdout.isTTY) process.stdout.write(`\r\x1b[K${line}`);
          else console.log(line);
        }
      },
    });
    if (process.stdout.isTTY) process.stdout.write("\n");

    const videoUrl = result.video?.url || result.video?.file_output?.public_url;
    if (!videoUrl) {
      console.error("❌ Job finished but no video URL was returned");
      return 1;
    }

    console.log("⬇️  Downloading…");
    await downloadToFile(videoUrl, opts.output, { signal: controller.signal });
    console.log(`✅ Saved ${opts.output}`);
    return 0;
  } catch (err) {
    if (process.stdout.isTTY) process.stdout.write("\n");
    const error = controller.signal.aborted ? abortReason(controller.signal, err?.message) : err;
    console.error(`❌ ${sanitizeText(error?.message || String(error))}`);
    return interrupted ? 130 : 1;
  } finally {
    clearTimeout(deadlineTimer);
    process.removeListener("SIGINT", onSigint);
  }
}

module.exports = { run, parseArgs, pollUntilDone, downloadToFile, imageInputToUrl, sanitizeText };
