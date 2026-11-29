import { describe, it, afterAll, afterEach, expect } from "vitest";
import { createRequire } from "node:module";

const requireCjs = createRequire(import.meta.url);
const cp = requireCjs("child_process");

// daemon.js destructures execSync at load time, so the stub must be installed
// before the first require. Every process operation below is a fake: these tests
// never spawn or signal a real process.
const realExecSync = cp.execSync;
let execSyncCalls = [];
let execSyncImpl = realExecSync;
cp.execSync = (...args) => {
  execSyncCalls.push(args[0]);
  return execSyncImpl(...args);
};

const daemon = requireCjs("../../cli/src/cli/commands/daemon.js");
const { isOurServer, terminateTree, processCommandLine, commandHasExactPath } = daemon.__test__;

const realPlatform = process.platform;
const asPlatform = (p) => Object.defineProperty(process, "platform", { value: p, configurable: true });
function restore() {
  asPlatform(realPlatform);
  execSyncImpl = realExecSync;
  execSyncCalls = [];
}
afterEach(restore);
afterAll(restore);

const SERVER_PATH = "/opt/9router-proxy/app/custom-server.js";

describe("daemon PID identity", () => {
  it("rejects a live PID whose command line is not our exact server", () => {
    expect(isOurServer(4242, {
      isAlive: () => true,
      processCommandLine: () => "sleep 30",
      serverPath: SERVER_PATH,
    })).toBe(false);
  });

  it("accepts the exact script path, including quoted paths containing spaces", () => {
    const serverPath = "/opt/9Router Proxy/app/custom-server.js";
    expect(commandHasExactPath(`node "${serverPath}"`, serverPath)).toBe(true);
    expect(commandHasExactPath(`node "${serverPath}" --port 20128`, serverPath)).toBe(true);
    expect(commandHasExactPath(`node -e "${serverPath}"`, serverPath)).toBe(false);
    expect(commandHasExactPath(`node app.js "${serverPath}"`, serverPath)).toBe(false);
  });

  it("reads the command line through CIM on Windows", () => {
    asPlatform("win32");
    execSyncImpl = () => `C:\\node.exe ${SERVER_PATH}\n`;
    expect(processCommandLine(4242)).toContain(SERVER_PATH);
    expect(execSyncCalls[0]).toMatch(/Get-CimInstance Win32_Process -Filter 'ProcessId=4242'/);
  });

  it("rejects generic next-server and similarly named paths", () => {
    for (const command of [
      "node /other/node_modules/next/dist/bin/next-server",
      "node /opt/another-9router-proxy/app/custom-server.js",
      `editor ${SERVER_PATH}.bak`,
    ]) {
      expect(isOurServer(4242, {
        isAlive: () => true,
        processCommandLine: () => command,
        serverPath: SERVER_PATH,
      })).toBe(false);
    }
  });
});

describe("daemon stop", () => {
  it("signals the whole process group and leader on POSIX", () => {
    const signals = [];
    terminateTree(4242, "SIGTERM", {
      platform: "darwin",
      killPid: (pid, signal) => signals.push([pid, signal]),
    });
    expect(signals).toEqual([[-4242, "SIGTERM"], [4242, "SIGTERM"]]);
  });

  it("walks the process tree with taskkill on Windows", () => {
    execSyncImpl = () => "";
    terminateTree(4242, "SIGTERM", { platform: "win32" });
    expect(execSyncCalls[0]).toBe("taskkill /T /PID 4242");
    execSyncCalls = [];
    terminateTree(4242, "SIGKILL", { platform: "win32" });
    expect(execSyncCalls[0]).toBe("taskkill /T /F /PID 4242");
  });
});
