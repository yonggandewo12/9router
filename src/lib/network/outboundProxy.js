function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

const ALLOWED_PROXY_SCHEMES = ["http:", "https:", "socks5:", "socks4:", "socks5h:", "socks4a:"];

function validateProxyUrl(url) {
  if (!url) return null;
  if (/[\n\r`$]/.test(url)) return null;
  try {
    const parsed = new URL(url);
    if (!ALLOWED_PROXY_SCHEMES.includes(parsed.protocol)) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

// POSIX environments are case-sensitive and the ecosystem reads both spellings
// (curl/wget/npm use lowercase, undici/Go prefer uppercase), so both are written
// and cleared. Deletions are paired with a restore: the managed proxy temporarily
// takes the names over, and turning it off must give the user's own values back.
const PROXY_ENV_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
const PREV_ENV_KEY = "NINE_ROUTER_PROXY_PREV";

function envKeysFor(name) {
  return [name, name.toLowerCase()];
}

function snapshotProxyEnv() {
  const snapshot = {};
  for (const name of PROXY_ENV_NAMES) {
    for (const key of envKeysFor(name)) {
      snapshot[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : null;
    }
  }
  return snapshot;
}

function readSnapshot() {
  try {
    const parsed = JSON.parse(process.env[PREV_ENV_KEY] || "null");
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function restoreProxyEnv(names) {
  const snapshot = readSnapshot();
  for (const name of names) {
    for (const key of envKeysFor(name)) {
      const previous = snapshot && Object.prototype.hasOwnProperty.call(snapshot, key) ? snapshot[key] : null;
      if (previous === null || previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
}

function setProxyEnv(name, value) {
  for (const key of envKeysFor(name)) {
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
}

export function applyOutboundProxyEnv(
  { outboundProxyEnabled, outboundProxyUrl, outboundNoProxy } = {}
) {
  if (typeof process === "undefined" || !process.env) return;
  const enabled = Boolean(outboundProxyEnabled);
  const proxyUrl = normalizeString(outboundProxyUrl);
  const noProxy = normalizeString(outboundNoProxy);
  const validated = proxyUrl ? validateProxyUrl(proxyUrl) : null;
  const wasManaged = process.env.NINE_ROUTER_PROXY_MANAGED === "1";

  // Disabled: hand every name back to whoever owned it before we started.
  if (!enabled) {
    if (!wasManaged) return;
    restoreProxyEnv(PROXY_ENV_NAMES);
    delete process.env[PREV_ENV_KEY];
    delete process.env.NINE_ROUTER_PROXY_MANAGED;
    delete process.env.NINE_ROUTER_PROXY_URL;
    delete process.env.NINE_ROUTER_NO_PROXY;
    return;
  }

  // First write of this "managed" session: remember the user's own values.
  if (!wasManaged && (validated || noProxy)) {
    process.env[PREV_ENV_KEY] = JSON.stringify(snapshotProxyEnv());
  }

  let managed = false;

  if (validated) {
    setProxyEnv("HTTP_PROXY", validated);
    setProxyEnv("HTTPS_PROXY", validated);
    setProxyEnv("ALL_PROXY", validated);
    process.env.NINE_ROUTER_PROXY_URL = validated;
    managed = true;
  } else if (wasManaged) {
    // Proxy fields were cleared while management stays on: restore the originals.
    restoreProxyEnv(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]);
    delete process.env.NINE_ROUTER_PROXY_URL;
  }

  if (noProxy) {
    setProxyEnv("NO_PROXY", noProxy);
    process.env.NINE_ROUTER_NO_PROXY = noProxy;
    managed = true;
  } else if (wasManaged) {
    restoreProxyEnv(["NO_PROXY"]);
    delete process.env.NINE_ROUTER_NO_PROXY;
  }

  if (managed) {
    process.env.NINE_ROUTER_PROXY_MANAGED = "1";
  } else if (wasManaged) {
    delete process.env.NINE_ROUTER_PROXY_MANAGED;
  }
}
