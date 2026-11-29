import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const input = require("../../cli/src/cli/utils/input.js");
const tray = require("../../cli/src/cli/tray/tray.js");

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("selectMenu Ctrl+C", () => {
  it("cleans up the menu and emits SIGINT instead of exiting directly", async () => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    const oldIsTTY = stdin.isTTY;
    const oldSetRawMode = stdin.setRawMode;
    const oldSetEncoding = stdin.setEncoding;
    const oldResume = stdin.resume;
    let keypressHandler;
    Object.defineProperty(stdin, "isTTY", { value: true, configurable: true });
    stdin.setRawMode = vi.fn();
    stdin.setEncoding = vi.fn();
    stdin.resume = vi.fn();
    vi.spyOn(readline, "emitKeypressEvents").mockImplementation(() => {});
    vi.spyOn(stdin, "on").mockImplementation(function (event, handler) {
      if (event === "keypress") keypressHandler = handler;
      return this;
    });
    vi.spyOn(stdin, "removeListener").mockImplementation(function (event, handler) {
      if (event === "keypress" && handler === keypressHandler) keypressHandler = null;
      return this;
    });
    vi.spyOn(stdout, "write").mockImplementation(() => true);
    vi.spyOn(console, "log").mockImplementation(() => {});
    const emit = vi.spyOn(process, "emit").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {});
    try {
      const menu = input.selectMenu("Test", [{ label: "Exit" }]);
      expect(keypressHandler).toBeTypeOf("function");
      keypressHandler("\x03", { name: "c", ctrl: true });
      expect(emit).toHaveBeenCalledWith("SIGINT");
      expect(exit).not.toHaveBeenCalled();
      expect(keypressHandler).toBeNull();
      // The old implementation exited here; the fixed one leaves settlement to
      // the unified SIGINT owner, so do not await the menu promise.
      void menu;
    } finally {
      Object.defineProperty(stdin, "isTTY", { value: oldIsTTY, configurable: true });
      stdin.setRawMode = oldSetRawMode;
      stdin.setEncoding = oldSetEncoding;
      stdin.resume = oldResume;
    }
  });
});

describe("killTray", () => {
  it("waits for child exit and clears escalation/poll timers", async () => {
    vi.useFakeTimers();
    const proc = new EventEmitter();
    proc.pid = 4242;
    proc.kill = vi.fn();
    const instance = {
      _process: proc,
      kill: vi.fn(),
    };
    const cleanup = tray.killTray(instance, {
      isAlive: () => true,
    });
    expect(instance.kill).toHaveBeenCalledWith(true);
    await vi.advanceTimersByTimeAsync(800);
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
    proc.emit("exit", 0);
    await cleanup;
    expect(instance.kill).toHaveBeenLastCalledWith(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
