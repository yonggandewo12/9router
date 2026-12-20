import { NextResponse } from "next/server";
import { getModelAliases, setModelAlias, getCustomModels, getProviderConnections } from "@/models";
import { getDisabledModels } from "@/lib/disabledModelsDb";
import { AI_MODELS } from "@/shared/constants/models";
import { getProviderAlias, ALIAS_TO_ID } from "@/shared/constants/providers";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { catalogFetchInBackoff, clearCatalogFetchBackoff, noteCatalogFetchFailure } from "open-sse/services/catalogBackoff.js";
import { OPENCODE_GO_PROVIDER_ID, loadOpencodeGoCatalog, pruneOpencodeGoCapabilityAccounts } from "@/lib/opencodeGoLiveCatalog";

async function loadOpencodeGoModels() {
  let connections = [];
  try {
    connections = await getProviderConnections();
  } catch {
    return null;
  }
  pruneOpencodeGoCapabilityAccounts(connections);
  const connection = (connections || []).find(
    (c) => c?.provider === OPENCODE_GO_PROVIDER_ID && c?.isActive !== false && c?.id,
  );
  if (!connection) return null;
  const backoffKey = `${OPENCODE_GO_PROVIDER_ID}:${connection.id}`;
  if (catalogFetchInBackoff(backoffKey)) return null;
  try {
    const result = await loadOpencodeGoCatalog(connection);
    if (result?.models?.length) {
      clearCatalogFetchBackoff(backoffKey);
      return result.models;
    }
    noteCatalogFetchFailure(backoffKey);
  } catch {
    noteCatalogFetchFailure(backoffKey);
  }
  return null;
}

const capsForModel = (provider, model) => {
  const c = getCapabilitiesForModel(provider, model);
  return {
    vision: c.vision,
    search: c.search,
    reasoning: c.reasoning,
    contextWindow: c.contextWindow,
    maxOutput: c.maxOutput,
  };
};

// GET /api/models - Get models with aliases
export async function GET() {
  try {
    const [modelAliases, disabled, opencodeGoLive] = await Promise.all([
      getModelAliases(),
      getDisabledModels(),
      loadOpencodeGoModels(),
    ]);

    // Canonical alias storage is {alias → "provider/model"} (every other reader
    // filters by value — ModelSelectModal, /api/v1/models); index it once.
    const aliasByModel = {};
    for (const [a, full] of Object.entries(modelAliases)) aliasByModel[full] ??= a;

    // When OpenCode Go's subscription catalog answers, it replaces the static
    // registry rows (new models like iceman-contributor-free must appear here so
    // combo caps stop falling back to 200k/64k, and retired ids leave).
    const liveOpencodeGoModels = opencodeGoLive?.length
      ? (() => {
          const providerAlias = getProviderAlias(OPENCODE_GO_PROVIDER_ID) || OPENCODE_GO_PROVIDER_ID;
          const disabledList = disabled[providerAlias] || disabled[OPENCODE_GO_PROVIDER_ID] || [];
          return opencodeGoLive
            .filter((m) => !disabledList.includes(m.id))
            .map((m) => {
              const fullModel = `${OPENCODE_GO_PROVIDER_ID}/${m.id}`;
              const routedModel = `${providerAlias}/${m.id}`;
              const thinkingLevels = getThinkingLevels(OPENCODE_GO_PROVIDER_ID, m.id);
              return {
                provider: OPENCODE_GO_PROVIDER_ID,
                model: m.id,
                name: m.name || m.id,
                fullModel,
                routedModel,
                alias: aliasByModel[fullModel] || m.id,
                ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
                caps: capsForModel(OPENCODE_GO_PROVIDER_ID, m.id),
              };
            });
        })()
      : null;

    const models = AI_MODELS
      .filter((m) => {
        const providerId = ALIAS_TO_ID[m.provider] || m.provider;
        if (liveOpencodeGoModels && providerId === OPENCODE_GO_PROVIDER_ID) return false;
        const alias = getProviderAlias(m.provider) || m.provider;
        const list = disabled[alias] || disabled[m.provider] || [];
        return !list.includes(m.model);
      })
      .map((m) => {
        const fullModel = `${m.provider}/${m.model}`;
        const providerAlias = getProviderAlias(m.provider) || m.provider;
        const routedModel = `${providerAlias}/${m.model}`;
        const thinkingLevels = getThinkingLevels(m.provider, m.model);
        return {
          ...m,
          fullModel,
          routedModel,
          alias: aliasByModel[fullModel] || m.model,
          // Same per-model set /v1/models already publishes, so CLI-tool cards can
          // seed thinking levels instead of guessing them (Pi, opencode).
          ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
          caps: capsForModel(m.provider, m.model),
        };
      });
    if (liveOpencodeGoModels) models.push(...liveOpencodeGoModels);

    // Custom models ride along; their stored caps override the name heuristic.
    // A custom row whose provider alias routes to an already-listed model is a
    // pure shadow: the real entry wins (and is listed first), but this row would
    // land later with the same routedModel key and the client's last-write-wins
    // map then serves its thinner caps (a pre-registry "add custom model" row
    // stores {vision, reasoning} only — no contextWindow). Drop the shadow and
    // resolve the survivors' provider id, not the UI alias: the capability
    // tables are keyed by provider id, and an alias like `ocg` misses the
    // provider-scoped entries and falls back to the generic patterns.
    const seenFull = new Set(models.map((m) => m.fullModel));
    const seenRouted = new Set(models.map((m) => m.routedModel));
    const customModels = (await getCustomModels()).filter((m) => {
      if (!m?.id || (m.kind || m.type || "llm") !== "llm") return false;
      if (seenRouted.has(`${m.providerAlias}/${m.id}`)) return false;
      return !seenFull.has(`${m.providerAlias}/${m.id}`);
    });
    for (const m of customModels) {
      const fullModel = `${m.providerAlias}/${m.id}`;
      const providerId = ALIAS_TO_ID[m.providerAlias] || m.providerAlias;
      const c = getCapabilitiesForModel(providerId, m.id);
      const thinkingLevels = getThinkingLevels(providerId, m.id);
      models.push({
        provider: m.providerAlias,
        model: m.id,
        name: m.name || m.id,
        fullModel,
        routedModel: fullModel,
        alias: aliasByModel[fullModel] || m.id,
        ...(Array.isArray(thinkingLevels) && thinkingLevels.length > 0 ? { thinking_levels: thinkingLevels } : {}),
        caps: {
          vision: c.vision,
          search: c.search,
          reasoning: c.reasoning,
          contextWindow: c.contextWindow,
          maxOutput: c.maxOutput,
          ...(m.caps || {}),
        },
      });
    }

    return NextResponse.json({ models });
  } catch (error) {
    console.log("Error fetching models:", error);
    return NextResponse.json({ error: "Failed to fetch models" }, { status: 500 });
  }
}

// PUT /api/models - Update model alias
export async function PUT(request) {
  try {
    const body = await request.json();
    const { model, alias } = body;

    if (!model || !alias) {
      return NextResponse.json({ error: "Model and alias required" }, { status: 400 });
    }

    const modelAliases = await getModelAliases();

    // Canonical direction: key=alias, value="provider/model". Reject stealing an
    // existing alias for a different model (same rule as PUT /api/models/alias).
    const existing = modelAliases[alias];
    if (existing && existing !== model) {
      return NextResponse.json({
        error: `Alias "${alias}" already points to ${existing} — delete it before reusing the name for ${model}`,
      }, { status: 400 });
    }

    await setModelAlias(alias, model);

    return NextResponse.json({ success: true, model, alias });
  } catch (error) {
    console.log("Error updating alias:", error);
    return NextResponse.json({ error: "Failed to update alias" }, { status: 500 });
  }
}
