// Resolve a writable data directory: DATA_DIR first, then ~/.9router, then
// tmpdir. Some installs point DATA_DIR at root-owned paths (e.g. /var/lib) that
// the server process cannot write browser profiles or runtime installs into.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let cached = null;

/**
 * The Windows location the CLI itself uses (`%APPDATA%\9router`, see
 * cli/src/cli/utils/dataDir.js). Without it the server wrote profiles and the
 * lazy runtime into `C:\Users\X\.9router` while NODE_PATH pointed at
 * `%APPDATA%\9router\runtime`, so playwright-core/wreq-js were re-downloaded on
 * every start and browser logins lost their profile.
 *
 * A directory that already exists wins over the default, so installs made before
 * this change keep their data instead of silently starting from empty.
 */
function windowsAppDataDir() {
  if (process.platform !== "win32") return null;
  const root = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(root, "9router");
}

// "Has data" beats "exists": the CLI creates %APPDATA%\9router on first run, so a
// bare existence check would hand an upgraded install an empty directory and
// silently abandon the browser logins and runtime it wrote to ~/.9router before.
function hasData(dir) {
  try {
    return ["browser-profiles", "runtime", "db", "logs"].some((entry) =>
      fs.existsSync(path.join(dir, entry)));
  } catch {
    return false;
  }
}

function candidateDirs() {
  const appData = windowsAppDataDir();
  const legacy = path.join(os.homedir(), ".9router");
  const ordered = [process.env.DATA_DIR];
  if (appData) {
    const legacyHasData = hasData(legacy);
    const appDataHasData = hasData(appData);
    if (legacyHasData && !appDataHasData) ordered.push(legacy, appData);
    else if (!legacyHasData && !appDataHasData && fs.existsSync(legacy) && !fs.existsSync(appData)) ordered.push(legacy, appData);
    else ordered.push(appData, legacy);
  } else {
    ordered.push(legacy);
  }
  ordered.push(path.join(os.tmpdir(), "9router"));
  return ordered.filter(Boolean);
}

export function getWritableDataDir() {
  if (cached) return cached;
  for (const base of candidateDirs()) {
    try {
      fs.mkdirSync(base, { recursive: true });
      fs.accessSync(base, fs.constants.W_OK);
      cached = base;
      return base;
    } catch {
      // Not writable — try the next candidate.
    }
  }
  cached = process.cwd();
  return cached;
}
