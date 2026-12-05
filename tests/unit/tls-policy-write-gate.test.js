// The runtime and storage gates for the endpoint TLS policy, exercised against a
// real (temporary) database. Mutation testing showed both were unguarded: the
// helper-level tests kept passing with the strip or the provider gate deleted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "9r-tls-gate-"));
process.env.DATA_DIR = DATA_DIR;

const PEM = fs.readFileSync(
  fileURLToPath(new URL("../fixtures/tls/test-ca.crt", import.meta.url)),
  "utf8"
).trim();

const NODE = "openai-compatible-chat-verify-1";
const OFFICIAL = "deepseek";

let repo;
let auth;
let chat;

beforeAll(async () => {
  repo = await import("../../src/lib/db/repos/connectionsRepo.js");
  auth = await import("../../src/sse/services/auth.js");
  chat = await import("../../open-sse/handlers/chatCore.js");
});

afterAll(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

describe("endpoint TLS policy write gate", () => {
  it("keeps the policy on a compatible node and drops it from an official provider", async () => {
    const compatible = await repo.createProviderConnection({
      provider: NODE,
      authType: "apikey",
      name: "compat",
      apiKey: "sk-compat",
      providerSpecificData: { baseUrl: "https://internal.test/v1", tlsCa: PEM, tlsInsecure: true },
    });
    const official = await repo.createProviderConnection({
      provider: OFFICIAL,
      authType: "apikey",
      name: "official",
      apiKey: "sk-official",
      providerSpecificData: { tlsCa: PEM, tlsInsecure: true },
    });

    const storedCompatible = await repo.getProviderConnectionById(compatible.id);
    expect(storedCompatible.providerSpecificData.tlsCa).toBe(PEM);
    expect(storedCompatible.providerSpecificData.tlsInsecure).toBe(true);

    const storedOfficial = await repo.getProviderConnectionById(official.id);
    expect("tlsCa" in storedOfficial.providerSpecificData).toBe(false);
    expect("tlsInsecure" in storedOfficial.providerSpecificData).toBe(false);
  });

  it("carries the policy through credentials and into the chat request options", async () => {
    const credentials = await auth.getProviderCredentials(NODE);
    expect(credentials?.providerSpecificData?.tlsCa).toBe(PEM);
    expect(credentials?.providerSpecificData?.tlsInsecure).toBe(true);

    const options = chat.buildChatProxyOptions(credentials, NODE);
    expect(options.tlsCa).toBe(PEM);
    expect(options.tlsInsecure).toBe(true);
  });

  it("does not carry the policy for an official provider", async () => {
    const credentials = await auth.getProviderCredentials(OFFICIAL);
    const options = chat.buildChatProxyOptions(credentials, OFFICIAL);
    expect(options.tlsCa).toBe("");
    expect(options.tlsInsecure).toBe(false);
  });
});
