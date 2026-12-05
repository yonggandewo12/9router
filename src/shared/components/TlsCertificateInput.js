"use client";

import { useRef, useState } from "react";
import PropTypes from "prop-types";
import Button from "@/shared/components/Button";
import { cn } from "@/shared/utils/cn";
import { readCertificateFile } from "@/shared/utils/tlsCertificate";

/**
 * Trusted-CA editor used by the compatible-node modals.
 *
 * Accepts a pasted PEM or a file picked / dropped from disk. Files are parsed
 * locally (PEM with BOM/CRLF, or DER converted to PEM) — nothing is uploaded
 * until the node is saved.
 */
export default function TlsCertificateInput({ id, value, onChange, disabled = false }) {
  const inputRef = useRef(null);
  const [fileName, setFileName] = useState("");
  const [error, setError] = useState(null);
  const [dragging, setDragging] = useState(false);

  const loadFile = async (file) => {
    if (!file || disabled) return;
    setError(null);
    setFileName(file.name || "");
    try {
      const pem = await readCertificateFile(file);
      onChange(pem);
    } catch (err) {
      setError(err.message || "Could not read the selected file.");
    }
  };

  const handleDrop = (event) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer?.files?.[0];
    if (file) void loadFile(file);
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-sm font-medium text-text-main">
          Trusted CA (PEM or DER, optional)
        </label>
        <Button
          type="button"
          size="xs"
          variant="secondary"
          disabled={disabled}
          onClick={() => inputRef.current?.click()}
        >
          Choose file…
        </Button>
        <input
          ref={inputRef}
          id={`${id}-file`}
          type="file"
          className="hidden"
          accept=".pem,.crt,.cer,.der,.txt,application/x-pem-file,application/x-x509-ca-cert"
          disabled={disabled}
          onChange={(event) => {
            const file = event.target.files?.[0];
            // Reset so re-picking the same file fires onChange again.
            event.target.value = "";
            if (file) void loadFile(file);
          }}
        />
      </div>
      <textarea
        id={id}
        value={value}
        onChange={(event) => {
          setError(null);
          onChange(event.target.value);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        disabled={disabled}
        rows={4}
        spellCheck={false}
        placeholder={"-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----"}
        className={cn(
          "w-full py-2.5 px-3 text-xs font-mono text-text-main bg-surface-2 rounded-[10px] border",
          "border-transparent placeholder-text-muted/70 focus:outline-none focus:ring-2 focus:ring-brand-500/30",
          "focus:border-brand-500/40 transition-all duration-150 ease-out",
          "disabled:opacity-50 disabled:cursor-not-allowed",
          dragging && "ring-2 ring-brand-500/40 border-brand-500/40"
        )}
      />
      <p className="text-xs text-text-muted">
        Paste the issuing CA (or the self-signed certificate itself), pick a file, or drop one here.
        Chains with several certificates are fine. The certificate is added to your system trust store,
        so chain and hostname stay verified. Leave empty to use the system trust store alone.
      </p>
      {fileName && !error && value && (
        <p className="text-xs text-text-muted">Loaded from {fileName}</p>
      )}
      {error && <p className="text-xs text-red-500">{error}</p>}
    </div>
  );
}

TlsCertificateInput.propTypes = {
  id: PropTypes.string.isRequired,
  value: PropTypes.string,
  onChange: PropTypes.func.isRequired,
  disabled: PropTypes.bool,
};

