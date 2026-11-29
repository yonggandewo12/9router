// Headless server control for the global CLI: `9router-proxy start|stop|status`.
// Spawns the bundled standalone server directly (detached, log to file, PID file),
// bypassing the interactive launcher which always kill-and-starts on launch.
const path = require("path");
const fs = require("fs");
const net = require("net");
const crypto = require("crypto");
const { spawn, execSync } = require("child_process");
const { getDataDir } = require("../utils/dataDir");
const pkg = require("../../../package.json");

const DEFAULT_PORT = 20128;
const DEFAULT_HOST = "0.0.0.0";
const START_TIMEOUT_MS = 20000;
const START_LOCK_STALE_MS = 30000;
const cliRoot = path.join(__dirname, "..", "..", "..");
const standaloneDir = path.join(cliRoot, "app");
const customServerPath = path.join(standaloneDir, "custom-server.js");
const serverPath = fs.existsSync(customServerPath) ? customServerPath : path.join(standaloneDir, "server.js");

const APP_DATA_DIR = getDataDir();
const pidFile = path.join(APP_DATA_DIR, "server.pid");
const logFile = path.join(APP_DATA_DIR, "server.log");

function parseOpts(argv) {
  const opts = { port: DEFAULT_PORT, host: DEFAULT_HOST, help: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port" || argv[i] === "-p") opts.port = parseInt(argv[i + 1], 10) || DEFAULT_PORT, i++;
    else if (argv[i] === "--host" || argv[i] === "-H") opts.host = argv[i + 1] || DEFAULT_HOST, i++;
    else if (argv[i] === "--help" || argv[i] === "-h") opts.help = true;
  }
  return opts;
}

function readPidRecord(file = pidFile) {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (raw.startsWith("{")) {
      const record = JSON.parse(raw);
      const pid = Number(record.pid);
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      return { pid, startToken: typeof record.startToken === "string" ? record.startToken : "" };
    }
    const pid = parseInt(raw, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, startToken: "" } : null;
  } catch {
    return null;
  }
}

function readPid(file = pidFile) {
  return readPidRecord(file)?.pid || null;
}

function removePidIfOwner(file, ownerPid) {
  try {
    if (readPid(file) !== ownerPid) return;
    fs.unlinkSync(file);
  } catch { /* absent or already replaced */ }
}

function writePidAtomic(file, pid, { startToken } = {}) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  // Keep legacy plain-PID files readable, but new records carry a process start
  // token because Next rewrites its title to "next-server (v…)".
  const contents = startToken === undefined ? `${pid}\n` : `${JSON.stringify({ pid, startToken })}\n`;
  try {
    fs.writeFileSync(tmp, contents, { flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* renamed or never created */ }
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// Guard against PID reuse: only the exact server path spawned by this package
// is ours. A generic next-server/9router substring is not sufficient.
function processCommandLine(pid) {
  try {
    if (process.platform === "win32") {
      return execSync(
        `powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine"`,
        { encoding: "utf8", timeout: 8000, windowsHide: true }
      );
    }
    return execSync(`ps -p ${pid} -o command=`, { encoding: "utf8", timeout: 3000 });
  } catch {
    return "";
  }
}

function processStartToken(pid) {
  try {
    if (process.platform === "win32") {
      return execSync(
        `powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate | ConvertTo-Json -Compress"`,
        { encoding: "utf8", timeout: 8000, windowsHide: true }
      ).trim();
    }
    return execSync(`ps -p ${pid} -o lstart=`, { encoding: "utf8", timeout: 3000 }).trim();
  } catch {
    return "";
  }
}

// Split a process command line without evaluating it. Quotes group paths with
// spaces; backslashes are preserved except when escaping a quote/backslash.
function commandArguments(command) {
  const args = [];
  let token = "";
  let quote = null;
  let started = false;
  const input = String(command || "");
  for (let i = 0; i < input.length; i++) {
    const char = input[i];
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && /["\\]/.test(input[i + 1] || "")) token += input[++i];
      else token += char;
      continue;
    }
    if (/\s/.test(char)) {
      if (started) args.push(token);
      token = "";
      started = false;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (char === "\\" && /[\s"']/.test(input[i + 1] || "")) {
      token += input[++i];
      started = true;
    } else {
      token += char;
      started = true;
    }
  }
  if (quote) return null;
  if (started) args.push(token);
  return args;
}

function commandRunsNode(command) {
  const args = commandArguments(command);
  const executable = args?.[0] || "";
  return /^(node|nodejs)(\.exe)?$/i.test(executable.replace(/\\/g, "/").split("/").pop());
}

const NODE_OPTIONS_WITH_VALUE = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader",
  "-C", "--conditions", "--env-file", "--env-file-if-exists",
  "--inspect-port", "--debug-port", "--title", "--icu-data-dir", "--experimental-default-type",
  "--openssl-config", "--redirect-warnings", "--trace-event-categories",
  "--trace-event-file-pattern", "--diagnostic-dir", "--report-directory",
  "--report-filename", "--heapsnapshot-signal",
]);
const NODE_FLAGS_WITHOUT_VALUE = new Set([
  "--no-warnings", "--enable-source-maps", "--experimental-source-maps",
  "--trace-warnings", "--trace-deprecation", "--throw-deprecation",
  "--no-deprecation", "--pending-deprecation", "--preserve-symlinks",
  "--preserve-symlinks-main",
]);

function commandHasExactPath(command, expectedPath) {
  if (!command || !expectedPath || !commandRunsNode(command)) return false;
  const args = commandArguments(command);
  if (!args) return false;
  let script = null;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      script = args[i + 1] || null;
      break;
    }
    // eval executes supplied text, not a script path. Reject grouped short forms
    // such as -pe too, rather than mistaking the eval text for our server.
    if (arg === "--eval" || arg.startsWith("--eval=") || /^-[^-]*[ep]/.test(arg)) return false;
    if (NODE_OPTIONS_WITH_VALUE.has(arg)) {
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      if (NODE_FLAGS_WITHOUT_VALUE.has(arg) || arg.includes("=")) continue;
      // Unknown options fail closed: their following token may be an option
      // value, not Node's script argument.
      return false;
    }
    script = arg;
    break;
  }
  if (!script) return false;
  const caseInsensitive = /^[a-z]:\\/i.test(expectedPath) || expectedPath.includes("\\");
  const actual = script.replace(/\\/g, "/");
  const expected = expectedPath.replace(/\\/g, "/");
  return caseInsensitive ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
}

function isOurServer(pid, {
  isAlive: alive = isAlive,
  processCommandLine: commandLine = processCommandLine,
  processStartToken: startToken = processStartToken,
  serverPath: expectedPath = serverPath,
  pidRecordFile = null,
  readRecord = readPidRecord,
} = {}) {
  if (!alive(pid) || !pidRecordFile) return false;
  const record = readRecord(pidRecordFile);
  if (!record || record.pid !== pid || !record.startToken) return false;
  const currentToken = startToken(pid);
  if (!currentToken || currentToken !== record.startToken) return false;

  const command = String(commandLine(pid) || "").trim();
  if (commandRunsNode(command)) return commandHasExactPath(command, expectedPath);
  // Next replaces the process title after startup. A matching start token is
  // required in both branches; a path-shaped argument alone is never identity.
  return !command || /^next-server\b/i.test(command);
}

function tcpProbe(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.setTimeout(timeoutMs);
    socket.on("error", () => { socket.destroy(); resolve(false); });
    socket.on("timeout", () => { socket.destroy(); resolve(false); });
  });
}

async function waitReady(port, timeoutMs, { shouldStop = () => false, probe = tcpProbe, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shouldStop()) return false;
    const ready = await probe(port);
    // A port opened by a foreign process (or one that closed concurrently) is
    // not readiness for the child this invocation spawned.
    if (ready && !shouldStop()) return true;
    if (shouldStop()) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, remaining)));
  }
  return false;
}

function tailLog(lines = 20, file = logFile) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).slice(-lines).join("\n");
  } catch {
    return "(no log output yet)";
  }
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
}

// Atomic cross-process mutex. A crashed starter can leave a lock behind; only
// a lock older than the full startup window is removed, and its nonce must still
// match so a replacement lock is never deleted.
function acquireStartLock(file, { staleMs = START_LOCK_STALE_MS, now = Date.now, isAlive: alive = isAlive } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    const nonce = crypto.randomBytes(12).toString("hex");
    const record = JSON.stringify({ pid: process.pid, nonce, createdAt: now(), startToken: processStartToken(process.pid) });
    let fd;
    try {
      fd = fs.openSync(file, "wx", 0o600);
      fs.writeFileSync(fd, record);
      fs.closeSync(fd);
      return () => {
        try {
          if (fs.readFileSync(file, "utf8") === record) fs.unlinkSync(file);
        } catch { /* best effort; stale recovery handles an orphaned lock */ }
      };
    } catch (err) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      if (err.code !== "EEXIST") throw err;
      let contents = null;
      let age = 0;
      try {
        contents = fs.readFileSync(file, "utf8");
        age = now() - fs.statSync(file).mtimeMs;
      } catch {
        // The lock disappeared between open/read; retry the exclusive create.
        continue;
      }
      if (age <= staleMs) return null;
      try {
        const lock = JSON.parse(contents);
        // A slow runtime install can outlive the stale threshold. Never steal
        // a lock whose owner is still alive, even if the file is old.
        if (Number.isSafeInteger(lock.pid) && lock.pid > 0 && alive(lock.pid)) {
          const ownerToken = typeof lock.startToken === "string" ? lock.startToken : "";
          if (!ownerToken || processStartToken(lock.pid) === ownerToken) return null;
        }
      } catch { /* malformed stale lock */ }
      try {
        // Re-read immediately before unlinking to avoid deleting a new owner.
        if (contents !== null && fs.readFileSync(file, "utf8") === contents) fs.unlinkSync(file);
      } catch { /* another process already recovered it */ }
    }
  }
  return null;
}

async function cmdStart(opts, deps = {}) {
  const dataDir = deps.dataDir || APP_DATA_DIR;
  const startPidFile = deps.pidFile || path.join(dataDir, "server.pid");
  const startLogFile = deps.logFile || path.join(dataDir, "server.log");
  const lockFile = `${startPidFile}.lock`;
  const spawnServer = deps.spawn || spawn;
  const probe = deps.tcpProbe || tcpProbe;
  const readyWait = deps.waitReady || waitReady;
  const ourServer = deps.isOurServer || ((pid) => isOurServer(pid, { pidRecordFile: startPidFile }));
  const terminate = deps.terminateTree || terminateTree;
  const serverExists = deps.serverExists || (() => fs.existsSync(serverPath));

  let releaseLock;
  try {
    releaseLock = acquireStartLock(lockFile);
  } catch (err) {
    console.error(`❌ Could not acquire daemon start lock: ${err.message}`);
    return 1;
  }
  if (!releaseLock) {
    console.error("❌ Another 9Router start is already in progress. Try again shortly.");
    return 1;
  }

  let child = null;
  let childPid = null;
  try {
    const existing = readPid(startPidFile);
    if (existing && ourServer(existing)) {
      console.log(`Already running (PID ${existing}, port ${opts.port}). Use \`${pkg.name} stop\` first.`);
      return 0;
    }
    try { fs.unlinkSync(startPidFile); } catch { /* stale or absent */ }

    // A live listener we don't own would make the readiness probe below a false positive.
    if (await probe(opts.port)) {
      console.error(`❌ Port ${opts.port} is already in use by another process. Stop it first or use --port.`);
      return 1;
    }
    if (!serverExists()) {
      console.error(`Error: Standalone build not found at ${standaloneDir}.`);
      return 1;
    }

    const runtime = deps.sqliteRuntime || (deps.ensureSqliteRuntime ? deps : require("../../../hooks/sqliteRuntime"));
    try { runtime.ensureSqliteRuntime({ silent: true }); } catch { /* best-effort; server falls back to sql.js */ }
    fs.mkdirSync(dataDir, { recursive: true });
    const fd = fs.openSync(startLogFile, "a");
    try {
      child = spawnServer(process.execPath,
        ["--dns-result-order=ipv4first", "--max-old-space-size=6144", serverPath], {
        cwd: standaloneDir,
        detached: true,
        stdio: ["ignore", fd, fd],
        windowsHide: true,
        env: { ...runtime.buildEnvWithRuntime(process.env), PORT: String(opts.port), HOSTNAME: opts.host },
      });
    } finally {
      fs.closeSync(fd);
    }
    childPid = child.pid;
    let spawnError = null;
    let exited = false;
    let exitCode = null;
    child.once("error", (err) => { spawnError = err; });
    child.once("exit", (code) => { exited = true; exitCode = code; });
    child.unref();

    if (!childPid) {
      console.error(`❌ Server failed to spawn${spawnError ? `: ${spawnError.message}` : "."}`);
      return 1;
    }
    // Record the child immediately, then enrich the same atomic record with its
    // start token. A crash during the slower identity lookup must not orphan an
    // untracked server.
    writePidAtomic(startPidFile, childPid);
    const startToken = deps.processStartToken ? deps.processStartToken(childPid) : processStartToken(childPid);
    writePidAtomic(startPidFile, childPid, { startToken });

    const ready = await readyWait(opts.port, START_TIMEOUT_MS, {
      shouldStop: () => !!spawnError || exited,
    });
    if (!ready || spawnError || exited) {
      const reason = spawnError ? `spawn failed: ${spawnError.message}`
        : exited ? `server exited early (code=${exitCode ?? "unknown"})`
          : "server did not come up in time";
      console.error(`❌ ${reason}. Last log lines:`);
      console.error(tailLog(20, startLogFile));
      if (!exited && !spawnError) terminate(childPid, "SIGKILL");
      removePidIfOwner(startPidFile, childPid);
      return 1;
    }
    const displayHost = opts.host === DEFAULT_HOST || opts.host === "0.0.0.0" ? "localhost" : opts.host;
    console.log(`✅ ${pkg.name} v${pkg.version} started (PID ${childPid})`);
    console.log(`   Dashboard: http://${displayHost}:${opts.port}/dashboard`);
    console.log(`   Logs:      ${startLogFile}`);
    return 0;
  } catch (err) {
    console.error(`❌ Failed to start server: ${err.message}`);
    const childAlreadyExited = child && (child.exitCode != null || child.signalCode != null);
    if (childPid && child && !child.killed && !childAlreadyExited) terminate(childPid, "SIGKILL");
    removePidIfOwner(startPidFile, childPid);
    return 1;
  } finally {
    releaseLock();
  }
}

function terminateTree(pid, signal, {
  platform = process.platform,
  killPid = process.kill.bind(process),
  execSyncImpl = execSync,
} = {}) {
  if (platform === "win32") {
    // A detached Windows console process can't be sent SIGTERM, so taskkill is the only
    // lever. /T walks the process tree — otherwise the MITM/tunnel children survive us.
    const flags = signal === "SIGKILL" ? "/T /F" : "/T";
    try {
      execSyncImpl(`taskkill ${flags} /PID ${pid}`, { stdio: "ignore", windowsHide: true, timeout: 8000 });
    } catch { /* already gone / needs /F */ }
    return;
  }
  // start() spawns detached, so the server is its own process-group leader: signalling
  // -pid tears down its children in one go. Plain pid covers the non-leader case.
  for (const target of [-pid, pid]) {
    try { killPid(target, signal); } catch { /* not a group leader / already dead */ }
  }
}

async function cmdStop(deps = {}) {
  const stopPidFile = deps.pidFile || pidFile;
  const lockFile = `${stopPidFile}.lock`;
  const acquire = deps.acquireStartLock || acquireStartLock;
  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const ourServer = deps.isOurServer || ((pid) => isOurServer(pid, { pidRecordFile: stopPidFile }));
  const terminate = deps.terminateTree || terminateTree;
  const alive = deps.isAlive || isAlive;
  const wait = deps.sleepSync || sleepSync;
  let releaseLock = acquire(lockFile);
  if (!releaseLock) {
    const deadline = Date.now() + START_TIMEOUT_MS + 5000;
    while (!releaseLock && Date.now() < deadline) {
      await sleep(100);
      releaseLock = acquire(lockFile);
    }
  }
  if (!releaseLock) {
    console.error("❌ Another 9Router start is still in progress. Try again shortly.");
    return 1;
  }

  try {
    const pid = readPid(stopPidFile);
    if (!pid || !ourServer(pid)) {
      try { fs.unlinkSync(stopPidFile); } catch { /* ignore */ }
      console.log("Not running.");
      return 0;
    }
    terminate(pid, "SIGTERM");
    let deadline = Date.now() + 5000;
    while (Date.now() < deadline && alive(pid)) wait(100);
    if (alive(pid)) {
      terminate(pid, "SIGKILL");
      deadline = Date.now() + 2000;
      while (Date.now() < deadline && alive(pid)) wait(100);
    }
    removePidIfOwner(stopPidFile, pid);
    console.log(`Stopped (PID ${pid}).`);
    return 0;
  } finally {
    releaseLock();
  }
}

async function cmdStatus(opts) {
  const pid = readPid();
  const pidAlive = pid && isOurServer(pid, { pidRecordFile: pidFile });
  const portOpen = await tcpProbe(opts.port);
  const displayHost = opts.host === DEFAULT_HOST || opts.host === "0.0.0.0" ? "localhost" : opts.host;

  if (pidAlive) {
    console.log(`Status:   running`);
    console.log(`PID:      ${pid}`);
  } else if (portOpen) {
    console.log(`Status:   running (not tracked by this CLI — started elsewhere)`);
  } else {
    console.log(`Status:   stopped`);
    return 3;
  }
  if (pid && !pidAlive) console.log(`Note:     stale PID file (${pid})`);
  console.log(`Port:     ${opts.port}${portOpen ? " (listening)" : " (not listening)"}`);
  console.log(`Dashboard: http://${displayHost}:${opts.port}/dashboard`);
  console.log(`Version:   ${pkg.version}`);
  return 0;
}

const HELP = `Usage: ${pkg.name} <command> [options]

Commands:
  start    Start the server in the background
  stop     Stop the background server
  status   Show whether the server is running

Options:
  -p, --port <port>   Port (default: ${DEFAULT_PORT})
  -H, --host <host>   Host (default: ${DEFAULT_HOST})
  -h, --help          Show this help
`;

async function runDaemon(verb, argv, deps = {}) {
  const opts = parseOpts(argv);
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  if (verb === "start") return cmdStart(opts, deps);
  if (verb === "stop") return cmdStop(deps);
  return cmdStatus(opts);
}

module.exports = {
  runDaemon,
  __test__: {
    parseOpts, pidFile, logFile, isOurServer, terminateTree, processCommandLine,
    cmdStart, cmdStop, waitReady, readPid, readPidRecord, writePidAtomic, removePidIfOwner, acquireStartLock,
    commandHasExactPath, processStartToken,
  },
};
