import { NextResponse } from "next/server";
import { normalizeTlsPatch } from "@/lib/network/tlsConfig";
import {
  getProviderConnectionById,
  getProxyPoolById,
  updateProviderConnection,
  deleteProviderConnection,
} from "@/models";
import { toProviderConnectionResponse, usesAwsCredentialForm, isSensitiveField } from "@/lib/providerConnectionResponse";

function normalizeProxyConfig(body = {}) {
  const hasAnyProxyField =
    Object.prototype.hasOwnProperty.call(body, "connectionProxyEnabled") ||
    Object.prototype.hasOwnProperty.call(body, "connectionProxyUrl") ||
    Object.prototype.hasOwnProperty.call(body, "connectionNoProxy");

  if (!hasAnyProxyField) return { hasAnyProxyField: false };

  const enabled = body?.connectionProxyEnabled === true;
  const url = typeof body?.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
  const noProxy = typeof body?.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";

  if (enabled && !url) {
    return {
      hasAnyProxyField: true,
      error: "Connection proxy URL is required when connection proxy is enabled",
    };
  }

  return {
    hasAnyProxyField: true,
    connectionProxyEnabled: enabled,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy,
  };
}

async function normalizeProxyPoolUpdate(proxyPoolIdInput) {
  if (proxyPoolIdInput === undefined) {
    return { hasProxyPoolField: false, proxyPoolId: null };
  }

  if (proxyPoolIdInput === null || proxyPoolIdInput === "" || proxyPoolIdInput === "__none__") {
    return { hasProxyPoolField: true, proxyPoolId: null };
  }

  const proxyPoolId = String(proxyPoolIdInput).trim();
  if (!proxyPoolId) {
    return { hasProxyPoolField: true, proxyPoolId: null };
  }

  const proxyPool = await getProxyPoolById(proxyPoolId);
  if (!proxyPool) {
    return { hasProxyPoolField: true, error: "Proxy pool not found" };
  }

  return { hasProxyPoolField: true, proxyPoolId };
}

function shouldMergeProviderSpecificData(existing, incoming, hasLegacyProxy, hasProxyPoolField) {
  return existing !== undefined || incoming !== undefined || hasLegacyProxy || hasProxyPoolField;
}

const REDACTED = "[REDACTED]";
const SENSITIVE_QUERY_KEY = /(api[_-]?key|access[_-]?key|token|secret|password|passwd|credential|authorization|signature|sig|session|^auth$|^key$)/i;

function restoreUrlRedactions(existingValue, incomingValue) {
  let existingUrl;
  let incomingUrl;
  try {
    existingUrl = new URL(existingValue);
    incomingUrl = new URL(incomingValue);
  } catch {
    return incomingValue;
  }

  let changed = false;
  if (existingUrl.origin !== incomingUrl.origin) {
    for (const key of [...incomingUrl.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY.test(key) && incomingUrl.searchParams.get(key) === REDACTED) {
        incomingUrl.searchParams.delete(key);
        changed = true;
      }
    }
    return changed ? incomingUrl.toString() : incomingValue;
  }

  // Sanitization removes userinfo. An absent incoming userinfo is therefore
  // unchanged; an explicitly supplied replacement still wins.
  if (!incomingUrl.username && existingUrl.username) {
    incomingUrl.username = existingUrl.username;
    changed = true;
  }
  if (!incomingUrl.password && existingUrl.password) {
    incomingUrl.password = existingUrl.password;
    changed = true;
  }

  const existingSensitiveParams = new Map();
  for (const key of existingUrl.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEY.test(key) && !existingSensitiveParams.has(key)) {
      existingSensitiveParams.set(key, existingUrl.searchParams.getAll(key));
    }
  }

  const restoredParams = new URLSearchParams();
  const occurrences = new Map();
  for (const [key, value] of incomingUrl.searchParams) {
    const index = occurrences.get(key) || 0;
    occurrences.set(key, index + 1);
    let restoredValue = value;
    if (SENSITIVE_QUERY_KEY.test(key) && value === REDACTED) {
      const existingValues = existingSensitiveParams.get(key);
      if (existingValues?.[index] !== undefined) restoredValue = existingValues[index];
    }
    if (restoredValue !== value) changed = true;
    restoredParams.append(key, restoredValue);
  }
  // The sanitized form normally contains redacted placeholders. Also preserve
  // omitted sensitive parameters so editing an adjacent query value cannot
  // silently discard credentials the form was never allowed to read.
  for (const [key, values] of existingSensitiveParams) {
    if (incomingUrl.searchParams.has(key)) continue;
    for (const value of values) restoredParams.append(key, value);
    changed = true;
  }

  if (changed) incomingUrl.search = restoredParams.toString();
  return changed ? incomingUrl.toString() : incomingValue;
}

// Restore credentials that the dashboard received only as [REDACTED]. This is
// deliberately a transform of the incoming patch, not a merge: omitted ordinary
// fields must remain deletable. Arrays use stable ids when available and index
// matching as a fallback for legacy entries without ids.
export function restoreProviderDataRedactions(existing, incoming, key = "") {
  if (incoming === REDACTED && isSensitiveField(key)) {
    return existing !== undefined ? existing : incoming;
  }

  if (Array.isArray(incoming)) {
    const existingArray = Array.isArray(existing) ? existing : [];
    return incoming.map((entry, index) => {
      let matched;
      if (entry && typeof entry === "object" && entry.id !== undefined) {
        matched = existingArray.find((candidate) => (
          candidate && typeof candidate === "object" && candidate.id === entry.id
        ));
      } else {
        matched = existingArray[index];
      }
      return restoreProviderDataRedactions(matched, entry, key);
    });
  }

  if (incoming && typeof incoming === "object") {
    const existingObject = existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {};
    return Object.fromEntries(Object.entries(incoming).map(([nestedKey, value]) => [
      nestedKey,
      restoreProviderDataRedactions(existingObject[nestedKey], value, nestedKey),
    ]));
  }

  if (typeof incoming === "string" && typeof existing === "string" && /(url|endpoint)$/i.test(key)) {
    return restoreUrlRedactions(existing, incoming);
  }
  return incoming;
}

// GET /api/providers/[id] - Get single connection
export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    return NextResponse.json({ connection: toProviderConnectionResponse(connection) });
  } catch (error) {
    console.log("Error fetching connection:", error);
    return NextResponse.json({ error: "Failed to fetch connection" }, { status: 500 });
  }
}

// PUT /api/providers/[id] - Update connection
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const {
      name,
      priority,
      globalPriority,
      defaultModel,
      isActive,
      apiKey,
      testStatus,
      lastError,
      lastErrorAt,
      providerSpecificData
    } = body;

    const existing = await getProviderConnectionById(id);
    if (!existing) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    const proxyConfig = normalizeProxyConfig(body);
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    let tlsProviderSpecificData = providerSpecificData;
    if (providerSpecificData && typeof providerSpecificData === "object") {
      try {
        tlsProviderSpecificData = normalizeTlsPatch(providerSpecificData);
      } catch (error) {
        return NextResponse.json({ error: error.message }, { status: 400 });
      }
    }

    const proxyPoolResult = await normalizeProxyPoolUpdate(body.proxyPoolId);
    if (proxyPoolResult.error) {
      return NextResponse.json({ error: proxyPoolResult.error }, { status: 400 });
    }

    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (priority !== undefined) updateData.priority = priority;
    if (globalPriority !== undefined) updateData.globalPriority = globalPriority;
    if (defaultModel !== undefined) updateData.defaultModel = defaultModel;
    if (isActive !== undefined) updateData.isActive = isActive;
    if (apiKey && existing.authType === "apikey") updateData.apiKey = apiKey;
    if (testStatus !== undefined) updateData.testStatus = testStatus;
    if (lastError !== undefined) updateData.lastError = lastError;
    if (lastErrorAt !== undefined) updateData.lastErrorAt = lastErrorAt;

    let mergeProviderSpecificData;
    let deleteProviderSpecificData;
    if (
      shouldMergeProviderSpecificData(
        existing.providerSpecificData,
        tlsProviderSpecificData,
        proxyConfig.hasAnyProxyField,
        proxyPoolResult.hasProxyPoolField
      )
    ) {
      const providerSpecificDataPatch = { ...(tlsProviderSpecificData || {}) };
      deleteProviderSpecificData = [];
      const isAwsCredential = usesAwsCredentialForm(existing.provider);
      // The edit form cannot read the stored token back. An empty password field means
      // keep the saved credential; null explicitly removes it.
      if (isAwsCredential && providerSpecificData?.sessionToken === "") {
        delete providerSpecificDataPatch.sessionToken;
      }
      if (isAwsCredential && providerSpecificData?.sessionToken === null) {
        delete providerSpecificDataPatch.sessionToken;
        deleteProviderSpecificData.push("sessionToken");
      }

      if (proxyConfig.hasAnyProxyField) {
        providerSpecificDataPatch.connectionProxyEnabled = proxyConfig.connectionProxyEnabled;
        providerSpecificDataPatch.connectionProxyUrl = proxyConfig.connectionProxyUrl;
        providerSpecificDataPatch.connectionNoProxy = proxyConfig.connectionNoProxy;
      }

      if (proxyPoolResult.hasProxyPoolField) {
        if (proxyPoolResult.proxyPoolId === null) {
          deleteProviderSpecificData.push("proxyPoolId");
        } else {
          providerSpecificDataPatch.proxyPoolId = proxyPoolResult.proxyPoolId;
        }
      }

      // Merge only the patch inside the repository transaction. Merging the full
      // object here races concurrent region/proxy edits based on the same snapshot.
      mergeProviderSpecificData = providerSpecificDataPatch;
    }

    const updated = await updateProviderConnection(id, updateData, {
      mergeProviderSpecificData,
      deleteProviderSpecificData,
      restoreProviderSpecificData: restoreProviderDataRedactions,
    });

    return NextResponse.json({ connection: toProviderConnectionResponse(updated) });
  } catch (error) {
    console.log("Error updating connection:", error);
    return NextResponse.json({ error: "Failed to update connection" }, { status: 500 });
  }
}

// DELETE /api/providers/[id] - Delete connection
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;

    const deleted = await deleteProviderConnection(id);
    if (!deleted) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    try {
      const { invalidateClaudeAccountIdentity } = await import("open-sse/utils/claudeCloaking.js");
      invalidateClaudeAccountIdentity(id);
    } catch (error) {
      console.warn("Claude identity cache invalidation failed:", error?.name || "Error");
    }

    return NextResponse.json({ message: "Connection deleted successfully" });
  } catch (error) {
    console.log("Error deleting connection:", error);
    return NextResponse.json({ error: "Failed to delete connection" }, { status: 500 });
  }
}
