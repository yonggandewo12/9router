// Behavior-level coverage for the OAuth poll decision logic (Issue: after a
// completed/errored/timed-out attempt, "Try Again" / reopening the modal never
// polled again because the processed flag was still set when the poll effect
// ran). beginOAuthPoll clears the flag for every new attempt.
import { describe, expect, it } from "vitest";
import {
  beginOAuthPoll,
  oauthPollDecision,
  pollMaxAttempts,
  OAUTH_POLL_INTERVAL_MS,
} from "../../src/shared/utils/oauthPoll.js";

describe("beginOAuthPoll", () => {
  it("starts a fresh attempt with the processed flag cleared", () => {
    expect(beginOAuthPoll()).toEqual({ attempts: 0, processed: false });
  });

  it("a retry after a completed attempt still polls (flag reset)", () => {
    // Previous attempt finished → processed true.
    const prev = { attempts: 5, processed: true };
    expect(oauthPollDecision({ provider: "chatgpt", ...prev, cancelled: false, status: "pending" }).action).toBe("stop");
    // New attempt resets the flag, so polling resumes.
    const next = beginOAuthPoll();
    expect(oauthPollDecision({ provider: "chatgpt", ...next, cancelled: false, status: "pending" }).action).toBe("continue");
  });
});

describe("oauthPollDecision", () => {
  const base = { provider: "chatgpt", attempts: 1, processed: false, cancelled: false };

  it("continues while pending", () => {
    expect(oauthPollDecision({ ...base, status: "pending" })).toEqual({ action: "continue" });
  });

  it("stops when cancelled (modal closed)", () => {
    expect(oauthPollDecision({ ...base, cancelled: true, status: "pending" }).action).toBe("stop");
  });

  it("stops when already processed", () => {
    expect(oauthPollDecision({ ...base, processed: true, status: "pending" }).action).toBe("stop");
  });

  it("terminates on done", () => {
    expect(oauthPollDecision({ ...base, status: "done" })).toEqual({ action: "done", processed: true });
  });

  it("terminates on error", () => {
    expect(oauthPollDecision({ ...base, status: "error" })).toEqual({ action: "error", processed: true });
  });

  it("times out at the provider max attempts", () => {
    expect(oauthPollDecision({ ...base, attempts: pollMaxAttempts("chatgpt"), status: "pending" }))
      .toEqual({ action: "timeout", processed: true });
  });

  it("done wins over the timeout boundary", () => {
    expect(oauthPollDecision({ ...base, attempts: pollMaxAttempts("chatgpt"), status: "done" }).action).toBe("done");
  });
});

describe("pollMaxAttempts", () => {
  it("gives google-ai-plan a longer window than the default", () => {
    expect(pollMaxAttempts("google-ai-plan")).toBeGreaterThan(pollMaxAttempts("chatgpt"));
    expect(pollMaxAttempts("chatgpt")).toBe(200);
    expect(pollMaxAttempts("google-ai-plan")).toBe(400);
  });

  it("uses a 1.5s interval", () => {
    expect(OAUTH_POLL_INTERVAL_MS).toBe(1500);
  });
});
