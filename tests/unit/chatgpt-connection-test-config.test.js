/**
 * ChatGPT (SIWC) plan connection test wiring.
 *
 * The provider had no OAUTH_TEST_CONFIG entry, so "Test" on the dashboard marked
 * every working ChatGPT plan connection as "Provider test not supported" — and
 * the checkExpiry branch (which is what refreshable providers like claude use)
 * also never refreshed through refreshChatgptToken, which owns the issued
 * oaiapp_ client id and earliest_refresh_at gates.
 *
 * testUtils.js is a Next.js server file, so the config assertions read the
 * source text (same pattern as codebuddy-intl-test-config.test.js) and the
 * refresh delegation is verified through the exported refresh-independent
 * surface: refreshChatgptToken's contract lives in its own module tests.
 */

import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const src = fs.readFileSync(
  path.resolve("../src/app/api/providers/[id]/test/testUtils.js"),
  "utf-8"
);

describe("OAUTH_TEST_CONFIG — chatgpt (SIWC plan)", () => {
  it('contains a "chatgpt" entry', () => {
    expect(src).toMatch(/(^|\n)\s*chatgpt:\s*\{/);
  });

  it("uses the checkExpiry strategy (no quota-spending probe)", () => {
    const entry = src.match(/chatgpt:\s*\{[^}]*\}/)?.[0] || "";
    expect(entry).toContain("checkExpiry: true");
    expect(entry).toContain("refreshable: true");
    // A live Responses probe would bill the plan; the config must not carry one.
    expect(entry).not.toContain("url:");
    expect(entry).not.toContain("body:");
  });

  it("delegates ChatGPT refresh to refreshProviderCredentials", () => {
    // The shared list that routes into the per-provider refresh handlers must
    // include chatgpt (refreshChatgptToken enforces the oaiapp_ client id).
    expect(src).toMatch(/provider === "chatgpt"/);
  });

  it("keeps the codex probe on the Codex backend (regression guard)", () => {
    expect(src).toMatch(/codex:\s*\{[\s\S]*?backend-api\/codex\/responses/);
  });
});
