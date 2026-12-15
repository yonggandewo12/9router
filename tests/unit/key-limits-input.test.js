import { describe, expect, it } from "vitest";
import { validateKeyLimitInput } from "../../src/shared/utils/keyLimits.js";

describe("validateKeyLimitInput rejects non-numeric limit values", () => {
  it("accepts numbers and numeric strings", () => {
    expect(validateKeyLimitInput({ limit: { type: "usd", value: 5, reset: "daily" } })).toMatchObject({ ok: true });
    expect(validateKeyLimitInput({ limit: { type: "tokens", value: "1000", reset: "monthly" } })).toMatchObject({ ok: true });
  });

  it("rejects booleans and arrays that Number() would coerce", () => {
    for (const value of [true, [5], {}, "", "  "]) {
      expect(validateKeyLimitInput({ limit: { type: "usd", value, reset: "daily" } }).ok, JSON.stringify(value)).toBe(false);
    }
  });
});
