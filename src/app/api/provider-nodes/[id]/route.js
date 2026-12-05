import { NextResponse } from "next/server";
import { deleteCustomModelsByProvider, deleteModelAliasesForProvider, deleteProviderConnectionsByProvider, deleteProviderNode, enableModels, getProviderConnections, getProviderNodeById, getProviderNodes, updateProviderConnection, updateProviderNode } from "@/models";
import { findPrefixConflict } from "@/lib/providerPrefix";
import { isReservedProviderName } from "@/shared/constants/providers";
import { normalizeTlsPatch } from "@/lib/network/tlsConfig";

// PUT /api/provider-nodes/[id] - Update provider node
export async function PUT(request, { params }) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { name, prefix, apiType, baseUrl, tlsCa, tlsInsecure } = body;
    const node = await getProviderNodeById(id);

    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    if (!name?.trim()) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    if (!prefix?.trim()) {
      return NextResponse.json({ error: "Prefix is required" }, { status: 400 });
    }

    // Only a rename is checked: a node created before this rule can already wear
    // a name it should not have, and the owner still has to be able to fix its
    // URL or key. The DELETE guard keeps such a shared name from cascading.
    if (prefix.trim() !== node.prefix?.trim()) {
      const conflict = await findPrefixConflict(prefix, id);
      if (conflict) {
        return NextResponse.json({ error: conflict }, { status: 400 });
      }
    }

    // Only validate apiType for OpenAI Compatible nodes
    if (node.type === "openai-compatible" && (!apiType || !["chat", "responses"].includes(apiType))) {
      return NextResponse.json({ error: "Invalid OpenAI compatible API type" }, { status: 400 });
    }

    if (!baseUrl?.trim()) {
      return NextResponse.json({ error: "Base URL is required" }, { status: 400 });
    }

    let sanitizedBaseUrl = baseUrl.trim();
    
    // Sanitize Base URL for Anthropic Compatible
    if (node.type === "anthropic-compatible") {
      sanitizedBaseUrl = sanitizedBaseUrl.replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/messages")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -9); // remove /messages
      }
    }

    // Sanitize Base URL for Custom Embedding (strip trailing slash and /embeddings)
    if (node.type === "custom-embedding") {
      sanitizedBaseUrl = sanitizedBaseUrl.replace(/\/$/, "");
      if (sanitizedBaseUrl.endsWith("/embeddings")) {
        sanitizedBaseUrl = sanitizedBaseUrl.slice(0, -"/embeddings".length);
      }
    }

    const updates = {
      name: name.trim(),
      prefix: prefix.trim(),
      baseUrl: sanitizedBaseUrl,
    };

    if (node.type === "openai-compatible") {
      updates.apiType = apiType;
    }

    // Endpoint-level TLS policy. undefined keeps the stored value; null/"" clears
    // the CA. Validation happens before the node row changes so a bad PEM cannot
    // leave the node half-updated.
    let tlsPatch = {};
    try {
      const rawTls = {};
      if (tlsCa !== undefined) rawTls.tlsCa = tlsCa;
      if (tlsInsecure !== undefined) rawTls.tlsInsecure = tlsInsecure;
      tlsPatch = normalizeTlsPatch(rawTls) || {};
    } catch (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    Object.assign(updates, tlsPatch);

    const updated = await updateProviderNode(id, updates);

    const connections = await getProviderConnections({ provider: id });
    await Promise.all(connections.map((connection) => (
      updateProviderConnection(connection.id, {}, {
        mergeProviderSpecificData: {
          prefix: prefix.trim(),
          ...(node.type === "openai-compatible" ? { apiType } : {}),
          baseUrl: sanitizedBaseUrl,
          nodeName: updated.name,
          // Reader treats "" / undefined as "no private CA", so clearing the node
          // field also clears it on every connection under the node.
          // Presence is read off the validated patch: when the paste was unusable
          // normalizeTlsPatch drops the key, and the stored CA must survive on the
          // connections exactly as it does on the node row.
          ...(Object.prototype.hasOwnProperty.call(tlsPatch, "tlsCa") ? { tlsCa: tlsPatch.tlsCa || "" } : {}),
          ...(Object.prototype.hasOwnProperty.call(tlsPatch, "tlsInsecure") ? { tlsInsecure: tlsPatch.tlsInsecure === true } : {}),
        },
      })
    )));

    return NextResponse.json({ node: updated });
  } catch (error) {
    console.log("Error updating provider node:", error);
    return NextResponse.json({ error: "Failed to update provider node" }, { status: 500 });
  }
}

// A prefix joins the cascade only while it is still this node's own name. Create
// and edit refuse collisions (findPrefixConflict), but data written before that
// rule — or restored from a backup — can still share a name, and cascading under
// a shared one would delete a live provider's models and shortcuts. Claims are
// checked along the three paths a name reaches the wire: a built-in provider's
// own spellings, a sibling node's prefix (request-time resolution matches on
// node.prefix, and the custom-embedding card keys its rows on prefix alone), and
// a connection's prefix (what /v1/models advertises). Leaving a row behind is the
// cheaper mistake.
function prefixStillClaimed(prefix, nodeId, nodes, connections) {
  if (isReservedProviderName(prefix)) return true;
  const claimed = (name) => String(name || "").trim() === prefix;
  return nodes.some((node) => node.id !== nodeId && claimed(node.prefix))
    || connections.some((conn) => conn.provider !== nodeId && claimed(conn.providerSpecificData?.prefix));
}

// DELETE /api/provider-nodes/[id] - Delete provider node and its connections
export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const node = await getProviderNodeById(id);

    if (!node) {
      return NextResponse.json({ error: "Provider node not found" }, { status: 404 });
    }

    const nodeNames = [id];
    const prefix = node.prefix?.trim();
    if (prefix) {
      const [nodes, connections] = await Promise.all([getProviderNodes(), getProviderConnections()]);
      if (!prefixStillClaimed(prefix, id, nodes, connections)) nodeNames.push(prefix);
    }

    // Everything kv-scoped to this node must die with it, or the combo picker
    // shows ghost groups and shortcuts dangle on a dead provider. The node row
    // goes last: a cascade that throws mid-way would otherwise leave the
    // orphans behind an id that now 404s, with no way to retry.
    await deleteProviderConnectionsByProvider(id);
    await deleteCustomModelsByProvider(nodeNames);
    await deleteModelAliasesForProvider(nodeNames);
    for (const name of nodeNames) await enableModels(name, []); // empty ids = drop the whole row
    await deleteProviderNode(id);

    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error deleting provider node:", error);
    return NextResponse.json({ error: "Failed to delete provider node" }, { status: 500 });
  }
}
