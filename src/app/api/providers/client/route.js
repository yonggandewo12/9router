import { NextResponse } from "next/server";
import { getAdapter } from "@/lib/db/driver.js";
import { parseJson } from "@/lib/db/helpers/jsonCol.js";
import { backfillCodexEmails } from "@/lib/oauth/providers";
import { USAGE_APIKEY_PROVIDERS, USAGE_SUPPORTED_PROVIDERS } from "@/shared/constants/providers";
import { sanitizeProviderDataField } from "@/lib/providerConnectionResponse";

const SAFE_FIELDS = [
  "id", "provider", "authType", "name", "email", "displayName",
  "priority", "globalPriority", "isActive", "defaultModel",
  "testStatus", "lastError", "lastErrorAt", "errorCode",
  "expiresAt", "lastUsedAt", "consecutiveUseCount",
  "createdAt", "updatedAt",
];

const SAFE_PSD_FIELDS = [
  "baseUrl", "azureEndpoint", "deployment", "apiVersion", "accountId",
  "region", "projectId", "resourceUrl", "proxyPoolId",
  "connectionProxyEnabled", "connectionProxyUrl", "connectionNoProxy",
  "githubLogin", "githubName", "githubEmail", "githubUserId",
  "username", "firstName", "lastName", "authMethod", "authKind",
  "profileArn",
];

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 500;

function maskName(name) {
  if (typeof name !== "string" || name.length <= 16) return name;
  if (/[a-zA-Z0-9_-]{32,}/.test(name)) return `${name.slice(0, 8)}***`;
  return name;
}

function rowToConnection(row) {
  const extra = parseJson(row.data, {});
  return {
    ...extra,
    id: row.id,
    provider: row.provider,
    authType: row.authType,
    name: row.name,
    email: row.email,
    priority: row.priority,
    isActive: row.isActive == null ? true : row.isActive === 1 || row.isActive === true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sanitize(c) {
  const safe = {};
  for (const f of SAFE_FIELDS) if (c[f] !== undefined) safe[f] = c[f];
  if (safe.name) safe.name = maskName(safe.name);
  if (c.providerSpecificData) {
    const psd = {};
    for (const f of SAFE_PSD_FIELDS) {
      if (c.providerSpecificData[f] !== undefined) psd[f] = sanitizeProviderDataField(f, c.providerSpecificData[f]);
    }
    safe.providerSpecificData = psd;
  }
  return safe;
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function placeholders(values) {
  return values.map(() => "?").join(", ");
}

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const provider = searchParams.get("provider") || "all";
    const accountStatus = searchParams.get("accountStatus") || "all";
    const sort = searchParams.get("sort") || "priority";
    const page = parsePositiveInt(searchParams.get("page"), 1);
    const pageSize = Math.min(parsePositiveInt(searchParams.get("pageSize"), DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE);

    const db = await getAdapter();
    const eligibleWhere = `provider IN (${placeholders(USAGE_SUPPORTED_PROVIDERS)}) AND (authType = 'oauth' OR authType = 'mcode-lease' OR provider IN (${placeholders(USAGE_APIKEY_PROVIDERS)}))`;
    const eligibleParams = [...USAGE_SUPPORTED_PROVIDERS, ...USAGE_APIKEY_PROVIDERS];

    const providerOptions = db.all(
      `SELECT DISTINCT provider FROM providerConnections WHERE ${eligibleWhere} ORDER BY provider ASC`,
      eligibleParams,
    ).map((row) => row.provider);

    const eligibleRow = db.get(
      `SELECT COUNT(*) AS total FROM providerConnections WHERE ${eligibleWhere}`,
      eligibleParams,
    );
    const eligibleConnections = eligibleRow?.total || 0;

    const filteredWhere = [eligibleWhere];
    const filteredParams = [...eligibleParams];
    if (provider !== "all") {
      filteredWhere.push("provider = ?");
      filteredParams.push(provider);
    }
    const providerFilteredRow = db.get(
      `SELECT COUNT(*) AS total FROM providerConnections WHERE ${filteredWhere.join(" AND ")}`,
      filteredParams,
    );
    const providerFilteredConnections = providerFilteredRow?.total || 0;

    const pageWhere = [...filteredWhere];
    const pageParams = [...filteredParams];
    if (accountStatus === "active") pageWhere.push("COALESCE(isActive, 1) = 1");
    else if (accountStatus === "inactive") pageWhere.push("COALESCE(isActive, 1) = 0");

    const orderBy = sort === "provider"
      ? `CASE provider ${USAGE_SUPPORTED_PROVIDERS.map((_, index) => `WHEN ? THEN ${index}`).join(" ")} ELSE ${USAGE_SUPPORTED_PROVIDERS.length} END ASC, provider ASC, CASE WHEN priority IS NULL THEN ${Number.MAX_SAFE_INTEGER} ELSE priority END ASC, id ASC`
      : `CASE WHEN priority IS NULL THEN ${Number.MAX_SAFE_INTEGER} ELSE priority END ASC, provider ASC, id ASC`;
    const orderParams = sort === "provider" ? USAGE_SUPPORTED_PROVIDERS : [];

    const totalRow = db.get(
      `SELECT COUNT(*) AS total FROM providerConnections WHERE ${pageWhere.join(" AND ")}`,
      pageParams,
    );
    const total = totalRow?.total || 0;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const currentPage = Math.min(page, totalPages);
    const offset = (currentPage - 1) * pageSize;

    // Only the current page's JSON column is read and parsed. Counts, provider
    // options, filtering, ordering and pagination stay in SQLite.
    const rows = db.all(
      `SELECT * FROM providerConnections WHERE ${pageWhere.join(" AND ")} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [...pageParams, ...orderParams, pageSize, offset],
    );

    // Preserve the legacy one-time Codex metadata migration without making a
    // full connection scan part of the pagination request's critical path.
    void backfillCodexEmails().catch(() => {});

    return NextResponse.json({
      connections: rows.map(rowToConnection).map(sanitize),
      providerOptions,
      pagination: {
        page: currentPage,
        pageSize,
        total,
        totalPages,
      },
      totals: {
        eligibleConnections,
        providerFilteredConnections,
      },
    });
  } catch (error) {
    console.log("Error fetching providers for client:", error);
    return NextResponse.json({ error: "Failed to fetch providers" }, { status: 500 });
  }
}
