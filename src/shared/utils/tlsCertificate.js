// Client-side parsing for the CA file picker.
//
// The dashboard accepts the two shapes people actually export from their OS
// trust tools:
//   - PEM text (.pem/.crt/.cer saved as Base64) — possibly with a UTF-8 BOM and
//     CRLF endings on Windows, possibly several certificates (a chain).
//   - DER binary (.cer/.der exported from Windows Certificate Manager defaults
//     to DER) — converted to PEM here so the server only ever stores PEM text.
//
// Nothing is uploaded while parsing: the file is read locally and only the PEM
// text is stored with the node.

export const MAX_TLS_CA_BYTES = 32 * 1024;

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*CERTIFICATE-----[\s\S]*?-----END [A-Z0-9 ]*CERTIFICATE-----/;

function utf8Size(text) {
  return new TextEncoder().encode(text).length;
}

function normalizePem(text) {
  const clean = String(text || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  return PEM_BLOCK.test(clean) ? clean : null;
}

function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Convert a DER-encoded X.509 certificate to PEM. Returns null when the input
 * is not an ASN.1 SEQUENCE (0x30), which filters out most non-certificate files
 * before they reach the TLS stack.
 */
export function derToPem(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 4 || bytes[0] !== 0x30) return null;
  const b64 = bytesToBase64(bytes);
  const body = b64.match(/.{1,64}/g)?.join("\n") || b64;
  return `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`;
}

function assertPemSize(pem) {
  if (utf8Size(pem) > MAX_TLS_CA_BYTES) {
    throw new Error(`The certificate is larger than ${Math.round(MAX_TLS_CA_BYTES / 1024)} KB after encoding.`);
  }
  return pem;
}

/**
 * Windows PowerShell 5.1 writes `>` redirections as UTF-16LE, so a PEM exported
 * with `certutil ... > ca.pem` or `Export-Certificate` is not valid UTF-8 text and
 * `File.text()` yields garbage. Recognise the BOMs and decode before assuming the
 * file is binary DER.
 */
function decodeUtf16Text(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.length < 4) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  return null;
}

/**
 * Read a browser File into normalized PEM text.
 * Throws user-facing Error messages; callers show them inline.
 */
export async function readCertificateFile(file) {
  if (!file) throw new Error("No file selected.");
  if (typeof file.size === "number" && file.size > MAX_TLS_CA_BYTES * 2) {
    throw new Error(`File is larger than ${Math.round((MAX_TLS_CA_BYTES * 2) / 1024)} KB.`);
  }

  let text = "";
  try {
    text = typeof file.text === "function" ? await file.text() : "";
  } catch {
    text = "";
  }
  const pem = normalizePem(text);
  if (pem) return assertPemSize(pem);

  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new Error("Could not read the selected file.");
  }
  // Second chance for text that only decodes as UTF-16 (PowerShell on Windows).
  const utf16 = decodeUtf16Text(buffer);
  if (utf16) {
    const utf16Pem = normalizePem(utf16);
    if (utf16Pem) return assertPemSize(utf16Pem);
  }
  const converted = derToPem(buffer);
  if (!converted) {
    throw new Error("No X.509 certificate found in this file. Export it as Base64 (PEM) or DER (.cer) and try again.");
  }
  return assertPemSize(converted);
}
