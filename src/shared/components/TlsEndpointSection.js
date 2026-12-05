"use client";

import PropTypes from "prop-types";
import Toggle from "./Toggle";
import TlsCertificateInput from "./TlsCertificateInput";

/**
 * The whole per-endpoint TLS block: title, CA input (paste / file / drop) and
 * the skip-verification escape hatch. Shared by every compatible-node modal so
 * the warning copy and disabled behaviour cannot drift apart.
 */
export default function TlsEndpointSection({ id, ca, insecure, onCaChange, onInsecureChange }) {
  return (
    <div className="bg-sidebar/50 p-4 rounded-lg border border-accent/20 flex flex-col gap-3">
      <div>
        <h3 className="font-semibold text-sm">TLS / Certificate</h3>
        <p className="text-xs text-text-muted mt-1">
          For private-CA or self-signed HTTPS endpoints. A CA keeps full verification (chain + hostname).
        </p>
      </div>
      <TlsCertificateInput id={id} value={ca} onChange={onCaChange} disabled={insecure} />
      <Toggle
        checked={insecure}
        onChange={onInsecureChange}
        label="Skip certificate verification"
        description="Not recommended: this endpoint could be impersonated by anyone on the path."
        size="sm"
      />
      {insecure && (
        <p className="text-xs text-amber-500">
          Verification is off for this endpoint only. The CA above is kept but unused while this is on.
        </p>
      )}
    </div>
  );
}

TlsEndpointSection.propTypes = {
  id: PropTypes.string.isRequired,
  ca: PropTypes.string,
  insecure: PropTypes.bool,
  onCaChange: PropTypes.func.isRequired,
  onInsecureChange: PropTypes.func.isRequired,
};
