// Read side of the model catalog synced from models.dev.
//
// Request paths only read an immutable in-memory snapshot. The initial snapshot
// is loaded once (installCatalogSource warms it at startup); explicit invalidation
// and infrequent foreign-writer checks reload asynchronously and swap the whole
// snapshot atomically. No request performs statSync/readFileSync or JSON.parse.

import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";

export const CATALOG_FILE = path.join(DATA_DIR, "model-catalog.json");
// Trimmed upstream catalog, read by the add-models skill (not by the router).
export const CATALOG_RAW_FILE = path.join(DATA_DIR, "model-catalog-raw.json");

// Older versions are rebuilt even when the upstream ETag is unchanged; v3 also
// carries the per-provider list prices read by pricingRepo.
export const CATALOG_VERSION = 3;

const EMPTY = { models: {}, providers: {}, prices: {} };
const FOREIGN_WRITE_CHECK_MS = 60_000;
let cache = EMPTY;
let loaded = false;
let reloadTask = null;
let reloadRequested = false;
let lastCheckAt = 0;

// "zai-org/GLM-4.6V:free" -> "glm-4.6v"
function baseId(model) {
  if (!model) return "";
  const withoutVendor = model.includes("/") ? model.split("/").pop() : model;
  return withoutVendor.toLowerCase().split(":")[0];
}

// One normalizer for every read path: a snapshot that lost `prices` here would
// make getCatalogPricing() throw on `load().prices`, so all three keys are
// always present.
function snapshot(parsed) {
  return { models: parsed?.models || {}, providers: parsed?.providers || {}, prices: parsed?.prices || {} };
}

function loadInitialSnapshot() {
  if (loaded) return cache;
  loaded = true;
  try {
    cache = snapshot(JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8")));
  } catch {
    cache = EMPTY;
  }
  return cache;
}

function reloadSnapshot() {
  if (reloadTask) {
    reloadRequested = true;
    return reloadTask;
  }
  reloadTask = (async () => {
    do {
      reloadRequested = false;
      lastCheckAt = Date.now();
      try {
        const before = await fs.promises.stat(CATALOG_FILE);
        const text = await fs.promises.readFile(CATALOG_FILE, "utf8");
        const after = await fs.promises.stat(CATALOG_FILE);
        const stable = before?.ino === after?.ino
          && before?.mtimeMs === after?.mtimeMs
          && before?.size === after?.size;
        if (stable && before?.mtimeMs !== undefined) {
          // One assignment publishes a complete immutable snapshot to readers.
          // A rename between read and stat must not pair new metadata with old
          // text; leave the last good snapshot in place until the next check.
          cache = snapshot(JSON.parse(text));
          loaded = true;
        }
      } catch {
        // A missing/partially-written file must not blank the last good snapshot.
      }
    } while (reloadRequested);
  })().finally(() => { reloadTask = null; });
  return reloadTask;
}

function checkForForeignWrite() {
  const now = Date.now();
  if (now - lastCheckAt < FOREIGN_WRITE_CHECK_MS) return;
  void reloadSnapshot();
}

// Modalities are recorded per gateway upstream, and gateways disagree about the
// same weights — some do not proxy images at all — so the key is provider +
// model, in the local provider id space, exactly like the limits below. Keying
// by model id alone made short ids collide across vendors: "auto", "free" and
// "efficient" are router modes in one catalog and model names in another, and a
// request to the router mode inherited a stranger's vision.
export function getCatalogModalities(provider, model) {
  if (!provider) return null;
  const current = loadInitialSnapshot();
  checkForForeignWrite();
  return current.models[`${provider}:${baseId(model)}`] || null;
}

// Context and output limits are a property of the gateway too: each one
// truncates differently, so these stay keyed by provider + model.
export function getCatalogLimits(provider, model) {
  const current = loadInitialSnapshot();
  checkForForeignWrite();
  const byProvider = provider && current.providers[provider];
  if (!byProvider) return null;
  return byProvider[model] || byProvider[baseId(model)] || null;
}

// List price published upstream for this provider + model, in the same shape as
// MODEL_PRICING. Server only (pricingRepo); null when the catalog has none.
export function getCatalogPricing(provider, model) {
  if (!provider || !model) return null;
  return loadInitialSnapshot().prices[`${provider}:${baseId(model)}`] || null;
}

// Force an asynchronous reload (called right after a sync writes the file).
// Returns the reload promise for startup/tests; request callers may ignore it.
export function invalidateCatalog() {
  return reloadSnapshot();
}

// Hand the reader to capabilities.js. That module is bundled into the browser
// too, so it cannot import this file directly — the server pushes it in.
export async function installCatalogSource() {
  const { setCatalogSource } = await import("./capabilities.js");
  await reloadSnapshot();
  loaded = true;
  setCatalogSource({ getModalities: getCatalogModalities, getLimits: getCatalogLimits });
}
