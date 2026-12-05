import { describe, expect, it } from "vitest";
import {
  MAX_TLS_CA_BYTES,
  derToPem,
  readCertificateFile,
} from "../../src/shared/utils/tlsCertificate.js";

const PEM = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";

describe("CA file picker parsing", () => {
  it("accepts a plain PEM file", async () => {
    const pem = await readCertificateFile(new File([PEM], "ca.pem"));
    expect(pem).toBe(PEM.trim());
  });

  it("accepts Windows CRLF + UTF-8 BOM PEM", async () => {
    const win = "\uFEFF" + PEM.replace(/\n/g, "\r\n");
    const pem = await readCertificateFile(new File([win], "ca.cer"));
    expect(pem).toBe(PEM.trim());
  });

  it("keeps every certificate in a chain", async () => {
    const chain = `${PEM}${PEM}`;
    const pem = await readCertificateFile(new File([chain], "chain.pem"));
    expect(pem.match(/BEGIN CERTIFICATE/g)).toHaveLength(2);
  });

  it("converts DER input to PEM", async () => {
    const der = new Uint8Array([0x30, 0x82, 0x01, 0x02, 0x03, 0x04]);
    const pem = await readCertificateFile(new File([der], "ca.der"));
    expect(pem.startsWith("-----BEGIN CERTIFICATE-----")).toBe(true);
    expect(pem.trim().endsWith("-----END CERTIFICATE-----")).toBe(true);

    const body = pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, "");
    expect(Buffer.from(body, "base64")).toEqual(Buffer.from(der));
  });

  it("rejects files that contain no certificate", async () => {
    await expect(readCertificateFile(new File(["hello world"], "notes.txt")))
      .rejects.toThrow(/No X\.509 certificate found/);
  });

  it("rejects non-DER binary blobs", async () => {
    const blob = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    await expect(readCertificateFile(new File([blob], "image.png")))
      .rejects.toThrow(/No X\.509 certificate found/);
  });

  it("rejects oversized files before parsing", async () => {
    const big = new Uint8Array(MAX_TLS_CA_BYTES * 2 + 1);
    big[0] = 0x30;
    await expect(readCertificateFile(new File([big], "huge.cer")))
      .rejects.toThrow(/larger than/);
  });

  it("only treats ASN.1 SEQUENCE input as DER", () => {
    expect(derToPem(new Uint8Array([0x31, 0x00, 0x00, 0x00]))).toBe(null);
    expect(derToPem(new Uint8Array([0x30, 0x00, 0x00, 0x00]))).not.toBe(null);
    expect(derToPem(new Uint8Array([0x30, 0x00]))).toBe(null);
  });

  // Windows PowerShell 5.1 writes `>` redirections as UTF-16LE, so
  // `certutil -encode ... > ca.pem` / `Export-Certificate` output is not valid
  // UTF-8 and File.text() mangles it. Without the BOM branch the user gets
  // "No X.509 certificate found" for a perfectly good PEM.
  const toUtf16 = (text, littleEndian) => {
    const out = new Uint8Array(2 + text.length * 2);
    out[0] = littleEndian ? 0xff : 0xfe;
    out[1] = littleEndian ? 0xfe : 0xff;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      out[2 + i * 2] = littleEndian ? code & 0xff : code >> 8;
      out[3 + i * 2] = littleEndian ? code >> 8 : code & 0xff;
    }
    return out;
  };

  it("accepts a UTF-16LE PEM (PowerShell redirect on Windows)", async () => {
    const trimmed = PEM.trim();
    const pem = await readCertificateFile(new File([toUtf16(trimmed, true)], "ps-ca.pem"));
    expect(pem).toBe(trimmed);
  });

  it("accepts a UTF-16BE PEM too", async () => {
    const trimmed = PEM.trim();
    const pem = await readCertificateFile(new File([toUtf16(trimmed, false)], "ps-ca-be.pem"));
    expect(pem).toBe(trimmed);
  });
});
