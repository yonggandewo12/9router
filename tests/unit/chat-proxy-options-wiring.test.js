// The bridge from a connection to the request options. Every lane (chat,
// embeddings, search, image) funnels through this shape, and until this test
// existed, deleting the TLS fields from chatCore left all 6000+ tests green.
import { describe, expect, it } from "vitest";
import { buildChatProxyOptions } from "../../open-sse/handlers/chatCore.js";

const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";

const COMPATIBLE_PROVIDER = "openai-compatible-2f1c9b7a-0000-4000-8000-000000000000";

describe("buildChatProxyOptions", () => {
  it("carries the endpoint TLS policy and the proxy policy", () => {
    expect(buildChatProxyOptions({
      providerSpecificData: {
        connectionProxyEnabled: true,
        connectionProxyUrl: "socks5://127.0.0.1:9050",
        connectionNoProxy: "localhost",
        vercelRelayUrl: "https://relay.test/",
        connectionProxyPoolId: "pool-1",
        strictProxy: true,
        tlsCa: PEM,
        tlsInsecure: false,
      },
    }, COMPATIBLE_PROVIDER)).toEqual({
      connectionProxyEnabled: true,
      connectionProxyUrl: "socks5://127.0.0.1:9050",
      connectionNoProxy: "localhost",
      vercelRelayUrl: "https://relay.test/",
      proxyPoolId: "pool-1",
      strictProxy: true,
      tlsCa: PEM,
      tlsInsecure: false,
    });
  });

  it("defaults to an empty CA and strict verification", () => {
    const options = buildChatProxyOptions({}, COMPATIBLE_PROVIDER);
    expect(options.tlsCa).toBe("");
    expect(options.tlsInsecure).toBe(false);
    expect(options.strictProxy).toBe(false);
    expect(buildChatProxyOptions(null, COMPATIBLE_PROVIDER).tlsCa).toBe("");
  });

  it("ignores the endpoint policy for a provider that is not a compatible node", () => {
    // An official OAuth provider must never get "certificate verification off"
    // because somebody left a field in providerSpecificData.
    const options = buildChatProxyOptions({
      providerSpecificData: { tlsCa: PEM, tlsInsecure: true },
    }, "claude");
    expect(options.tlsCa).toBe("");
    expect(options.tlsInsecure).toBe(false);
  });
});
