import fs from "node:fs";
import path from "path";
import os from "os";

const APP_NAME = "9router";

function defaultDir() {
  if (process.platform === "win32") {
    return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), APP_NAME);
  }
  return path.join(os.homedir(), `.${APP_NAME}`);
}

export function getDataDir() {
  const configured = process.env.DATA_DIR;
  if (!configured) return defaultDir();

  // On Windows, ignore Unix-style absolute paths (e.g. /var/lib/...) that come
  // from a Linux-targeted .env or Docker config — they are not valid here.
  if (process.platform === "win32" && /^\//.test(configured)) {
    console.warn(`[DATA_DIR] '${configured}' is a Unix path on Windows → fallback to default`);
    return defaultDir();
  }

  try {
    fs.mkdirSync(configured, { recursive: true });
    return configured;
  } catch (e) {
    // EACCES/EPERM are the classic permission cases. Windows adds a family of
    // "the path itself is not usable" errors (EINVAL for reserved names like
    // `nul` or illegal characters, ENOTDIR when a file sits mid-path, ENAMETOOLONG
    // past 260 chars, EROFS on a read-only volume) — a bad DATA_DIR in .env must
    // degrade to the default directory, not crash the service on boot.
    const UNUSABLE = ["EACCES", "EPERM", "EINVAL", "ENOTDIR", "ENAMETOOLONG", "EROFS", "ENOTSUP", "EBADF"];
    if (UNUSABLE.includes(e?.code)) {
      console.warn(`[DATA_DIR] '${configured}' not usable (${e?.code}) → fallback ${defaultDir()}`);
      return defaultDir();
    }
    throw e;
  }
}

export const DATA_DIR = getDataDir();
