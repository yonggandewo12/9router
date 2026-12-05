import { describe, expect, it } from "vitest";
import { sanitizeProviderDataField, toProviderConnectionResponse } from "../../src/lib/providerConnectionResponse.js";

const SECRET = "credential-value-that-must-not-leave-the-server";

describe("provider connection response sanitization", () => {
  it("keeps normal non-sensitive configuration for non-AWS providers", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-1",
      provider: "openai-compatible-node",
      authType: "apikey",
      name: "Primary",
      apiKey: SECRET,
      providerSpecificData: {
        baseUrl: "https://api.example.test/v1",
        accountId: "account-1",
        region: "us-east-1",
        prefix: "custom",
        enabledModels: ["model-a"],
      },
    });

    expect(safe).toMatchObject({
      id: "connection-1",
      provider: "openai-compatible-node",
      name: "Primary",
      providerSpecificData: {
        baseUrl: "https://api.example.test/v1",
        accountId: "account-1",
        region: "us-east-1",
        prefix: "custom",
        enabledModels: ["model-a"],
      },
    });
    expect(safe).not.toHaveProperty("apiKey");
  });

  it("omits provider credentials, including AWS secretAccessKey", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-aws",
      provider: "bedrock",
      authType: "apikey",
      apiKey: SECRET,
      accessToken: SECRET,
      refreshToken: SECRET,
      idToken: SECRET,
      providerSpecificData: {
        region: "us-east-1",
        profile: "default",
        accessKeyId: "AKIAEXAMPLE",
        secretAccessKey: SECRET,
        sessionToken: SECRET,
        cookie: SECRET,
        copilotToken: SECRET,
        clientSecret: SECRET,
      },
    });

    expect(safe.providerSpecificData).toMatchObject({
      region: "us-east-1",
      profile: "default",
      accessKeyId: "AKIAEXAMPLE",
    });
    expect(JSON.stringify(safe)).not.toContain(SECRET);
    expect(safe.providerSpecificData).not.toHaveProperty("secretAccessKey");
    expect(safe.providerSpecificData).not.toHaveProperty("sessionToken");
  });

  it("removes non-AWS provider credentials even when legacy control data is present", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-iflow",
      provider: "iflow",
      providerSpecificData: {
        region: "cn",
        cookie: SECRET,
        copilotToken: SECRET,
        clientSecret: SECRET,
        opendesignControlKey: SECRET,
      },
    });

    expect(safe.providerSpecificData).toEqual({ region: "cn" });
    expect(JSON.stringify(safe)).not.toContain(SECRET);
  });

  it("recursively redacts sensitive fields inside allowed structured configuration", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-structured",
      provider: "openai-compatible-node",
      providerSpecificData: {
        customModels: [
          {
            id: "model-a",
            headers: { Authorization: SECRET, "X-Config": "keep-me" },
            nested: { refreshToken: SECRET, label: "keep-me-too" },
          },
        ],
      },
    });

    expect(safe.providerSpecificData.customModels[0]).toEqual({
      id: "model-a",
      headers: { Authorization: "[REDACTED]", "X-Config": "keep-me" },
      nested: { refreshToken: "[REDACTED]", label: "keep-me-too" },
    });
    expect(JSON.stringify(safe)).not.toContain(SECRET);
  });

  it("strips credentials embedded in allowed endpoint URLs", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-proxy",
      provider: "openai-compatible-node",
      providerSpecificData: {
        baseUrl: "https://user:password@api.example.test/v1",
        connectionProxyUrl: "http://proxy-user:proxy-password@127.0.0.1:8080",
      },
    });

    expect(safe.providerSpecificData.baseUrl).toBe("https://api.example.test/v1");
    expect(safe.providerSpecificData.connectionProxyUrl).toBe("http://127.0.0.1:8080/");
    expect(JSON.stringify(safe)).not.toContain("password");
  });

  it("redacts URL credentials recursively, including sensitive query parameters", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-urls",
      provider: "openai-compatible-node",
      providerSpecificData: {
        baseUrl: "https://user:password@api.example.test/v1?api_key=query-secret&keep=1",
        customModels: [{ id: "model-a", baseUrl: "https://nested-user:nested-password@nested.example.test/v1" }],
      },
    });

    const baseUrl = new URL(safe.providerSpecificData.baseUrl);
    expect(baseUrl.username).toBe("");
    expect(baseUrl.password).toBe("");
    expect(baseUrl.searchParams.get("api_key")).toBe("[REDACTED]");
    expect(baseUrl.searchParams.get("keep")).toBe("1");
    expect(safe.providerSpecificData.customModels[0].baseUrl).toBe("https://nested.example.test/v1");
    expect(JSON.stringify(safe)).not.toContain("password");
    expect(JSON.stringify(safe)).not.toContain("query-secret");
  });

  it("redacts auth, session, and access_key query parameters", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-query-auth",
      provider: "openai-compatible-node",
      providerSpecificData: {
        baseUrl: "https://api.example.test/v1?auth=auth-secret&session=session-secret&access_key=access-secret&keep=1",
      },
    });
    const url = new URL(safe.providerSpecificData.baseUrl);
    expect(url.searchParams.get("auth")).toBe("[REDACTED]");
    expect(url.searchParams.get("session")).toBe("[REDACTED]");
    expect(url.searchParams.get("access_key")).toBe("[REDACTED]");
    expect(url.searchParams.get("keep")).toBe("1");
    expect(JSON.stringify(safe)).not.toContain("auth-secret");
    expect(JSON.stringify(safe)).not.toContain("session-secret");
    expect(JSON.stringify(safe)).not.toContain("access-secret");
  });

  it("retains health metadata and model lock fields used by the dashboard", () => {
    const lockUntil = new Date(Date.now() + 60_000).toISOString();
    const safe = toProviderConnectionResponse({
      id: "connection-health",
      provider: "openai",
      testStatus: "active",
      lastErrorType: "quota",
      backoffLevel: 2,
      modelLock_gpt_test: lockUntil,
      unknownCredential: SECRET,
    });

    expect(safe).toMatchObject({
      testStatus: "active",
      lastErrorType: "quota",
      backoffLevel: 2,
      modelLock_gpt_test: lockUntil,
    });
    expect(safe).not.toHaveProperty("unknownCredential");
  });

  it("redacts exact key/auth/X-Auth-Key names without hiding auth metadata", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-auth-fields",
      provider: "openai-compatible-node",
      providerSpecificData: {
        authMethod: "bearer",
        authKind: "static",
        customModels: [{
          id: "model-a",
          headers: {
            key: SECRET,
            auth: SECRET,
            "X-Auth-Key": SECRET,
            authMethod: "keep-method",
            authKind: "keep-kind",
            "X-Keep": "keep-value",
          },
        }],
      },
    });

    expect(safe.providerSpecificData.authMethod).toBe("bearer");
    expect(safe.providerSpecificData.authKind).toBe("static");
    expect(sanitizeProviderDataField("key", SECRET)).toBe("[REDACTED]");
    expect(sanitizeProviderDataField("auth", SECRET)).toBe("[REDACTED]");
    expect(sanitizeProviderDataField("X-Auth-Key", SECRET)).toBe("[REDACTED]");
    expect(safe.providerSpecificData.customModels[0].headers).toEqual({
      key: "[REDACTED]",
      auth: "[REDACTED]",
      "X-Auth-Key": "[REDACTED]",
      authMethod: "keep-method",
      authKind: "keep-kind",
      "X-Keep": "keep-value",
    });
    expect(JSON.stringify(safe)).not.toContain(SECRET);
  });
});

describe("per-endpoint TLS in connection responses", () => {
  const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";

  it("never ships the CA PEM and replaces it with a summary", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-tls",
      provider: "compat-node",
      providerSpecificData: { baseUrl: "https://internal.test/v1", tlsCa: PEM, tlsInsecure: false },
    });
    expect(JSON.stringify(safe)).not.toContain("BEGIN CERTIFICATE");
    expect(safe.providerSpecificData.tlsCa).toBeUndefined();
    expect(safe.providerSpecificData.tlsInsecure).toBe(false);
    expect(safe.providerSpecificData.tlsCaSummary).toMatchObject({ certs: 1, bytes: PEM.length });
    expect(safe.providerSpecificData.tlsCaSummary.fingerprint).toMatch(/^sha256:[0-9a-f]{12}$/);
  });

  it("omits the summary when no CA is configured", () => {
    const safe = toProviderConnectionResponse({
      id: "connection-plain",
      provider: "compat-node",
      providerSpecificData: { baseUrl: "https://internal.test/v1" },
    });
    expect(safe.providerSpecificData.tlsCaSummary).toBeUndefined();
  });
});
