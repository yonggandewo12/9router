// Runtime capability overlay for providers whose model list is resolved live.
//
// Why this exists: the chat path reads model metadata through
// getCapabilitiesForModel(provider, model), which only knows the static tables. A model
// that appears in a live catalog (and is therefore callable by name — the upstream id is
// forwarded untouched) would otherwise get DEFAULT_CAPABILITIES: reasoning:false strips a
// client's thinking parameters, and contextWindow 200000 budgets history for a fraction of
// a window the model really has. Display and routing were disagreeing about the same model.
//
// The overlay is keyed by provider so two accounts of different gateways cannot step on
// each other's rows, and merging is additive-only on defined values: a partial live row
// (most resolvers return { id, name }) must not erase static knowledge.
//
// Deliberately tiny and dependency-free: capabilities.js imports it, and capabilities.js
// is imported nearly everywhere, so anything imported here would risk a cycle.
const overlay = new Map(); // providerId -> Map(modelId -> partial capabilities)
const accountOverlays = new Map(); // providerId -> Map(accountId -> model table)
const MAX_ACCOUNTS_PER_PROVIDER = 64;
const MAX_MODELS_PER_PROVIDER = 1024;

function definedOnly(source) {
  const out = {};
  for (const [key, value] of Object.entries(source || {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    out[key] = value;
  }
  return out;
}

const CONSERVATIVE_LIMIT_FIELDS = new Set(["contextWindow", "maxOutput"]);

function mergeAccountReports(reports) {
  const merged = {};
  for (const key of Object.keys(reports[0] || {})) {
    const values = reports.map((report) => report[key]);
    // A partial report cannot establish an account-independent value.
    if (values.some((value) => value === undefined)) continue;

    if (CONSERVATIVE_LIMIT_FIELDS.has(key) && values.every((value) => typeof value === "number" && Number.isFinite(value))) {
      merged[key] = Math.min(...values);
      continue;
    }
    if (values.every(Array.isArray)) {
      // Advertise only options every observed account accepts (e.g. thinkingLevels).
      const rest = values.slice(1).map((value) => new Set(value));
      const shared = values[0].filter((item) => rest.every((set) => set.has(item)));
      if (shared.length) merged[key] = shared;
      continue;
    }
    if (values.every((value) => typeof value === "boolean")) {
      // False is the safe intersection for capability flags: otherwise the
      // omitted conflict would revive a permissive static capability.
      merged[key] = values.every(Boolean);
      continue;
    }
    if (values.every((value) => value === values[0])) merged[key] = values[0];
  }
  return merged;
}

/**
 * Publish live capabilities. Without options this retains the legacy
 * provider-wide replacement contract. Account-scoped publishers pass
 * `{ accountId }`: the provider-level view contains only models every observed
 * account reports, and only fields on which those accounts agree. A privileged
 * account therefore cannot overwrite another account's limits or advertise a
 * model that is unavailable on it.
 */
export function setLiveCapabilities(providerId, entries, options = {}) {
  if (!providerId || !Array.isArray(entries)) return;
  const table = new Map();
  for (const entry of entries) {
    const id = typeof entry?.id === "string" ? entry.id.trim() : "";
    if (!id) continue;
    const caps = definedOnly(entry.capabilities ?? entry);
    if (Object.keys(caps).length) table.set(id, caps);
  }

  if (!options.accountId) {
    accountOverlays.delete(providerId);
    overlay.set(providerId, table);
    return;
  }

  let accounts = accountOverlays.get(providerId);
  if (!accounts) {
    accounts = new Map();
    accountOverlays.set(providerId, accounts);
  }
  accounts.delete(options.accountId);
  accounts.set(options.accountId, table);
  while (accounts.size > MAX_ACCOUNTS_PER_PROVIDER) {
    accounts.delete(accounts.keys().next().value);
  }
  rebuildAccountOverlay(providerId);
}

// Providers draw provider-level capabilities from the intersection of observed
// accounts, so a deleted/re-created connection left behind would keep narrowing
// the published table (a new account-only model could never surface). Callers
// pass the provider's current active connection ids after catalog refreshes.
export function pruneLiveCapabilitiesAccounts(providerId, keepAccountIds) {
  const accounts = accountOverlays.get(providerId);
  if (!providerId || !accounts?.size) return false;
  const keep = keepAccountIds instanceof Set ? keepAccountIds : new Set(keepAccountIds || []);
  let removed = false;
  for (const accountId of [...accounts.keys()]) {
    if (keep.has(accountId)) continue;
    accounts.delete(accountId);
    removed = true;
  }
  if (!removed) return false;
  rebuildAccountOverlay(providerId);
  return true;
}

function rebuildAccountOverlay(providerId) {
  const accounts = accountOverlays.get(providerId);
  if (!accounts?.size) {
    accountOverlays.delete(providerId);
    overlay.delete(providerId);
    return;
  }
  const accountTables = [...accounts.values()];
  const first = accountTables[0];
  // The capability lookup has no account context. Advertise only models every
  // observed account publishes; otherwise an account-specific row leaks into
  // requests routed through a different account.
  const ids = first
    ? [...first.keys()].filter((id) => accountTables.every((account) => account.has(id)))
    : [];
  const merged = new Map();
  for (const id of ids) {
    const reports = accountTables.filter((account) => account.has(id)).map((account) => account.get(id));
    const caps = mergeAccountReports(reports);
    if (Object.keys(caps).length) merged.set(id, caps);
  }
  while (merged.size > MAX_MODELS_PER_PROVIDER) merged.delete(merged.keys().next().value);
  overlay.set(providerId, merged);
}

export function getLiveCapabilities(providerId, modelId) {
  return overlay.get(providerId)?.get(modelId) || null;
}

export function clearLiveCapabilities(providerId) {
  if (providerId) {
    overlay.delete(providerId);
    accountOverlays.delete(providerId);
  } else {
    overlay.clear();
    accountOverlays.clear();
  }
}
