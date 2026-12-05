// Trust assembly for per-endpoint TLS policies.
//
// A compatible node can carry a private CA (`tlsCa`) or ask to skip
// verification (`tlsInsecure`) for its own endpoint. Every transport that has to
// honour that policy builds its connect options here so the semantics cannot
// drift between undici agents, proxy `requestTls`, Bun's `tls` option and the
// DNS-pinned SSRF transport.
//
// Why this is a separate module:
//   - proxyFetch.js patches globalThis.fetch on import, and the SSRF guard must
//     not trigger that as a side effect of asking for TLS options.
//   - Node's `ca` option REPLACES the whole trust store, it does not extend it.
//     Verified on Node v25 with a real handshake: passing a single private CA
//     makes a public-CA host fail with UNABLE_TO_GET_ISSUER_CERT_LOCALLY, and it
//     also silently drops NODE_EXTRA_CA_CERTS. A per-endpoint CA therefore has
//     to be appended to the platform roots plus that env-provided bundle;
//     otherwise "trust my internal gateway" also means "distrust everything else".
//     (Bun's `tls.ca` is already additive, so the same array works on both.)

import { readFileSync } from "node:fs";
import { rootCertificates } from "node:tls";

// Any certificate block a trust store accepts: CERTIFICATE, X509 CERTIFICATE,
// TRUSTED CERTIFICATE. Kept identical to the dashboard parser so a file the
// client accepts is never rejected by the server.
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*CERTIFICATE-----[\s\S]*?-----END [A-Z0-9 ]*CERTIFICATE-----/g;

/**
 * Normalize a PEM pasted from any OS: strip a UTF-8 BOM (Windows Notepad),
 * undo literal "\n"/"\r\n" escapes (JSON clients), collapse CRLF/CR to LF.
 * Returns null for "nothing usable" so callers can distinguish "unset".
 */
export function normalizeCaPem(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const normalized = raw
    .replace(/^\uFEFF/, "")
    .replace(/\\r\\n|\\n/g, "\n")
    .replace(/\r\n?/g, "\n")
    .trim();
  return normalized || null;
}

let extraCaBundle;

/** Certificates from NODE_EXTRA_CA_CERTS — explicit `ca` would otherwise lose them. */
function readExtraCaCerts() {
  if (extraCaBundle) return extraCaBundle;
  const file = process.env.NODE_EXTRA_CA_CERTS;
  if (!file) return (extraCaBundle = []);
  try {
    extraCaBundle = (readFileSync(file, "utf8").match(PEM_BLOCK) || []).map((block) => block.trim());
  } catch (error) {
    console.warn(`[TlsTrust] NODE_EXTRA_CA_CERTS unreadable (${error.code || error.message}), ignoring it`);
    extraCaBundle = [];
  }
  return extraCaBundle;
}

/**
 * Full trust set for a request that carries a private CA: system roots
 * + NODE_EXTRA_CA_CERTS + the endpoint CA. Chain and hostname verification stay
 * on. Returns null when no CA is configured so the caller keeps Node's defaults.
 */
export function buildCaBundle(pem) {
  const normalized = normalizeCaPem(pem);
  if (!normalized) return null;
  return [...rootCertificates, ...readExtraCaCerts(), normalized];
}

/**
 * TLS-level connect options for one policy. Skip-verification wins outright and
 * the CA is left out: an unverifiable endpoint has nothing to check a CA against,
 * and shipping both options only hides which one took effect.
 */
export function buildTlsConnectOptions(tls = null) {
  if (!tls) return {};
  if (tls.insecure === true) return { rejectUnauthorized: false };
  const bundle = buildCaBundle(tls.ca);
  return bundle ? { ca: bundle } : {};
}

/** Read the policy off a resolved proxyOptions object (the shape every lane carries). */
export function tlsPolicyFromProxyOptions(proxyOptions) {
  return {
    ca: normalizeCaPem(proxyOptions?.tlsCa),
    insecure: proxyOptions?.tlsInsecure === true,
  };
}
