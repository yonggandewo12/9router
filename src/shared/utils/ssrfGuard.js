// SSRF guard: block internal/private/metadata targets for server-side fetch.
//
// Three layers, each closing a distinct bypass class documented in #3714:
//   1. assertPublicUrl        - synchronous literal-IP/hostname checks (cheap, for
//                                immediate rejection of obviously-bad input at request-build time).
//   2. assertPublicUrlResolved - adds DNS resolution so a hostname that merely
//                                *resolves* to a private/loopback address (e.g. a
//                                nip.io/sslip.io wildcard-DNS domain, or an attacker's
//                                own domain pointed at 127.0.0.1) is also rejected.
//   3. fetchPublic             - wraps fetch() with manual redirect handling so a
//                                validated public URL can't 30x its way to an
//                                internal target without the redirect target being
//                                re-validated through layer 2 first.
//
// Layer 1 alone previously had matching bugs, not just missing coverage: hostname
// checks ran on the raw string without normalizing a trailing dot ("localhost."),
// and the IPv6 check only recognized one textual representation of an IPv4-mapped
// address (dotted "::ffff:a.b.c.d") while Node/WHATWG URL parsing can normalize the
// same address to hex form ("::ffff:7f00:1") — a mismatch, not an oversight.

import dns from "node:dns";
import { Agent } from "undici";
// Relative, not the open-sse/* alias: this file is also imported through plain
// Node (the packaged standalone server), where only relative specifiers resolve.
import { buildTlsConnectOptions, normalizeCaPem } from "../../../open-sse/utils/tlsTrust.js";

const BLOCKED_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"]);
const BLOCKED_SUFFIXES = [".internal", ".local", ".localhost"];

// Parse dotted IPv4 to 32-bit integer, or null if not a valid IPv4 literal.
function ipv4ToInt(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

// Private/reserved IPv4 ranges as [startInt, maskBits].
const BLOCKED_V4_RANGES = [
  [ipv4ToInt("0.0.0.0"), 8],
  [ipv4ToInt("10.0.0.0"), 8],
  [ipv4ToInt("100.64.0.0"), 10], // CGNAT — also used by some cloud metadata proxies
  [ipv4ToInt("127.0.0.0"), 8],
  [ipv4ToInt("169.254.0.0"), 16], // includes 169.254.169.254 cloud metadata
  [ipv4ToInt("172.16.0.0"), 12],
  [ipv4ToInt("192.168.0.0"), 16],
];

function isBlockedIpv4Int(ip) {
  return BLOCKED_V4_RANGES.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (ip & mask) === (base & mask);
  });
}

function isBlockedIpv4(host) {
  const ip = ipv4ToInt(host);
  if (ip === null) return false;
  return isBlockedIpv4Int(ip);
}

function parseHextets(s) {
  if (s === "") return [];
  const segs = s.split(":");
  const out = [];
  for (const seg of segs) {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
    out.push(parseInt(seg, 16));
  }
  return out;
}

// Parse any textual IPv6 representation (including an embedded dotted-IPv4 tail,
// "::" compression in any position, and full/partial forms) into 8 16-bit groups.
// Returns null if the string isn't a valid IPv6 literal. Parsing into groups once
// and reasoning about the numeric value — rather than pattern-matching the source
// string — is what makes this immune to "which textual form did the URL parser
// pick" bugs: "::ffff:127.0.0.1" and "::ffff:7f00:1" produce identical groups.
function parseIPv6ToGroups(rawHost) {
  let host = rawHost.toLowerCase();

  const v4TailMatch = host.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  let v4Groups = null;
  if (v4TailMatch) {
    const v4Int = ipv4ToInt(v4TailMatch[1]);
    if (v4Int === null) return null;
    v4Groups = [(v4Int >>> 16) & 0xffff, v4Int & 0xffff];
    host = host.slice(0, host.length - v4TailMatch[1].length);
    if (host.endsWith("::")) {
      // "::" compression marker itself — leave both colons, the removed IPv4
      // fills the gap it represents.
    } else if (host.endsWith(":")) {
      host = host.slice(0, -1); // was just the "prevgroup:ipv4" separator
    }
  }

  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  let groups;
  if (doubleColonParts.length === 2) {
    const head = parseHextets(doubleColonParts[0]);
    const tail = parseHextets(doubleColonParts[1]);
    if (head === null || tail === null) return null;
    const v4Len = v4Groups ? v4Groups.length : 0;
    const missing = 8 - head.length - tail.length - v4Len;
    if (missing < 0) return null;
    groups = [...head, ...new Array(missing).fill(0), ...tail, ...(v4Groups || [])];
  } else {
    const all = parseHextets(host);
    if (all === null) return null;
    groups = [...all, ...(v4Groups || [])];
  }
  return groups.length === 8 ? groups : null;
}

function isBlockedIpv6Groups(g) {
  const isZero = (n) => g[n] === 0;
  // loopback ::1
  if ([0, 1, 2, 3, 4, 5, 6].every(isZero) && g[7] === 1) return true;
  // unspecified ::
  if (g.every((x) => x === 0)) return true;
  // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // unique local fc00::/7
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // IPv4-mapped ::ffff:0:0/96 (0:0:0:0:0:ffff:a.b.c.d — the 0xffff marker is
  // group index 5) and NAT64 well-known prefix 64:ff9b::/96 — both embed a
  // real IPv4 address in the low 32 bits; check it against the same IPv4
  // blocklist regardless of which prefix wraps it.
  const low32 = ((g[6] << 16) | g[7]) >>> 0;
  if ([0, 1, 2, 3, 4].every(isZero) && g[5] === 0xffff) return isBlockedIpv4Int(low32);
  if (g[0] === 0x0064 && g[1] === 0xff9b && [2, 3, 4, 5].every(isZero)) return isBlockedIpv4Int(low32);
  // IPv4-compatible ::a.b.c.d/96 (deprecated, still parseable) — excludes :: and ::1
  // which already matched above.
  if ([0, 1, 2, 3, 4, 5].every(isZero) && low32 !== 0 && low32 !== 1) return isBlockedIpv4Int(low32);
  return false;
}

function normalizeHost(hostname) {
  // A trailing dot marks an FQDN and is semantically insignificant
  // ("localhost." and "localhost" are the same host) but was being compared
  // as a literal character, letting it slip past every string-based check.
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function isBlockedHost(host) {
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (isBlockedIpv4(host)) return true;
  if (host.includes(":")) {
    const groups = parseIPv6ToGroups(host.replace(/^\[|\]$/g, ""));
    if (groups && isBlockedIpv6Groups(groups)) return true;
  }
  return false;
}

// Throw if URL targets a non-public host by literal hostname/IP alone (no DNS
// resolution — see assertPublicUrlResolved for that). Caller should map to 400.
export function assertPublicUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = normalizeHost(parsed.hostname);
  if (isBlockedHost(host)) throw new Error("Blocked URL: internal host");
}

// Async: assertPublicUrl plus DNS resolution of non-literal hostnames, so a
// domain that merely *resolves* to a private/loopback/metadata address (wildcard-DNS
// services like nip.io/sslip.io, or an attacker-controlled domain with an A record
// pointed at 127.0.0.1) is rejected too, not just IPs typed directly into the URL.
export async function assertPublicUrlResolved(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = normalizeHost(parsed.hostname);
  if (isBlockedHost(host)) throw new Error("Blocked URL: internal host");

  // Already a literal IPv4/IPv6 address — isBlockedHost above already covered it,
  // no DNS lookup applies (and dns.lookup would just echo it back anyway).
  const bracketless = host.replace(/^\[|\]$/g, "");
  if (ipv4ToInt(bracketless) !== null || bracketless.includes(":")) return null;

  let addresses;
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new Error("Blocked URL: hostname resolution failed", { cause: error });
  }
  if (!addresses.length) throw new Error("Blocked URL: hostname resolution failed");
  for (const { address, family } of addresses) {
    if (family === 4 ? isBlockedIpv4(address) : isBlockedIpv6Groups(parseIPv6ToGroups(address) || [])) {
      throw new Error("Blocked URL: hostname resolves to an internal host");
    }
  }
  return { hostname: host, addresses };
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REDIRECT_BODY_HEADERS = [
  "content-length", "content-type", "content-encoding", "content-language", "content-location",
];
const CROSS_ORIGIN_SAFE_HEADERS = new Set([
  "accept", "accept-language", "content-type", "user-agent",
  "range", "if-range", "if-none-match", "if-modified-since",
]);

function isReplayableBody(body) {
  if (body === undefined || body === null) return true;
  if (typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true;
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) return true;
  if (typeof Blob !== "undefined" && body instanceof Blob) return true;
  if (typeof FormData !== "undefined" && body instanceof FormData) return true;
  // ReadableStream and Node streams are single-use. Some other body types are
  // also one-shot iterators, so only known replayable values may be reused.
  return false;
}

function buildRedirectInit(currentUrl, nextUrl, status, init) {
  const nextInit = { ...init };
  if (new URL(currentUrl).origin !== new URL(nextUrl).origin) {
    const headers = new Headers();
    for (const [name, value] of new Headers(init.headers)) {
      if (CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) headers.set(name, value);
    }
    nextInit.headers = headers;
  }

  if (status === 301 || status === 302 || status === 303) {
    nextInit.method = "GET";
    delete nextInit.body;
    const headers = new Headers(nextInit.headers);
    for (const name of REDIRECT_BODY_HEADERS) headers.delete(name);
    nextInit.headers = headers;
  }
  return nextInit;
}

function createPinnedTransport(validation, tls = null) {
  // The endpoint TLS policy has to ride on the agent we build, because a
  // caller-supplied dispatcher outranks proxyAwareFetch's own TLS handling
  // (open-sse/utils/proxyFetch.js). Without this a private-CA node would work for
  // chat and fail for image/search downloads.
  const tlsConnect = buildTlsConnectOptions(tls ? {
    ca: normalizeCaPem(tls.ca),
    insecure: tls.insecure === true,
  } : null);
  if (!validation) {
    // Literal-IP target: nothing to pin, but a TLS policy still needs a home.
    if (!Object.keys(tlsConnect).length) return { dispatcher: null, close: () => {} };
    const tlsAgent = new Agent({ connect: tlsConnect });
    return {
      dispatcher: tlsAgent,
      close: () => { tlsAgent.close().catch(() => {}); },
    };
  }
  const lookup = (hostname, options, callback) => {
    if (normalizeHost(hostname) !== validation.hostname) {
      callback(new Error("Blocked URL: unexpected DNS host"));
      return;
    }
    const family = typeof options === "number" ? options : options?.family;
    const candidates = validation.addresses.filter((entry) => !family || entry.family === family);
    if (!candidates.length) {
      callback(new Error("Blocked URL: no validated address for requested family"));
      return;
    }
    if (typeof options === "object" && options.all) {
      callback(null, candidates.map(({ address, family: entryFamily }) => ({ address, family: entryFamily })));
      return;
    }
    callback(null, candidates[0].address, candidates[0].family);
  };
  const agent = new Agent({ connect: { lookup, ...tlsConnect } });
  return {
    dispatcher: agent,
    close: () => { agent.close().catch(() => {}); },
  };
}

function withTransportCleanup(response, close) {
  if (!response.body || typeof response.body.getReader !== "function") {
    close();
    return response;
  }
  const reader = response.body.getReader();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { reader.releaseLock(); } catch { /* already released */ }
    close();
  };
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          cleanup();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        cleanup();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try { await reader.cancel(reason); } finally { cleanup(); }
    },
  });
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

// True when the URL's origin is one the caller vouches for (an admin/deployment
// configured endpoint, e.g. a self-hosted SearXNG on loopback or a private
// Docker network). Such origins skip the public-only rule; nothing else does.
function isTrustedOrigin(rawUrl, trustedOrigins) {
  if (!trustedOrigins.length) return false;
  try {
    return trustedOrigins.includes(new URL(rawUrl).origin);
  } catch {
    return false;
  }
}

// fetch() with SSRF-safe manual redirect handling: each hop's target is
// re-validated through assertPublicUrlResolved before being followed, and direct
// connections pin the validated DNS answer so a second lookup cannot rebind to
// an internal address. Bounded to maxRedirects hops.
// `tls` carries the endpoint's per-node TLS policy ({ ca, insecure }) so the
// pinned transport keeps honouring it; see createPinnedTransport.
//
// trustedOrigins exempts deployment-configured endpoints (which may be internal)
// from the public-only rule; every other hop — including a redirect out of a
// trusted origin — still goes through the full guard. A trusted hop is not
// DNS-pinned: there is no validated public address to pin, and pinning an
// internal one would add nothing.
//
// fetchImpl must come from the SAME undici copy as the pinned Agent above: mixing
// an npm-undici dispatcher with Node's built-in fetch is unsupported and fails
// hard on undici 8 (UND_ERR_INVALID_ARG / "invalid onRequestStart method"). The
// lanes that can carry a policy (search, image downloads, suggested models) pass
// proxyAwareFetch explicitly for this reason; the default stays the ambient fetch
// because every no-policy caller relies on the patched global (env proxies) and
// because the suite exercises the redirect/SSRF logic through it.
export async function fetchPublic(url, init = {}, { maxRedirects = 5, fetchImpl = fetch, tls = null, trustedOrigins = [] } = {}) {
  const validateHop = (target) => (isTrustedOrigin(target, trustedOrigins) ? Promise.resolve(null) : assertPublicUrlResolved(target));
  let validation = await validateHop(url);
  let currentUrl = url;
  let currentInit = init;
  for (let hop = 0; ; hop++) {
    const transport = createPinnedTransport(validation, tls);
    let res;
    try {
      res = await fetchImpl(currentUrl, {
        ...currentInit,
        redirect: "manual",
        ...(transport.dispatcher ? { dispatcher: transport.dispatcher } : {}),
      });
    } catch (error) {
      transport.close();
      throw error;
    }
    res = withTransportCleanup(res, transport.close);
    const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get("location") : null;
    if (!location) return res;
    if (hop >= maxRedirects) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error("Blocked URL: too many redirects");
    }
    const nextUrl = new URL(location, currentUrl).toString();
    try {
      validation = await validateHop(nextUrl);
    } catch (error) {
      await res.body?.cancel?.().catch(() => {});
      throw error;
    }
    if ((res.status === 307 || res.status === 308) && !isReplayableBody(currentInit.body)) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`Blocked URL: cannot replay request body across HTTP ${res.status} redirect`);
    }
    const nextInit = buildRedirectInit(currentUrl, nextUrl, res.status, currentInit);
    await res.body?.cancel?.().catch(() => {});
    currentUrl = nextUrl;
    currentInit = nextInit;
  }
}
