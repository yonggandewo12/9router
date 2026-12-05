// The endpoint TLS policy is a property of a compatible node, and only
// certificates are ever stored for it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const FIXTURE = fileURLToPath(new URL("../fixtures/tls/test-ca.crt", import.meta.url));
const VALID_PEM = readFileSync(FIXTURE, "utf8").trim();
const PRIVATE_KEY_PEM = [
  "-----BEGIN PRIVATE KEY-----",
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDMock",
  "-----END PRIVATE KEY-----",
].join("\n");

const COMPATIBLE = "openai-compatible-2f1c9b7a-0000-4000-8000-000000000000";
const OFFICIAL = "claude";

describe("TLS policy scope", () => {
  it("stores certificates only — a pasted private key never reaches the database", async () => {
    const { normalizeTlsCaInput } = await import("../../src/lib/network/tlsConfig.js");
    const stored = normalizeTlsCaInput(`${VALID_PEM}\n${PRIVATE_KEY_PEM}`);
    expect(stored).toBeTruthy();
    expect(stored).toContain("BEGIN CERTIFICATE");
    expect(stored).not.toContain("PRIVATE KEY");
    expect(stored).not.toContain("MIIEvQIBADAN");
  });

  it("keeps every certificate of a chain and nothing else", async () => {
    const { normalizeTlsCaInput } = await import("../../src/lib/network/tlsConfig.js");
    const stored = normalizeTlsCaInput(`${VALID_PEM}\n${VALID_PEM}`);
    expect(stored.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
  });

  it("scopes the policy to compatible nodes", async () => {
    const { tlsPolicyForProvider, stripTlsPolicyForProvider, isTlsPolicyProvider } =
      await import("../../src/lib/network/tlsConfig.js");
    expect(isTlsPolicyProvider(COMPATIBLE)).toBe(true);
    expect(isTlsPolicyProvider(OFFICIAL)).toBe(false);
    expect(tlsPolicyForProvider(COMPATIBLE, { tlsCa: VALID_PEM, tlsInsecure: true }))
      .toEqual({ tlsCa: VALID_PEM, tlsInsecure: true });
    expect(tlsPolicyForProvider(OFFICIAL, { tlsCa: VALID_PEM, tlsInsecure: true }))
      .toEqual({ tlsCa: "", tlsInsecure: false });
    expect(stripTlsPolicyForProvider(OFFICIAL, { tlsCa: VALID_PEM, tlsInsecure: true, region: "x" }))
      .toEqual({ region: "x" });
    expect(stripTlsPolicyForProvider(COMPATIBLE, { tlsCa: VALID_PEM, tlsInsecure: true }))
      .toEqual({ tlsCa: VALID_PEM, tlsInsecure: true });
  });

  it("ignores a malformed CA instead of handing it to the TLS stack", async () => {
    // A value written by an importer that bypassed validation must not make the
    // undici agent throw while it is being built.
    const { buildCaBundle } = await import("../../open-sse/utils/tlsTrust.js");
    expect(buildCaBundle("not a certificate at all")).toBe(null);
    expect(buildCaBundle("")).toBe(null);
    expect(buildCaBundle(null)).toBe(null);
    expect(Array.isArray(buildCaBundle(VALID_PEM))).toBe(true);
  });
});

describe("policy prefixes stay in sync with the provider constants", () => {
  it("uses the same prefixes as @/shared/constants/providers", async () => {
    const constants = await import("../../src/shared/constants/providers.js");
    const { isTlsPolicyProvider } = await import("../../src/lib/network/tlsConfig.js");
    expect(isTlsPolicyProvider(`${constants.OPENAI_COMPATIBLE_PREFIX}chat-1`)).toBe(true);
    expect(isTlsPolicyProvider(`${constants.ANTHROPIC_COMPATIBLE_PREFIX}1`)).toBe(true);
    expect(isTlsPolicyProvider(`${constants.CUSTOM_EMBEDDING_PREFIX}1`)).toBe(true);
    expect(isTlsPolicyProvider("claude")).toBe(false);
    expect(isTlsPolicyProvider("codex")).toBe(false);
  });
});

describe("STRICT_SSL is the global override", () => {
  it("refuses skip-verification while STRICT_SSL is on", async () => {
    const { buildTlsConnectOptions } = await import("../../open-sse/utils/tlsTrust.js");
    const saved = process.env.STRICT_SSL;
    try {
      delete process.env.STRICT_SSL;
      expect(buildTlsConnectOptions({ insecure: true })).toEqual({ rejectUnauthorized: false });
      process.env.STRICT_SSL = "1";
      expect(buildTlsConnectOptions({ insecure: true })).toEqual({});
    } finally {
      if (saved === undefined) delete process.env.STRICT_SSL;
      else process.env.STRICT_SSL = saved;
    }
  });
});
