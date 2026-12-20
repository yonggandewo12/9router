// Shared wiring for loading an OpenCode Go connection's live catalog.
//
// /v1/models, the dashboard provider catalog and /api/models all need the same
// proxy, OAuth-refresh and overlay-account handling around resolveOpencodeGoModels;
// keeping it here avoids three drifting copies of the refresh/persist flow.

import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { resolveOpencodeGoModels } from "open-sse/services/opencodeGoModels.js";
import { refreshOpencodeToken } from "open-sse/services/tokenRefresh/providers.js";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { pruneLiveCapabilitiesAccounts } from "open-sse/providers/liveCapabilities.js";

export const OPENCODE_GO_PROVIDER_ID = "opencode-go";

export function pruneOpencodeGoCapabilityAccounts(connections) {
  pruneLiveCapabilitiesAccounts(
    OPENCODE_GO_PROVIDER_ID,
    new Set((connections || []).filter((c) => c?.provider === OPENCODE_GO_PROVIDER_ID && c?.id).map((c) => c.id)),
  );
}

export async function loadOpencodeGoCatalog(connection, options = {}) {
  const proxyOptions = await resolveConnectionProxyConfig(connection?.providerSpecificData || {});
  return resolveOpencodeGoModels(connection, {
    proxyOptions,
    forceRefresh: options.forceRefresh === true,
    refreshAccessToken: (refreshToken) => refreshOpencodeToken(refreshToken, console, proxyOptions),
    onCredentialsRefreshed: async (refreshed) => {
      const providerSpecificData = refreshed.providerSpecificData;
      await updateProviderCredentials(connection.id, {
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken || connection.refreshToken,
        expiresIn: refreshed.expiresIn,
        ...(providerSpecificData ? {
          providerSpecificData,
          existingProviderSpecificData: connection.providerSpecificData || {},
        } : {}),
      });
      connection.accessToken = refreshed.accessToken;
      if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
      if (providerSpecificData) {
        connection.providerSpecificData = { ...(connection.providerSpecificData || {}), ...providerSpecificData };
      }
    },
  });
}
