import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = new URL("../../scripts/efficiency-baseline.mjs", import.meta.url);
let tempDir;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-efficiency-"));
  fs.mkdirSync(path.join(tempDir, "db"), { recursive: true });
  const db = new DatabaseSync(path.join(tempDir, "db", "data.sqlite"));
  db.exec(`
    CREATE TABLE usageHistory (
      provider TEXT, model TEXT, timestamp TEXT, promptTokens INTEGER,
      completionTokens INTEGER, cost REAL, tokens TEXT
    );
    CREATE TABLE requestDetails (provider TEXT, timestamp TEXT, data TEXT);
  `);
  const now = new Date().toISOString();
  db.prepare("INSERT INTO usageHistory VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "codex", "gpt-test", now, 100, 10, 0.01,
    JSON.stringify({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 40, cache_creation_tokens: 10 } }),
  );
  db.prepare("INSERT INTO usageHistory VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    "claude", "claude-test", now, 999, 999, 9,
    JSON.stringify({ prompt_tokens: 999, completion_tokens: 999 }),
  );
  db.prepare("INSERT INTO requestDetails VALUES (?, ?, ?)").run(
    "codex", now, JSON.stringify({ latency: { total: 100, prep: 10 } }),
  );
  db.prepare("INSERT INTO requestDetails VALUES (?, ?, ?)").run(
    "claude", now, JSON.stringify({ latency: { total: 900, prep: 90 } }),
  );
  db.close();
});

afterEach(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("efficiency baseline", () => {
  it("counts nested cache fields and keeps latency samples provider-scoped", () => {
    const output = execFileSync(process.execPath, [script.pathname, "--days", "7", "--provider", "codex", "--json"], {
      encoding: "utf8",
      env: { ...process.env, DATA_DIR: tempDir },
    });
    const report = JSON.parse(output);
    expect(report.totals).toMatchObject({ requests: 1, prompt: 100, read: 40, write: 10, full: 50 });
    expect(report.latency).toHaveLength(1);
    expect(report.latency[0]).toMatchObject({ provider: "codex", samples: 1, prepP50: 10 });
  });
});
