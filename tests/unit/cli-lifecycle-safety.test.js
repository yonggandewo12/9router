import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { EventEmitter } from "node:events";

const CLI_PATH = new URL("../../cli/cli.js", import.meta.url);
const source = fs.readFileSync(CLI_PATH, "utf8").replace(/^#!.*\n/, "");

// Load the launcher with every process/network/filesystem side effect replaced.
// This lets lifecycle tests exercise the real functions without touching a daemon.
function loadCli() {
  const moduleRecord = { exports: {} };
  const fakeProcess = new EventEmitter();
  Object.assign(fakeProcess, {
    pid: 999,
    platform: "darwin",
    execPath: process.execPath,
    env: {},
    argv: ["node", "cli.js"],
    stdin: { isTTY: false },
    stdout: { isTTY: false, write() {} },
    stderr: { write() {} },
    kill() {},
    exit() {},
  });
  const child = new EventEmitter();
  child.pid = null;
  child.stderr = new EventEmitter();
  const fakeFs = { ...fs, existsSync: () => true, readFileSync: fs.readFileSync };
  const noop = () => {};
  const fakeRequire = (id) => {
    if (id === "child_process") return { spawn: () => child, exec: noop, execSync: noop };
    if (id === "fs") return fakeFs;
    if (id === "net") return { connect: () => Object.assign(new EventEmitter(), { destroy: noop, setTimeout: noop }) };
    if (id === "https") return { get: () => Object.assign(new EventEmitter(), { destroy: noop }) };
    if (id === "./package.json") return { name: "9router-proxy", version: "0.0.0-test" };
    if (id === "./src/cli/utils/launcherProcess") return {
      getPidFilePath: () => "/fake/launcher.pid",
      writePidRecord: noop,
      readPidRecord: () => null,
      removePidRecordIfOwner: noop,
      stopRecordedInstance: () => [],
      isPortInUse: async () => false,
      waitForPortFree: async () => true,
      waitForPidsExit: async () => true,
    };
    if (id === "./hooks/sqliteRuntime") return { ensureSqliteRuntime: noop, buildEnvWithRuntime: (env) => env };
    if (id === "./hooks/trayRuntime") return { ensureTrayRuntime: noop };
    if (id === "./src/cli/utils/dataDir") return { getDataDir: () => "/fake" };
    if (!id.startsWith(".")) return require(id);
    throw new Error(`Unexpected require: ${id}`);
  };
  const wrapper = vm.runInNewContext(`(function(require, module, exports, __filename, __dirname, process) {\n${source}\n})`, {
    console: { log: noop, error: noop },
    Buffer,
    URL,
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => 0,
    clearInterval: noop,
    setImmediate: noop,
  });
  wrapper(fakeRequire, moduleRecord, moduleRecord.exports, CLI_PATH.pathname, new URL("../../cli/", import.meta.url).pathname, fakeProcess);
  return moduleRecord.exports.__test__;
}

const api = loadCli();
const ownServer = "/opt/9router-proxy/app/custom-server.js";
const ownCli = "/opt/9router-proxy/cli.js";

function psLine(pid, command) {
  return `root ${pid} 0.0 0.1 100 20 ? S 00:00 0:00 ${command}`;
}

describe("launcher process identity", () => {
  it("kills only exact paths for this package, never a foreign next-server", async () => {
    const killed = [];
    const output = [
      psLine(101, `node ${ownServer}`),
      psLine(102, `node ${ownCli} --tray`),
      psLine(103, "node /other/app/node_modules/next/dist/bin/next-server"),
      psLine(104, `node /tmp/not-${ownServer}`),
      psLine(105, `node /opt/another-9router-proxy/app/custom-server.js`),
      psLine(106, `editor ${ownServer}`),
    ].join("\n");
    await api.killAllAppProcesses({
      platform: "darwin",
      execSyncImpl: () => output,
      killPid: (pid) => killed.push(pid),
      waitForPidsExit: async () => true,
      selfPid: 999,
      expectedPaths: [ownServer, ownCli],
    });
    expect(killed).toEqual([101, 102]);
  });

  it("reports a foreign port occupant instead of killing it", async () => {
    await expect(api.assertPortAvailable(20128, { isPortInUse: async () => true }))
      .rejects.toThrow(/not owned by this 9Router installation|foreign|another process/i);
    await expect(api.assertPortAvailable(20128, { isPortInUse: async () => false }))
      .resolves.toBeUndefined();
  });
});

describe("launcher legacy PID identity", () => {
  it("refuses to kill a reused PID and kills only a matching command", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-pid-identity-"));
    const pidFile = path.join(dir, "tunnel.pid");
    fs.writeFileSync(pidFile, "4242");
    const killPid = vi.fn();
    const removeFile = vi.fn();
    try {
      api.killByPidFile(pidFile, (command) => command.includes("cloudflared"), {
        lookupCommand: () => "node /unrelated/editor.js",
        killPid,
        removeFile,
      });
      expect(killPid).not.toHaveBeenCalled();
      expect(removeFile).not.toHaveBeenCalled();

      api.killByPidFile(pidFile, (command) => command.includes("cloudflared"), {
        lookupCommand: () => "cloudflared tunnel --url http://localhost:20128",
        killPid,
        removeFile,
      });
      expect(killPid).toHaveBeenCalledWith(4242);
      expect(removeFile).toHaveBeenCalledWith(pidFile);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("launcher shutdown", () => {
  it("awaits tray and server/process-group reaping before resolving", async () => {
    let releaseTray;
    let releaseServer;
    let releaseGroup;
    const tray = new Promise((resolve) => { releaseTray = resolve; });
    const reaped = new Promise((resolve) => { releaseServer = resolve; });
    const groupReaped = new Promise((resolve) => { releaseGroup = resolve; });
    const signals = [];
    let settled = false;
    const cleanup = api.cleanupLauncher({
      server: { pid: 4242 },
      bootSpinner: { stop() {} },
      launcherPidFile: "/fake/launcher.pid",
      selfPid: 999,
      killTray: () => tray,
      killProxyByPidFile() {},
      killTunnelByPidFile() {},
      killPid: (pid, signal) => signals.push([pid, signal]),
      waitForPidsExit: () => reaped,
      waitForGroupExit: () => groupReaped,
    });
    cleanup.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    expect(signals).toEqual([[-4242, "SIGTERM"], [4242, "SIGTERM"]]);
    releaseTray();
    releaseServer();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    releaseGroup();
    await cleanup;
    expect(signals).toEqual([[-4242, "SIGTERM"], [4242, "SIGTERM"]]);
  });

  it("bounds the process-group reap wait", async () => {
    await expect(api.waitForProcessGroupExit(4242, {
      timeoutMs: 1,
      intervalMs: 1,
      isAlive: () => true,
      sleep: async () => {},
    })).resolves.toBe(false);
    await expect(api.waitForProcessGroupExit(4242, {
      timeoutMs: 1,
      intervalMs: 1,
      isAlive: () => false,
    })).resolves.toBe(true);
  });

  it("escalates only after the graceful reap deadline", async () => {    const signals = [];
    await api.cleanupLauncher({
      server: { pid: 4242 },
      bootSpinner: { stop() {} },
      launcherPidFile: "/fake/launcher.pid",
      selfPid: 999,
      killTray: async () => {},
      killProxyByPidFile() {},
      killTunnelByPidFile() {},
      killPid: (pid, signal) => signals.push([pid, signal]),
      waitForPidsExit: async () => false,
      waitForGroupExit: async () => false,
      gracefulExitWaitMs: 1,
      forcedExitWaitMs: 1,
    });
    expect(signals).toEqual([
      [-4242, "SIGTERM"], [4242, "SIGTERM"],
      [-4242, "SIGKILL"], [4242, "SIGKILL"],
    ]);
  });
});

describe("restart policy", () => {
  it("backs off exponentially and enters a final failed state", () => {
    const policy = api.createRestartPolicy();
    expect(policy.next(10)).toMatchObject({ action: "restart", restartCount: 1, delayMs: 1000 });
    expect(policy.next(10)).toMatchObject({ action: "restart", restartCount: 2, delayMs: 2000 });
    expect(policy.next(10)).toMatchObject({ action: "disable-mitm", restartCount: 0, delayMs: 1000 });
    expect(policy.next(10)).toMatchObject({ action: "restart", restartCount: 1, delayMs: 1000 });
    expect(policy.next(10)).toMatchObject({ action: "restart", restartCount: 2, delayMs: 2000 });
    expect(policy.next(10)).toMatchObject({ action: "failed" });
    expect(policy.next(10)).toMatchObject({ action: "failed" });
  });

  it("resets only the consecutive-crash window after a stable run", () => {
    const policy = api.createRestartPolicy();
    policy.next(10);
    expect(policy.next(30_000)).toMatchObject({ action: "restart", restartCount: 1, delayMs: 1000 });
  });
});
