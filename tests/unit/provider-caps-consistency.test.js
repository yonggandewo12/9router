// Provider caps tables vs registry model lists — the drift guard.
//
// Why this exists: PROVIDER_CAPABILITIES is step 1 of capability resolution and
// it SHORT-CIRCUITS, so a row naming a model the gateway no longer publishes is
// a stale contract nobody reads. That was live: codebuddy-cn carried six rows
// for ids its own drop log says were retired (glm-5.0, glm-4.7, kimi-k2.5,
// hy3-preview, deepseek-v4-flash, deepseek-v3-2-volc).
//
// Note what is deliberately NOT asserted here: a table need not cover every
// published model. Most providers describe only the rows where the generic
// pattern/catalog answer is wrong, and that is the design. codebuddy-intl is
// the case where the generic answer IS the problem (see the debt register
// below), so it is pinned instead of quietly re-deriving numbers nobody measured.
import { describe, expect, it } from "vitest";

import REGISTRY from "../../open-sse/providers/registry/index.js";
import { PROVIDER_CAPABILITIES } from "../../open-sse/providers/capabilities.js";
import { CODEBUDDY_STATIC_CAPABILITIES } from "../../open-sse/providers/codebuddyCatalog.js";

const BY_ID = new Map(REGISTRY.map((e) => [e.id, e]));
// Tables may be keyed by id or by any alias (cx, devin, devin-cli); resolve so
// one provider is never counted twice under two keys.
const ID_BY_KEY = new Map(
  REGISTRY.flatMap((e) => [[e.id, e.id], [e.alias || e.id, e.id], ...(e.aliases || []).map((a) => [a, e.id])])
);

// Caps tables whose provider is no longer in the registry. Left in place on
// purpose: deleting them changes how existing connection rows for a retired
// provider resolve capabilities, which is a call for whoever owns that lane —
// registered here so no further orphan table can appear unnoticed.
const KNOWN_ORPHAN_TABLES = ["devin", "devin-cli"];

// Providers whose model ids are dynamic — the registry list is not the universe,
// so a caps row can legitimately name an id it does not carry.
const PASSTHROUGH_OK = new Set(["opencode"]);

// CodeBuddy tables are generated from the product-config snapshot (codebuddyCatalog.js):
// they intentionally keep alias rows and unavailable-id fallback metadata so a live
// catalog row still resolves when the static snapshot is the only source.
const GENERATED_TABLES = new Set(["codebuddy-cn", "codebuddy-intl"]);

// Pre-existing rows that name ids outside their provider's published list.
// Not re-verified here; registered so the guard is green today and any NEW
// dead row anywhere fails.
const KNOWN_DEAD_ROWS = {
  commandcode: ["claude-haiku-5-5"],
  "qoder-cn": ["smodel", "cmodel"],
  // Upstream v0.5.123 caps mistral's legacy/live Large ids (native /v1/models
  // resolves latest to Large 4); the static registry publishes only -latest.
  mistral: ["mistral-large-4", "mistral-large-4-0"],
};

// Router-mode keys, not stale rows: the gateway accepts them as the `model`
// value and they need capability rows (without one, image turns are silently
// stripped), but no provider publishes them in /v1/models.
const MODE_KEYS = {
  kiro: ["auto"],
};

describe("provider caps tables", () => {
  const tables = new Map();
  for (const [key, rows] of Object.entries(PROVIDER_CAPABILITIES)) {
    const providerId = ID_BY_KEY.get(key) || key;
    if (!tables.has(providerId)) tables.set(providerId, Object.keys(rows));
  }

  it("every table belongs to a registered provider", () => {
    const orphans = [...tables.keys()].filter((id) => !BY_ID.has(id));
    expect(orphans.sort()).toEqual([...KNOWN_ORPHAN_TABLES].sort());
  });

  it("no table names a model its provider does not publish", () => {
    const offenders = [];
    for (const [providerId, rows] of tables) {
      const entry = BY_ID.get(providerId);
      if (!entry || entry.passthroughModels || PASSTHROUGH_OK.has(providerId) || GENERATED_TABLES.has(providerId)) continue;
      const ids = new Set((entry.models || []).map((m) => m.id));
      const allowed = new Set([...(KNOWN_DEAD_ROWS[providerId] || []), ...(MODE_KEYS[providerId] || [])]);
      const dead = rows.filter((r) => !ids.has(r) && !allowed.has(r));
      if (dead.length) offenders.push(`${providerId}: ${dead.join(", ")}`);
    }
    expect(offenders).toEqual([]);
  });

  it("codebuddy-cn's table covers its published list from the product-config snapshot", () => {
    const ids = BY_ID.get("codebuddy-cn").models.map((m) => m.id);
    const rows = Object.keys(PROVIDER_CAPABILITIES["codebuddy-cn"]);
    expect(rows).toEqual(expect.arrayContaining(ids));
  });

  it("codebuddy-intl shares the snapshot and covers its snapshot-published ids", () => {
    // Legacy intl ids absent from the snapshot resolve through name patterns; snapshot-backed
    // ids must all carry a row (static spread or measured legacy row).
    const published = BY_ID.get("codebuddy-intl").models.map((m) => m.id)
      .filter((id) => Object.hasOwn(CODEBUDDY_STATIC_CAPABILITIES, id));
    const rows = Object.keys(PROVIDER_CAPABILITIES["codebuddy-intl"]);
    expect(published.length).toBeGreaterThan(0);
    expect(rows).toEqual(expect.arrayContaining(published));
    expect(rows).toEqual(expect.arrayContaining(["glm-5.1", "glm-5.0-turbo", "minimax-m3", "hy3-preview"]));
  });
});
