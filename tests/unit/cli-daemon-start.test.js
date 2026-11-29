import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const daemon = require("../../cli/src/cli/commands/daemon.js");

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-daemon-start-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function fixture() {
  const child = new EventEmitter();
  child.pid = 4242;
  child.unref = vi.fn();
  const state = { spawnCount: 0, terminated: [] };
  const deps = {
    dataDir: dir,
    serverExists: () => true,
    ensureSqliteRuntime() {},
    buildEnvWithRuntime: (env) => env,
    spawn: () => { state.spawnCount++; return child; },
    tcpProbe: async () => false,
    waitReady: async () => true,
    isOurServer: () => true,
    processStartToken: () => "test-start-token",
    terminateTree: (pid, signal) => state.terminated.push([pid, signal]),
  };
  return { child, state, deps };
}

const opts = { port: 32123, host: "127.0.0.1" };

describe("daemon start serialization", () => {
  it("allows only one concurrent starter and atomically records its child PID", async () => {
    const { child, state, deps } = fixture();
    const [first, second] = await Promise.all([
      daemon.__test__.cmdStart(opts, deps),
      daemon.__test__.cmdStart(opts, deps),
    ]);
    expect([first, second].sort()).toEqual([0, 1]);
    expect(state.spawnCount).toBe(1);
    const pidFile = path.join(dir, "server.pid");
    expect(daemon.__test__.readPid(pidFile)).toBe(child.pid);
    expect(JSON.parse(fs.readFileSync(pidFile, "utf8"))).toEqual({ pid: child.pid, startToken: "test-start-token" });
    expect(fs.readdirSync(dir).some((name) => name.endsWith(".lock"))).toBe(false);
    expect(fs.readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("fails readiness when this child exits even if the port probe would succeed", async () => {
    const { child, state, deps } = fixture();
    deps.waitReady = undefined;
    let probes = 0;
    deps.tcpProbe = () => ++probes === 1
      ? Promise.resolve(false)
      : new Promise((resolve) => setTimeout(() => resolve(true), 30));
    setTimeout(() => child.emit("exit", 1), 10);
    const code = await daemon.__test__.cmdStart(opts, deps);
    expect(code).toBe(1);
    expect(state.spawnCount).toBe(1);
    expect(fs.existsSync(path.join(dir, "server.pid"))).toBe(false);
    expect(fs.readdirSync(dir).some((name) => name.endsWith(".lock"))).toBe(false);
  });

  it("fails readiness on this child's spawn error", async () => {
    const { child, state, deps } = fixture();
    deps.waitReady = undefined;
    setTimeout(() => child.emit("error", new Error("spawn EACCES")), 10);
    const code = await daemon.__test__.cmdStart(opts, deps);
    expect(code).toBe(1);
    expect(state.spawnCount).toBe(1);
    expect(fs.existsSync(path.join(dir, "server.pid"))).toBe(false);
  });

  it("never removes a PID record replaced by another owner", () => {
    const file = path.join(dir, "server.pid");
    fs.writeFileSync(file, "5555\n");
    daemon.__test__.removePidIfOwner(file, 4242);
    expect(fs.readFileSync(file, "utf8")).toBe("5555\n");
    daemon.__test__.removePidIfOwner(file, 5555);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("waits for an in-progress start before applying a stop", async () => {
    const file = path.join(dir, "server.pid");
    fs.writeFileSync(file, "4242\n");
    let lockAttempts = 0;
    let released = false;
    const terminated = [];
    const code = await daemon.__test__.cmdStop({
      pidFile: file,
      acquireStartLock: () => {
        lockAttempts++;
        return lockAttempts === 1 ? null : () => { released = true; };
      },
      sleep: async () => {
        daemon.__test__.writePidAtomic(file, 4242, { startToken: "ready-token" });
      },
      isOurServer: () => daemon.__test__.readPidRecord(file)?.startToken === "ready-token",
      isAlive: () => false,
      terminateTree: (pid, signal) => terminated.push([pid, signal]),
      sleepSync: () => {},
    });

    expect(code).toBe(0);
    expect(lockAttempts).toBe(2);
    expect(terminated).toEqual([[4242, "SIGTERM"]]);
    expect(released).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("recovers an old lock only after its owner is dead", () => {
    const file = path.join(dir, "server.pid.lock");
    fs.writeFileSync(file, JSON.stringify({ pid: 123, nonce: "old" }));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    const options = { staleMs: 30_000, isAlive: (pid) => pid === 123 };
    expect(daemon.__test__.acquireStartLock(file, options)).toBeNull();

    const release = daemon.__test__.acquireStartLock(file, { ...options, isAlive: () => false });
    expect(release).toBeTypeOf("function");
    release();
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("daemon exact server identity", () => {
  const serverPath = "/opt/9router-proxy/app/custom-server.js";
  const check = (command) => {
    const file = path.join(dir, "server.pid");
    daemon.__test__.writePidAtomic(file, 4242, { startToken: "started-at-noon" });
    return daemon.__test__.isOurServer(4242, {
      isAlive: () => true,
      processCommandLine: () => command,
      processStartToken: () => "started-at-noon",
      serverPath,
      pidRecordFile: file,
    });
  };

  it("accepts only this package's exact server path", () => {
    expect(check(`node ${serverPath}`)).toBe(true);
    expect(check(`node /opt/another/app/custom-server.js`)).toBe(false);
    expect(check("node /other/node_modules/next/dist/bin/next-server")).toBe(false);
    expect(check(`editor ${serverPath}.bak`)).toBe(false);
    expect(check(`editor ${serverPath}`)).toBe(false);
  });

  it("compares only the first Node script argument, never eval text or later arguments", () => {
    expect(check(`node --no-warnings ${serverPath}`)).toBe(true);
    expect(check(`node -e "${serverPath}"`)).toBe(false);
    expect(check(`node --eval "${serverPath}"`)).toBe(false);
    expect(check(`node -p "${serverPath}"`)).toBe(false);
    expect(check(`node -pe "${serverPath}"`)).toBe(false);
    expect(check(`node -e "require('${serverPath}')"`)).toBe(false);
    expect(check(`node /tmp/other.js ${serverPath}`)).toBe(false);
    expect(check(`node --require ${serverPath} /tmp/other.js`)).toBe(false);
    expect(check(`node -- ${serverPath}`)).toBe(true);
  });

  it("requires a matching start token even when the command has the exact server path", () => {
    const file = path.join(dir, "server.pid");
    daemon.__test__.writePidAtomic(file, 4242, { startToken: "started-at-noon" });
    const options = {
      isAlive: () => true,
      processCommandLine: () => `node ${serverPath}`,
      serverPath,
      pidRecordFile: file,
    };
    expect(daemon.__test__.isOurServer(4242, options)).toBe(false);
    expect(daemon.__test__.isOurServer(4242, {
      ...options, processStartToken: () => "reused-pid-later",
    })).toBe(false);
    expect(daemon.__test__.isOurServer(4242, {
      ...options, processStartToken: () => "started-at-noon",
    })).toBe(true);
  });

  it("uses the recorded start token when Next has replaced its process title", () => {
    const file = path.join(dir, "server.pid");
    daemon.__test__.writePidAtomic(file, 4242, { startToken: "started-at-noon" });
    const options = {
      isAlive: () => true,
      processCommandLine: () => "next-server (v16.4.6)",
      serverPath,
      pidRecordFile: file,
    };
    expect(daemon.__test__.isOurServer(4242, {
      ...options,
      processStartToken: () => "started-at-noon",
    })).toBe(true);
    expect(daemon.__test__.isOurServer(4242, {
      ...options,
      processStartToken: () => "reused-pid-later",
    })).toBe(false);
  });
});
