#!/usr/bin/env node

const { spawn, exec, execSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const https = require("https");
const net = require("net");
const os = require("os");

// Poll until the server accepts TCP connections on port, or timeout — avoids blind fixed waits.
function waitServerReady(port, { timeoutMs = 15000, intervalMs = 150 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tryConnect = () => {
      const socket = net.connect({ host: "127.0.0.1", port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => {
        socket.destroy();
        if (Date.now() >= deadline) return resolve(false);
        setTimeout(tryConnect, intervalMs);
      });
    };
    tryConnect();
  });
}

// Native spinner - no external dependency
function createSpinner(text) {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  let interval = null;
  let currentText = text;
  return {
    start() {
      if (process.stdout.isTTY) {
        process.stdout.write(`\r${frames[0]} ${currentText}`);
        interval = setInterval(() => {
          process.stdout.write(`\r${frames[i++ % frames.length]} ${currentText}`);
        }, 80);
      }
      return this;
    },
    stop() {
      if (interval) {
        clearInterval(interval);
        interval = null;
      }
      if (process.stdout.isTTY) {
        process.stdout.write("\r\x1b[K");
      }
    },
    succeed(msg) {
      this.stop();
      console.log(`✅ ${msg}`);
    },
    fail(msg) {
      this.stop();
      console.log(`❌ ${msg}`);
    }
  };
}

const pkg = require("./package.json");
const {
  getPidFilePath,
  writePidRecord,
  readPidRecord,
  removePidRecordIfOwner,
  stopRecordedInstance,
  isPortInUse,
  waitForPidsExit,
} = require("./src/cli/utils/launcherProcess");
const { ensureSqliteRuntime, buildEnvWithRuntime } = require("./hooks/sqliteRuntime");
const { ensureTrayRuntime } = require("./hooks/trayRuntime");
const { getDataDir } = require("./src/cli/utils/dataDir");
const args = process.argv.slice(2);

// Subcommands (`9router xai video …`) run against an already-running gateway
// and bypass the launcher flow (no runtime self-heal, no server spawn).
if (args[0] === "xai" && args[1] === "video") {
  const { run } = require("./src/cli/commands/xaiVideo");
  run(args.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

// Headless daemon verbs: manage the background server without the interactive
// launcher (which always kill-and-starts on launch).
if (args[0] === "start" || args[0] === "stop" || args[0] === "status") {
  const { runDaemon } = require("./src/cli/commands/daemon");
  runDaemon(args[0], args.slice(1))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

// `9router-proxy connect <url>` configures local CLI tools against a remote server, and
// `9router-proxy show` prints what they're currently set to — no local server, no
// runtime deps. Usable via `npx 9router-proxy …`.
if (args[0] === "connect" || args[0] === "show") {
  const { run } = require(args[0] === "show" ? "./src/cli/commands/show" : "./src/cli/commands/connect");
  run(args.slice(1))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`❌ ${err?.message || err}`);
      process.exit(1);
    });
  return;
}

// Self-heal runtime deps only for an actual interactive launch. Requiring this
// file from tests must never install or start anything.
if (require.main === module) {
  try { ensureSqliteRuntime({ silent: true }); } catch {}
  try { ensureTrayRuntime({ silent: true }); } catch {}
}

// Configuration constants
const APP_NAME = pkg.name; // Use from package.json
const INSTALL_CMD_LATEST = `npm i -g ${APP_NAME}@latest --prefer-online`;

const DEFAULT_PORT = 20128;
const DEFAULT_HOST = "0.0.0.0";

// First non-internal IPv4 — the address remote peers actually reach when bound to 0.0.0.0.
function getLanIp() {
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === "IPv4" && !i.internal) return i.address;
    }
  }
  return null;
}

// Local URL stays "localhost"; warn separately when bound to all interfaces (network-exposed).
function getDisplayHost() {
  return host === DEFAULT_HOST ? "localhost" : host;
}
const MAX_PORT_ATTEMPTS = 10;
// Upper bound for waiting on killed processes. The wait returns as soon as the
// condition holds, so the common case costs nothing.
const PROCESS_EXIT_WAIT_MS = 1000;

// Parse arguments
let port = DEFAULT_PORT;
let host = DEFAULT_HOST;
let noBrowser = false;
let skipUpdate = false;
let showLog = false;
let trayMode = false;

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--port" || args[i] === "-p") {
    port = parseInt(args[i + 1], 10) || DEFAULT_PORT;
    i++;
  } else if (args[i] === "--host" || args[i] === "-H") {
    host = args[i + 1] || DEFAULT_HOST;
    i++;
  } else if (args[i] === "--no-browser" || args[i] === "-n") {
    noBrowser = true;
  } else if (args[i] === "--log" || args[i] === "-l") {
    showLog = true;
  } else if (args[i] === "--skip-update") {
    skipUpdate = true;
  } else if (args[i] === "--tray" || args[i] === "-t") {
    trayMode = true;
    process.env.TRAY_MODE = "1";
  } else if (args[i] === "--help" || args[i] === "-h") {
    console.log(`
Usage: ${APP_NAME} [options]

Options:
  -p, --port <port>   Port to run the server (default: ${DEFAULT_PORT})
  -H, --host <host>   Host to bind (default: ${DEFAULT_HOST})
  -n, --no-browser    Don't open browser automatically
  -l, --log           Show server logs (default: hidden)
  -t, --tray          Run in system tray mode (background)
  --skip-update       Skip auto-update check
  -h, --help          Show this help message
  -v, --version       Show version

Commands:
  start               Start the server in the background (headless)
  stop                Stop the background server
  status              Show background server status
  connect <server-url> Configure Claude Code for a remote 9router server
                      (npx 9router-proxy connect http://host:20128 — no install needed)
  show [tool…]        Show each CLI tool's current 9router config and models
                      (e.g. 9router-proxy show claude)
  xai video --prompt "..." --output video.mp4
                      Generate a Grok Imagine video via the running gateway
                      (see: ${APP_NAME} xai video --help)
`);
    process.exit(0);
  } else if (args[i] === "--version" || args[i] === "-v") {
    console.log(pkg.version);
    process.exit(0);
  }
}

// Auto-relaunch after update: detached process has no TTY → fallback to tray
if (skipUpdate && !trayMode && !process.stdin.isTTY) {
  trayMode = true;
  process.env.TRAY_MODE = "1";
}

// Always use Node.js runtime with absolute path
const RUNTIME = process.execPath;

// Compare semver versions: returns 1 if a > b, -1 if a < b, 0 if equal
function compareVersions(a, b) {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (partsA[i] > partsB[i]) return 1;
    if (partsA[i] < partsB[i]) return -1;
  }
  return 0;
}

function commandLineForPid(pid) {
  try {
    if (process.platform === "win32") {
      return execSync(`powershell -NoProfile -NonInteractive -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine"`, {
        encoding: "utf8", windowsHide: true, timeout: 3000,
      }).trim();
    }
    return execSync(`ps -p ${pid} -o command=`, { encoding: "utf8", timeout: 3000 }).trim();
  } catch {
    return "";
  }
}

// Kill PID from file only when the live process still has the expected identity.
function killByPidFile(pidFile, matchesCommand, {
  lookupCommand = commandLineForPid,
  killPid = (pid) => {
    if (process.platform === "win32") {
      execSync(`taskkill /F /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 3000 });
    } else {
      process.kill(pid, "SIGKILL");
    }
  },
  removeFile = (file) => fs.unlinkSync(file),
} = {}) {
  try {
    if (!fs.existsSync(pidFile)) return;
    const pid = parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
    if (!pid) return;
    const command = lookupCommand(pid);
    if (!command || !matchesCommand(command, pid)) return;
    try {
      killPid(pid);
    } catch { }
    try { removeFile(pidFile); } catch { }
  } catch { }
}

// Kill tunnel processes (cloudflared/tailscale) by their PID files
function killTunnelByPidFile(appPort) {
  const tunnelDir = path.join(getDataDir(), "tunnel");
  killByPidFile(path.join(tunnelDir, "cloudflared.pid"), (command) =>
    /\bcloudflared(?:\.exe)?\b/i.test(command)
    && (!appPort || command.includes(`localhost:${appPort}`) || command.includes(`127.0.0.1:${appPort}`))
  );
  killByPidFile(path.join(tunnelDir, "tailscale.pid"), (command) =>
    /\btailscale(?:\.exe)?\b/i.test(command)
  );
}

// Kill cloudflared whose --url targets this app's port (covers stale PID file case).
// Runs the process scan asynchronously so it never blocks launcher startup.
function killCloudflaredByAppPort(appPort) {
  if (!appPort) return;
  const portMatchers = [`localhost:${appPort}`, `127.0.0.1:${appPort}`];
  const isWin = process.platform === "win32";
  const scanCmd = isWin
    ? `powershell -NonInteractive -WindowStyle Hidden -Command "Get-WmiObject Win32_Process -Filter 'Name=\\"cloudflared.exe\\"' | Select-Object ProcessId,CommandLine | ConvertTo-Csv -NoTypeInformation"`
    : "ps -eo pid,command 2>/dev/null";
  exec(scanCmd, { encoding: "utf8", windowsHide: true, timeout: 5000 }, (err, output) => {
    if (err || !output) return;
    const pids = [];
    const lines = isWin ? output.split("\n").slice(1) : output.split("\n");
    lines.forEach(line => {
      if (!portMatchers.some(m => line.includes(m))) return;
      if (isWin) {
        const match = line.match(/^"(\d+)"/);
        if (match) pids.push(Number(match[1]));
      } else if (line.includes("cloudflared")) {
        const pid = Number(line.trim().split(/\s+/)[0]);
        if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
      }
    });
    pids.forEach(pid => {
      try {
        if (isWin) execSync(`taskkill /F /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 3000 });
        else process.kill(pid, "SIGKILL");
      } catch { }
    });
  });
}

function commandRunsNode(command) {
  const match = String(command || "").trim().match(/^(?:"([^"]+)"|(\S+))/);
  const executable = match ? (match[1] || match[2]) : "";
  return /^(node|nodejs)(\.exe)?$/i.test(executable.replace(/\\/g, "/").split("/").pop());
}

function commandHasExactPath(command, expectedPath) {
  if (!command || !expectedPath) return false;
  const tokens = String(command).match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  let script = "";
  for (const token of tokens.slice(1)) {
    const value = token.replace(/^["']|["']$/g, "");
    if (value.startsWith("-")) continue;
    script = value;
    break;
  }
  const normalizedScript = script.replace(/\\/g, "/");
  const normalizedPath = expectedPath.replace(/\\/g, "/");
  const flags = /^[a-z]:\//i.test(normalizedPath) ? "i" : "";
  return new RegExp(`^${normalizedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, flags).test(normalizedScript);
}

function defaultKillPid(pid, signal = "SIGKILL", platform = process.platform) {
  if (platform === "win32") {
    const flags = signal === "SIGKILL" ? "/F /T" : "/T";
    execSync(`taskkill ${flags} /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 3000 });
  } else {
    process.kill(pid, signal);
  }
}

// Fallback for launchers that predate launcher.pid. Match complete argument
// paths for this installation only; a next-server title or package-name
// substring is not proof of ownership.
function killAllAppProcesses({
  platform = process.platform,
  execSyncImpl = execSync,
  killPid = defaultKillPid,
  waitForPidsExit: waitForExit = waitForPidsExit,
  selfPid = process.pid,
  expectedPaths = [serverPath, __filename],
} = {}) {
  return new Promise((resolve) => {
    try {
      const output = execSyncImpl(
        platform === "win32"
          ? `powershell -NonInteractive -WindowStyle Hidden -Command "Get-WmiObject Win32_Process -Filter 'Name=\\"node.exe\\"' | Select-Object ProcessId,CommandLine | ConvertTo-Csv -NoTypeInformation"`
          : "ps aux 2>/dev/null",
        { encoding: "utf8", windowsHide: true, timeout: 5000 }
      );
      const pids = [];
      const lines = String(output || "").split("\n");
      for (const line of lines) {
        let pid;
        let command;
        if (platform === "win32") {
          const match = line.match(/^"(\d+)","(.*)"\s*$/);
          if (!match) continue;
          pid = Number(match[1]);
          command = match[2].replace(/""/g, '"');
        } else {
          const match = line.trim().match(/^\S+\s+(\d+)\s+(?:\S+\s+){8}(.+)$/);
          if (!match) continue;
          pid = Number(match[1]);
          command = match[2];
        }
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid === selfPid) continue;
        if (!commandRunsNode(command)) continue;
        if (expectedPaths.some((expected) => commandHasExactPath(command, expected))) pids.push(pid);
      }
      for (const pid of pids) {
        try { killPid(pid, "SIGKILL", platform); } catch { /* already gone or not permitted */ }
      }
      Promise.resolve(waitForExit(pids, { timeoutMs: PROCESS_EXIT_WAIT_MS })).then(() => resolve(), () => resolve());
    } catch {
      resolve();
    }
  });
}

// Sleep helper using SharedArrayBuffer wait (sync, no busy-loop)
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

// Wait until process dies or timeout reached
function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      // EPERM means the process is alive but owned by another user (an elevated
      // or root-started child; common on Windows where kill(2) is OpenProcess).
      // Returning true there declared the daemon exited, so a restart bound the
      // port while the old process was still running. launcherTargetAlive below
      // already treats it correctly.
      if (err && err.code === "EPERM") {
        sleepSync(100);
        continue;
      }
      return true;
    }
    sleepSync(100);
  }
  return false;
}

function launcherTargetAlive(target) {
  try { process.kill(target, 0); return true; }
  catch (err) { return !!err && err.code === "EPERM"; }
}

async function waitForProcessGroupExit(pid, {
  timeoutMs,
  intervalMs = 50,
  isAlive = launcherTargetAlive,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (process.platform === "win32" || !Number.isSafeInteger(pid) || pid <= 1) return true;
  const deadline = Date.now() + timeoutMs;
  while (isAlive(-pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
  return true;
}

async function cleanupLauncher({
  server,
  bootSpinner,
  launcherPidFile,
  selfPid = process.pid,
  killTray = () => require("./src/cli/tray/tray").killTray(),
  killProxyByPidFile: killProxy = killProxyByPidFile,
  killTunnelByPidFile: killTunnels = killTunnelByPidFile,
  removePidRecord = removePidRecordIfOwner,
  killPid = defaultKillPid,
  waitForPidsExit: waitForExit = waitForPidsExit,
  waitForGroupExit = waitForProcessGroupExit,
  gracefulExitWaitMs = 2000,
  forcedExitWaitMs = PROCESS_EXIT_WAIT_MS,
} = {}) {
  bootSpinner?.stop?.();
  const pid = Number(server?.pid);
  const hasChild = Number.isSafeInteger(pid) && pid > 1 && pid !== selfPid;
  const signalChild = (signal) => {
    if (!hasChild) return;
    // The server is detached and leads its own process group. Plain PID is a
    // fallback for a child that never became a group leader.
    for (const target of [-pid, pid]) {
      try { killPid(target, signal); } catch { /* already gone / not a group */ }
    }
  };
  const reapServer = async () => {
    if (!hasChild) return;
    signalChild("SIGTERM");
    const exited = await waitForExit([pid], { timeoutMs: gracefulExitWaitMs });
    const groupExited = await (exited === false ? false : waitForGroupExit(pid, { timeoutMs: gracefulExitWaitMs }));
    if (exited !== false && groupExited !== false) return;
    signalChild("SIGKILL");
    await Promise.all([
      waitForExit([pid], { timeoutMs: forcedExitWaitMs }),
      waitForGroupExit(pid, { timeoutMs: forcedExitWaitMs }),
    ]);
  };

  await Promise.all([
    Promise.resolve().then(killTray).catch(() => {}),
    reapServer().catch(() => {}),
  ]);
  try { killProxy(); } catch {}
  try { killTunnels(); } catch {}
  try { removePidRecord(launcherPidFile, selfPid); } catch {}
}

// Kill MIT server by PID file (runs privileged, needs special handling)
// Sends SIGTERM first so MIT can clean up host entries before dying.
function killProxyByPidFile() {
  try {
    const pidFile = path.join(getDataDir(), "mitm", ".mitm.pid");
    if (!fs.existsSync(pidFile)) return;
    const raw = fs.readFileSync(pidFile, "utf8").trim();
    let record = null;
    try { record = JSON.parse(raw); } catch { /* legacy plain-PID record */ }
    const pid = Number(record?.pid) || parseInt(raw, 10);
    if (!pid) return;
    const command = commandLineForPid(pid);
    const runtimeServer = path.join(getDataDir(), "runtime", "mitm", "server.js").replace(/\\/g, "/");
    if (!command || (!command.replace(/\\/g, "/").includes(runtimeServer) && !/[\\/]mitm[\\/]server\.js/i.test(command))) return;

    if (process.platform === "win32") {
      // Graceful first (lets server cleanup hosts), then force
      try { execSync(`taskkill /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 2000 }); } catch { }
      if (!waitForExit(pid, 1500)) {
        try { execSync(`taskkill /F /T /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 3000 }); } catch { }
      }
      // Last-resort: PowerShell Stop-Process (sometimes succeeds where taskkill fails on admin processes)
      if (!waitForExit(pid, 500)) {
        try { execSync(`powershell -NonInteractive -WindowStyle Hidden -Command "Stop-Process -Id ${pid} -Force"`, { stdio: "ignore", windowsHide: true, timeout: 3000 }); } catch { }
      }
    } else {
      // SIGTERM via cached sudo token first
      try { execSync(`sudo -n kill -TERM ${pid} 2>/dev/null`, { stdio: "ignore", timeout: 2000 }); }
      catch { try { process.kill(pid, "SIGTERM"); } catch { } }
      if (!waitForExit(pid, 1500)) {
        try { execSync(`sudo -n kill -9 ${pid} 2>/dev/null`, { stdio: "ignore", timeout: 2000 }); }
        catch { try { process.kill(pid, "SIGKILL"); } catch { } }
      }
    }
    try { fs.unlinkSync(pidFile); } catch { }
  } catch { }
}

// A listener that is not one of our exact server paths is foreign. Never
// choose an arbitrary lsof/netstat PID and kill it just to free the port.
async function assertPortAvailable(port, { isPortInUse: probe = isPortInUse, portInUse: legacyProbe } = {}) {
  if (await (legacyProbe || probe)(port)) {
    throw new Error(`Port ${port} is occupied by a foreign process not owned by this 9Router installation. Stop it manually or choose another --port.`);
  }
}


// Detect if running in restricted environment (Codespaces, Docker)
function isRestrictedEnvironment() {
  // Check for Codespaces
  if (process.env.CODESPACES === "true" || process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN) {
    return "GitHub Codespaces";
  }

  // Check for Docker
  if (fs.existsSync("/.dockerenv") || (fs.existsSync("/proc/1/cgroup") && fs.readFileSync("/proc/1/cgroup", "utf8").includes("docker"))) {
    return "Docker";
  }

  return null;
}

// Check if new version available, return latest version or null
function checkForUpdate() {
  return new Promise((resolve) => {
    if (skipUpdate) {
      resolve(null);
      return;
    }

    // Silent: runs in parallel with server startup, whose spinner owns the line.
    let resolved = false;

    const safetyTimeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve(null);
      }
    }, 8000);

    const done = (version) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(safetyTimeout);
      resolve(version);
    };

    const req = https.get(`https://registry.npmjs.org/${pkg.name}/latest`, { timeout: 3000 }, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try {
          const latest = JSON.parse(data);
          if (latest.version && compareVersions(latest.version, pkg.version) > 0) {
            done(latest.version);
          } else {
            done(null);
          }
        } catch (e) {
          done(null);
        }
      });
    });

    req.on("error", () => done(null));
    req.on("timeout", () => { req.destroy(); done(null); });
  });
}

// Open browser
function openBrowser(url) {
  const platform = process.platform;
  // Argument array instead of a shell string: with `shell` semantics a host or
  // port value carrying a quote or "&" gets re-interpreted by cmd.exe / sh, and
  // `start` is a cmd builtin rather than an executable.
  const [cmd, args] = platform === "darwin"
    ? ["open", [url]]
    : platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => console.log(`Open browser manually: ${url}`));
    child.unref();
  } catch {
    console.log(`Open browser manually: ${url}`);
  }
}

// Find standalone server (bundled in bin/app for published package).
// Prefer custom-server.js (injects real socket IP) when present.
const standaloneDir = path.join(__dirname, "app");
const customServerPath = path.join(standaloneDir, "custom-server.js");
const serverPath = fs.existsSync(customServerPath)
  ? customServerPath
  : path.join(standaloneDir, "server.js");

if (require.main === module && !fs.existsSync(serverPath)) {
  console.error("Error: Standalone build not found.");
  console.error("Please run 'npm run build:cli' first.");
  process.exit(1);
}

const launcherPidFile = getPidFilePath(getDataDir());

// Stop the previous launcher by its PID record (fast path). The machine-wide
// process scan (~0.5s per PowerShell call on Windows) runs only when the port is
// still occupied afterwards, e.g. by a launcher from a version without a record.
async function stopPreviousInstance(appPort) {
  // MITM + tunnel run on separate ports/processes — killing them doesn't free the
  // app port, so keep them off the critical path.
  // Server-side MITM manager has stale-lock recovery and starts deferred (~3s).
  setImmediate(() => {
    try { killProxyByPidFile(); } catch {}
    try { killTunnelByPidFile(appPort); } catch {}
    try { killCloudflaredByAppPort(appPort); } catch {}
  });

  const killed = stopRecordedInstance(readPidRecord(launcherPidFile));
  try { fs.unlinkSync(launcherPidFile); } catch { }
  if (killed.length > 0) await waitForPidsExit(killed, { timeoutMs: PROCESS_EXIT_WAIT_MS });

  if (!(await isPortInUse(appPort))) return;
  await killAllAppProcesses();
  await assertPortAvailable(appPort);
}

// Show progress immediately; run update check in parallel (not on the critical path).
const startupSpinner = createSpinner(`Starting ${APP_NAME} v${pkg.version}...`).start();
const updatePromise = checkForUpdate();
stopPreviousInstance(port).then(() => {
  startupSpinner.stop();
  startServer(updatePromise);
}).catch((err) => {
  startupSpinner.stop();
  console.error(`❌ ${err?.message || err}`);
  process.exit(1);
});

// Show interface selection menu
async function showInterfaceMenu(latestVersion) {
  const { selectMenu } = require("./src/cli/utils/input");
  const { clearScreen } = require("./src/cli/utils/display");
  const { getEndpoint } = require("./src/cli/utils/endpoint");

  clearScreen();

  const displayHost = getDisplayHost();

  // Detect tunnel/local mode for server URL display
  let serverUrl;
  try {
    const { endpoint, tunnelEnabled } = await getEndpoint(port);
    serverUrl = tunnelEnabled ? endpoint.replace(/\/v1$/, "") : `http://${displayHost}:${port}`;
  } catch (e) {
    serverUrl = `http://${displayHost}:${port}`;
  }

  const subtitle = `🚀 Server: \x1b[32m${serverUrl}\x1b[0m`;

  const menuItems = [];

  if (latestVersion) {
    menuItems.push({ label: `Update to v${latestVersion} (current: v${pkg.version})`, icon: "⬆" });
  }

  menuItems.push(
    { label: "Web UI (Open in Browser)", icon: "🌐" },
    { label: "Terminal UI (Interactive CLI)", icon: "💻" },
    { label: "Hide to Tray (Background)", icon: "🔔" },
    { label: "Exit", icon: "🚪" }
  );

  const selected = await selectMenu(`Choose Interface (v${pkg.version})`, menuItems, 0, subtitle);

  const offset = latestVersion ? 1 : 0;

  if (latestVersion && selected === 0) return "update";
  if (selected === offset) return "web";
  if (selected === offset + 1) return "terminal";
  if (selected === offset + 2) return "hide";
  return "exit";
}

const MAX_RESTARTS = 2;
const RESTART_RESET_MS = 30000; // Reset counter if alive > 30s

function createRestartPolicy({ maxRestarts = MAX_RESTARTS, resetMs = RESTART_RESET_MS } = {}) {
  let restartCount = 0;
  let mitmRecoveryAttempted = false;
  return {
    next(aliveMs) {
      if (aliveMs >= resetMs) restartCount = 0;
      if (restartCount < maxRestarts) {
        restartCount++;
        return { action: "restart", restartCount, delayMs: Math.min(1000 * 2 ** (restartCount - 1), 10000) };
      }
      // MIT recovery is a separate, once-per-launcher attempt, not a counter
      // reset that permits an unlimited crash/restart loop.
      if (!mitmRecoveryAttempted) {
        mitmRecoveryAttempted = true;
        restartCount = 0;
        return { action: "disable-mitm", restartCount, delayMs: 1000 };
      }
      return { action: "failed" };
    },
  };
}

function startServer(updatePromise) {
  // Accept either a Promise (parallel update check) or a resolved value.
  const latestVersionPromise = Promise.resolve(updatePromise);
  const displayHost = getDisplayHost();
  const url = `http://${displayHost}:${port}/dashboard`;
  // Surface real network exposure when bound to all interfaces (default 0.0.0.0).
  if (host === DEFAULT_HOST) {
    const lanIp = getLanIp();
    if (lanIp) console.log(`\x1b[33m⚠ Network-exposed: reachable at http://${lanIp}:${port} (bound 0.0.0.0). Use --host 127.0.0.1 for local-only.\x1b[0m`);
  }

  let serverStartTime = Date.now();
  let restartTimer = null;
  let restartPending = false;
  const restartPolicy = createRestartPolicy();

  const CRASH_LOG_LINES = 50;
  let crashLog = [];

  function spawnServer() {
    serverStartTime = Date.now();
    crashLog = [];
    const child = spawn(RUNTIME, ["--max-old-space-size=6144", serverPath], {
      cwd: standaloneDir,
      stdio: showLog ? "inherit" : ["ignore", "ignore", "pipe"],
      detached: true,
      windowsHide: true,
      env: {
        ...buildEnvWithRuntime(process.env),
        PORT: port.toString(),
        HOSTNAME: host
      }
    });
    if (!showLog && child.stderr) {
      child.stderr.on("data", (data) => {
        const lines = data.toString().split("\n").filter(Boolean);
        crashLog.push(...lines);
        if (crashLog.length > CRASH_LOG_LINES) crashLog = crashLog.slice(-CRASH_LOG_LINES);
      });
    }
    // Lets the next launch stop exactly this instance without a process scan.
    try {
      writePidRecord(launcherPidFile, { cliPid: process.pid, serverPid: child.pid || null, port, exe: path.basename(RUNTIME), cliPath: __filename, serverPath });
    } catch { /* non-fatal: next launch falls back to the port check */ }
    return child;
  }

  let server = spawnServer();
  const bootSpinner = createSpinner("Starting server...");

  // Cleanup is shared by signals, tray quit, menu exit, and terminal failure.
  // It resolves only after tray/server reaping (or bounded forced termination).
  let cleanupPromise = null;
  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    isShuttingDown = true;
    if (restartTimer) clearTimeout(restartTimer);
    cleanupPromise = cleanupLauncher({
      server,
      bootSpinner,
      launcherPidFile,
      selfPid: process.pid,
      killTray: () => require("./src/cli/tray/tray").killTray(),
    });
    return cleanupPromise;
  };
  let shutdownPromise = null;
  const shutdown = (code) => {
    if (shutdownPromise) return shutdownPromise;
    isShuttingDown = true;
    shutdownPromise = cleanup().catch((err) => {
      console.error("Shutdown cleanup failed:", err?.message || err);
    }).finally(() => process.exit(code));
    return shutdownPromise;
  };

  // Suppress all errors during shutdown (systray lib throws JSON parse errors)
  let isShuttingDown = false;
  process.on("uncaughtException", (err) => {
    if (isShuttingDown) return;
    console.error("Error:", err.message);
  });

  // Handle all exit scenarios through the same asynchronous cleanup path.
  process.on("SIGINT", () => shutdown(0));
  process.on("SIGTERM", () => shutdown(0));
  process.on("SIGHUP", () => shutdown(0));

  // Initialize tray icon (runs alongside TUI). onReady/onError report the real
  // state — a returned instance alone does not prove an icon ever appeared.
  const initTrayIcon = (callbacks = {}) => {
    try {
      const { initTray } = require("./src/cli/tray/tray");
      return initTray({
        port,
        onQuit: () => {
          console.log("\n👋 Shutting down from tray...");
          return shutdown(0);
        },
        onOpenDashboard: () => openBrowser(url),
        ...callbacks
      });
    } catch (err) {
      // Tray not available - continue without it
      if (typeof callbacks.onError === "function") callbacks.onError(err);
      return null;
    }
  };

  // Tray-only mode: no TUI, just tray icon
  if (trayMode) {
    // Ignore SIGHUP so macOS terminal close doesn't kill the background tray process
    process.removeAllListeners("SIGHUP");
    process.on("SIGHUP", () => {});

    console.log(`\n🚀 ${pkg.name} v${pkg.version}`);
    console.log(`Server: http://${displayHost}:${port}`);

    bootSpinner.start();
    waitServerReady(port).then(() => {
      bootSpinner.stop();
      // Only claim the tray is running once the tray process actually became
      // ready. Reporting it up front hid every failure (missing
      // libappindicator, EACCES, wrong architecture) behind a success message.
      initTrayIcon({
        onReady: () => {
          console.log("\n💡 Router is now running in system tray. Close this terminal if you want.");
          console.log("   Right-click tray icon to open dashboard or quit.\n");
        },
        onError: (err) => {
          console.log("\n⚠️  No tray icon — the server keeps running headless.");
          if (err?.message) console.log(`   ${err.message.split("\n").join("\n   ")}`);
          console.log(`   Dashboard: http://${displayHost}:${port}`);
          console.log(`   Stop it with: 9router-proxy stop\n`);
        }
      });
    });

    return;
  }

  // Wait for server to be ready, then show interface menu loop + tray
  bootSpinner.start();
  waitServerReady(port).then(async () => {
    bootSpinner.stop();
    // Resolve parallel update check (already running); don't block server start on it.
    const latestVersion = await latestVersionPromise;
    // Start tray icon alongside TUI
    const trayActive = !!initTrayIcon();

    try {
      while (true) {
        const choice = await showInterfaceMenu(latestVersion);

        if (choice === "update") {
          isShuttingDown = true;
          const { clearScreen } = require("./src/cli/utils/display");
          clearScreen();
          console.log(`\n⬆  Update v${pkg.version} → v${latestVersion}\n`);
          console.log(`Run this after exit:\n`);
          console.log(`   \x1b[33m${INSTALL_CMD_LATEST}\x1b[0m\n`);
          await cleanup();
          process.exit(0);
          return;
        } else if (choice === "web") {
          openBrowser(url);
          // Wait for user to come back
          const { pause } = require("./src/cli/utils/input");
          await pause("\nPress Enter to go back to menu...");
        } else if (choice === "terminal") {
          // Start Terminal UI - it will return when user selects Back
          const { startTerminalUI } = require("./src/cli/terminalUI");
          await startTerminalUI(port);
          // Loop continues, show menu again
        } else if (choice === "hide") {
          const { clearScreen } = require("./src/cli/utils/display");
          clearScreen();

          // Enable auto startup on OS boot
          let autostartOk = false;
          try {
            const { enableAutoStart } = require("./src/cli/tray/autostart");
            autostartOk = enableAutoStart(__filename) !== false;
          } catch (e) { }

          if (process.platform === "darwin") {
            // macOS: keep current process alive — spawning a detached child puts
            // it outside the login session so NSStatusItem silently fails.
            process.removeAllListeners("SIGHUP");
            process.on("SIGHUP", () => {});

            console.log(`\n⏳ Switching to tray mode... (icon already visible in menu bar)`);
            console.log(`🔔 9Router is running in tray (PID: ${process.pid})`);
            console.log(`   Server: http://${displayHost}:${port}`);
            console.log(`\n💡 You can close this terminal. Right-click tray icon to quit.\n`);

            // Tray already init'd at startup — just keep event loop alive.
            return;
          }

          if (!trayActive) {
            // No tray session available (e.g. headless Linux): still keep the
            // server alive in the background, but say so instead of pointing
            // at an icon that will never appear.
            console.log(`\n⏳ Starting background process... (no system tray in this session)`);
          } else {
            // Windows/Linux: spawn detached bgProcess (systray works fine in child)
            console.log(`\n⏳ Starting background process... (tray icon will appear in ~3s)`);
          }

          const bgProcess = spawn(process.execPath, [__filename, "--tray", "--skip-update", "-p", port.toString()], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            env: { ...process.env }
          });
          bgProcess.unref();

          console.log(`🔔 9Router is now running in background (PID: ${bgProcess.pid})`);
          console.log(`   Server: http://${displayHost}:${port}`);
          if (trayActive) {
            console.log(`\n💡 You can close this terminal. Right-click tray icon to quit.\n`);
          } else {
            console.log(`\n💡 You can close this terminal. Stop the server with: 9router-proxy stop\n`);
          }
          if (!autostartOk) {
            console.log(`⚠️  Could not enable auto-start — it needs a desktop login session.\n`);
          }

          // cleanup() kills server so bgProcess can claim the port fresh.
          await cleanup();
          process.exit(0);
        } else if (choice === "exit") {
          console.log("\nExiting...");
          await cleanup();
          process.exit(0);
        }
      }
    } catch (err) {
      console.error("Error:", err.message);
      await cleanup();
      process.exit(1);
    }
  });

  function attachServerEvents(child = server) {
    child.on("error", (err) => {
      console.error("Failed to start server:", err.message);
      tryRestart(undefined, child);
    });

    child.on("close", (code) => {
      if (isShuttingDown) return;
      if (code === 0) {
        shutdown(0);
        return;
      }
      tryRestart(code, child);
    });
  }

  function tryRestart(code, child = server) {
    if (isShuttingDown || restartPending || child !== server) return;
    const action = restartPolicy.next(Date.now() - serverStartTime);
    if (action.action === "failed") {
      console.error("\n❌ Server restart limit reached. Automatic restarts are disabled; entering failed state.");
      shutdown(1);
      return;
    }

    if (action.action === "disable-mitm") {
      console.error("\n⚠️ Server crash limit reached. Disabling MIT for one recovery attempt...");
      try {
        const dbPath = path.join(getDataDir(), "db.json");
        if (fs.existsSync(dbPath)) {
          const db = JSON.parse(fs.readFileSync(dbPath, "utf-8"));
          if (db.settings) db.settings.mitmEnabled = false;
          fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
        }
      } catch { /* best effort */ }
    }

    const delay = action.delayMs;
    console.error(`\n⚠️  Server exited (code=${code ?? "unknown"}). Restarting in ${delay / 1000}s... (${action.restartCount}/${MAX_RESTARTS})`);
    if (crashLog.length) {
      console.error("\n--- Server crash log ---");
      crashLog.forEach(l => console.error(l));
      console.error("--- End crash log ---\n");
    }

    restartPending = true;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      restartPending = false;
      if (isShuttingDown) return;
      try {
        server = spawnServer();
        attachServerEvents(server);
      } catch (err) {
        console.error("Failed to restart server:", err.message);
        shutdown(1);
      }
    }, delay);
  }

  attachServerEvents();
}

module.exports = {
  __test__: {
    killAllAppProcesses,
    killByPidFile,
    commandHasExactPath,
    assertPortAvailable,
    cleanupLauncher,
    createRestartPolicy,
    waitForProcessGroupExit,
  },
};
