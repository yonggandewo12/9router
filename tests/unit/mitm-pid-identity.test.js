import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const manager = require("../../src/mitm/manager.js");
let child;

afterEach(() => {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  child = null;
});

describe("MITM PID identity", () => {
  it("rejects a live PID whose command is not the MITM server", () => {
    expect(manager.__test__.mitmPidMatches({
      pid: process.pid,
      startToken: "",
      serverPath: "/definitely/not/the/mitm/server.js",
    })).toBe(false);
  });

  it("accepts only a process running the recorded server path", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mitm-identity-"));
    const serverPath = path.join(dir, "server.js");
    fs.writeFileSync(serverPath, "setInterval(() => {}, 1000);\n");
    child = spawn(process.execPath, [serverPath], { stdio: "ignore" });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });

    expect(manager.__test__.mitmPidMatches({ pid: child.pid, startToken: "", serverPath })).toBe(true);
    expect(manager.__test__.mitmPidMatches({
      pid: child.pid,
      startToken: "",
      serverPath: path.join(dir, "other-server.js"),
    })).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
