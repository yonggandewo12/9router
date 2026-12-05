// Per-endpoint TLS policy for compatible LLM nodes.
//
// `tlsCa` trusts a private CA for this endpoint only, ON TOP of the system store
// (chain + hostname stay verified — see open-sse/utils/tlsTrust.js for why the CA
// has to be appended rather than passed alone); `tlsInsecure` skips verification
// for this endpoint. Both are stored on the provider node and copied onto its
// connections so the runtime finds them in `providerSpecificData`.
//
// The value is pasted text (never a file path), so there is no OS-specific path
// handling here: Windows/macOS/Linux all work the same way. The platform
// differences that do exist are text encodings a paste or an export can carry —
// UTF-8 BOM, CRLF endings, literal "\n" escapes, UTF-16 files converted in the
// browser — and they are normalised away by the shared tlsTrust normalizer.

import { X509Certificate } from "node:crypto";
import { normalizeCaPem } from "../../../open-sse/utils/tlsTrust.js";

export const MAX_TLS_CA_PEM_BYTES = 32 * 1024;

// Same block shape the dashboard parser and the runtime accept (CERTIFICATE,
// X509 CERTIFICATE, TRUSTED CERTIFICATE). Diverging here is how a certificate the
// client loaded gets rejected by the server with a "must be a PEM certificate"
// message the user cannot act on.
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*CERTIFICATE-----[\s\S]*?-----END [A-Z0-9 ]*CERTIFICATE-----/g;

// A PEM header alone does not prove the body parses. X509Certificate rejects
// broken base64/ASN.1 up front; that matters most on Bun, whose fetch reports a
// malformed CA as "Was there a typo in the url or port?".
function assertParses(pem) {
  const blocks = pem.match(PEM_BLOCK) || [];
  if (!blocks.length) throw new Error("TLS CA must be a PEM certificate (BEGIN/END CERTIFICATE)");
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw new Error("TLS CA contains a certificate that could not be parsed");
    }
  }
}

const utf8Length = (text) => new TextEncoder().encode(text).length;

/**
 * Normalize a CA value coming from the dashboard.
 * Returns undefined for "not provided" (leave stored value untouched), null for
 * "cleared", or the PEM text. Throws a user-facing message on invalid input.
 */
export function normalizeTlsCaInput(value) {
  if (value === undefined || value === null) return value === null ? null : undefined;
  const pem = normalizeCaPem(value);
  if (!pem) return null;
  if (utf8Length(pem) > MAX_TLS_CA_PEM_BYTES) {
    throw new Error("TLS CA certificate is too large");
  }
  assertParses(pem);
  return pem;
}

/**
 * Validate TLS fields inside a providerSpecificData patch coming from the API.
 * Returns the patch with normalized values; throws a user-facing message.
 */
export function normalizeTlsPatch(providerSpecificData) {
  if (!providerSpecificData || typeof providerSpecificData !== "object") return providerSpecificData;
  const patch = { ...providerSpecificData };
  // GET /api/providers returns tlsCaSummary (a size/fingerprint descriptor, never the
  // PEM). A form that echoes its loaded object back must not persist that summary —
  // strip it before the early return, otherwise a non-TLS patch stores it.
  delete patch.tlsCaSummary;
  if (!("tlsCa" in patch) && !("tlsInsecure" in patch)) {
    return patch;
  }
  const insecure = patch.tlsInsecure === true;
  if ("tlsInsecure" in patch) patch.tlsInsecure = insecure;
  if ("tlsCa" in patch) {
    if (!insecure) {
      patch.tlsCa = normalizeTlsCaInput(patch.tlsCa);
    } else {
      // Skip-verification is on, so the CA is unused at runtime
      // (tlsTrust.buildTlsConnectOptions ignores it) — but it stays stored. The
      // modal sends both fields on every save, and clearing the CA here would mean
      // turning the switch off again silently loses the certificate the user
      // pasted. A value that does not parse is dropped rather than rejected, since
      // refusing the save would block the escape hatch the flag exists for.
      try {
        patch.tlsCa = normalizeTlsCaInput(patch.tlsCa) ?? null;
      } catch {
        // Unusable paste (oversized, non-PEM): leave the stored certificate
        // untouched instead of wiping it. Writing null here is how a single
        // toggle used to destroy a CA the user could no longer re-enter.
        delete patch.tlsCa;
      }
    }
  }
  return patch;
}
