import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

async function validationHelpers() {
  // Vitest's import analysis does not transform JSX held in a .js file. Load the
  // actual pure-helper prefix as a module so these tests need no DOM or config change.
  const source = readFileSync(new URL("../../src/shared/components/EditConnectionModal.js", import.meta.url), "utf8");
  const helperSource = source
    .slice(0, source.indexOf("export default function"))
    .replace(/^import\s+.*?;\s*$/gm, "")
    .replace(/^"use client";\s*$/m, "");
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(helperSource).toString("base64")}`;
  return import(moduleUrl);
}

describe("edit connection validation state", () => {
  it("invalidates a successful result when the API key changes", async () => {
    const { getCurrentValidationResult } = await validationHelpers();
    const result = { status: "success", error: null };

    expect(getCurrentValidationResult(result, "key-a", "key-a")).toEqual(result);
    expect(getCurrentValidationResult(result, "key-a", "key-b")).toBeNull();
    expect(getCurrentValidationResult(result, "key-a", "")).toBeNull();
    expect(getCurrentValidationResult(null, "key-a", "key-a")).toBeNull();
  });

  it("invalidates a successful result when provider configuration changes", async () => {
    const { getCurrentValidationResult } = await validationHelpers();
    const result = { status: "success", error: null };
    const contextA = JSON.stringify({ providerSpecificData: { azureEndpoint: "https://a.test", deployment: "model-a" } });
    const contextB = JSON.stringify({ providerSpecificData: { azureEndpoint: "https://b.test", deployment: "model-b" } });

    expect(getCurrentValidationResult(result, "key-a", "key-a", contextA, contextA)).toEqual(result);
    expect(getCurrentValidationResult(result, "key-a", "key-a", contextA, contextB)).toBeNull();
  });

  it("maps upstream inconclusive responses without displaying them as Invalid", async () => {
    const { validationResultFromResponse, getValidationBadge } = await validationHelpers();
    const result = validationResultFromResponse({
      valid: false,
      inconclusive: true,
      error: "Upstream returned 503",
    }, true);

    expect(result).toEqual({ status: "inconclusive", error: "Upstream returned 503" });
    expect(getValidationBadge(result)).toEqual({ variant: "warning", label: "Inconclusive" });
    expect(getValidationBadge({ status: "invalid", error: "Rejected" }))
      .toEqual({ variant: "error", label: "Invalid" });
    expect(getValidationBadge({ status: "success", error: null }))
      .toEqual({ variant: "success", label: "Valid" });
  });

  it("treats transport and HTTP probe failures as inconclusive", async () => {
    const { validationResultFromResponse } = await validationHelpers();

    expect(validationResultFromResponse({ error: "Validation failed" }, false))
      .toEqual({ status: "inconclusive", error: "Validation failed" });
    expect(validationResultFromResponse(null, false))
      .toEqual({ status: "inconclusive", error: "Unable to verify API key" });
  });

  it("keeps explicit authentication rejections invalid", async () => {
    const { validationResultFromResponse } = await validationHelpers();

    expect(validationResultFromResponse({ valid: false, error: "Invalid API key" }, true))
      .toEqual({ status: "invalid", error: "Invalid API key" });
    expect(validationResultFromResponse({ valid: true, error: null }, true))
      .toEqual({ status: "success", error: null });
  });
});
