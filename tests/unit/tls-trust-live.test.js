// Live TLS handshake tests.
//
// The mocked transport tests assert that a CA value reaches `connect.ca`. That is
// not the same as the handshake honouring it — the implementation that passed
// every mocked assertion still broke public endpoints in reality, because Node's
// `ca` connect option REPLACES the trust store instead of extending it. These
// cases complete a real TLS server, so the semantics are what gets checked.
//
// Requires the `openssl` binary (present on macOS, Linux and Git Bash on Windows);
// skipped where it is missing. Each case completes a real TLS handshake against a
// local HTTPS server.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const hasOpenssl = spawnSync("openssl", ["version"], { stdio: "ignore" }).status === 0;

const dir = path.join(os.tmpdir(), `9r-tls-live-${process.pid}`);
const certPath = (name) => path.join(dir, `${name}.crt`);
const keyPath = (name) => path.join(dir, `${name}.key`);

function selfSigned(name, commonName) {
  // Distinct subjects matter: OpenSSL's store looks trust entries up by subject
  // name, so two self-signed certs both named CN=localhost shadow each other and
  // the bundle verifies only the first match. Real CAs never share a subject.
  const res = spawnSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-keyout", keyPath(name), "-out", certPath(name),
    "-days", "2", "-nodes", "-subj", `/CN=${commonName}`,
    "-addext", "subjectAltName=DNS:localhost",
  ], { stdio: "ignore" });
  if (res.status !== 0) throw new Error(`openssl failed for ${name}`);
  return { cert: fs.readFileSync(certPath(name)), key: fs.readFileSync(keyPath(name)) };
}

const servers = [];

function listen(material) {
  return new Promise((resolve) => {
    const server = https.createServer(material, (req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    server.listen(0, "127.0.0.1", () => {
      servers.push(server);
      resolve(`https://localhost:${server.address().port}/`);
    });
  });
}

let urlA;
let urlB;

describe.skipIf(!hasOpenssl)("live per-endpoint TLS handshake", () => {
  beforeAll(async () => {
    fs.mkdirSync(dir, { recursive: true });
    urlA = await listen(selfSigned("a", "9router live test CA A"));
    urlB = await listen(selfSigned("b", "9router live test CA B"));
  });

  afterAll(async () => {
    for (const server of servers) await new Promise((done) => server.close(done));
    fs.rmSync(dir, { recursive: true, force: true });
    delete process.env.NODE_EXTRA_CA_CERTS;
    delete process.env.STRICT_SSL;
  });

  async function probe(proxyOptions, url = urlA, init = {}) {
    vi.resetModules();
    const { proxyAwareFetch } = await import("../../open-sse/utils/proxyFetch.js");
    return proxyAwareFetch(url, { method: "GET", ...init }, proxyOptions);
  }

  it("verifies an endpoint through its own CA", async () => {
    const res = await probe({ tlsCa: fs.readFileSync(certPath("a"), "utf8") });
    expect(res.status).toBe(200);
  });

  it("rejects the same endpoint when no CA is trusted (strict SSL)", async () => {
    process.env.STRICT_SSL = "true";
    try {
      await expect(probe({})).rejects.toThrow();
    } finally {
      delete process.env.STRICT_SSL;
    }
  });

  it("keeps the rest of the trust store when a CA is added (NODE_EXTRA_CA_CERTS survives)", async () => {
    // Passing the endpoint CA alone would drop NODE_EXTRA_CA_CERTS, so server B —
    // trusted only through that env bundle — would stop verifying. This is the
    // offline stand-in for "public sites must keep working".
    process.env.NODE_EXTRA_CA_CERTS = certPath("b");
    try {
      const res = await probe({ tlsCa: fs.readFileSync(certPath("a"), "utf8") }, urlB);
      expect(res.status).toBe(200);
      const own = await probe({ tlsCa: fs.readFileSync(certPath("a"), "utf8") }, urlA);
      expect(own.status).toBe(200);
    } finally {
      delete process.env.NODE_EXTRA_CA_CERTS;
    }
  });

  it("still enforces the certificate hostname with a per-endpoint CA", async () => {
    // Certs above carry SAN DNS:localhost only, so an IP URL must be rejected even
    // though the CA itself is trusted.
    process.env.STRICT_SSL = "true";
    try {
      const ipUrl = urlA.replace("://localhost:", "://127.0.0.1:");
      await expect(probe({ tlsCa: fs.readFileSync(certPath("a"), "utf8") }, ipUrl)).rejects.toThrow();
    } finally {
      delete process.env.STRICT_SSL;
    }
  });

  it("skips verification only when asked to", async () => {
    // STRICT_SSL only for the untrusted case: it suppresses the legacy
    // "cert error -> retry insecure" downgrade, so an endpoint we do NOT trust
    // really fails. It is cleared again before the explicit skip, because the
    // global strict switch now refuses skip-verification too.
    process.env.STRICT_SSL = "true";
    try {
      await expect(probe({}, urlB)).rejects.toThrow();
    } finally {
      delete process.env.STRICT_SSL;
    }
    const res = await probe({ tlsInsecure: true }, urlB);
    expect(res.status).toBe(200);
  });

  it("refuses skip-verification while STRICT_SSL is on", async () => {
    process.env.STRICT_SSL = "1";
    try {
      await expect(probe({ tlsInsecure: true }, urlB)).rejects.toThrow();
    } finally {
      delete process.env.STRICT_SSL;
    }
  });
});
