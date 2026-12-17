// Pure decision logic for the OAuth server-side poll loop. Extracted from
// OAuthModal so the start/stop/terminal decisions are unit-testable without a
// DOM renderer. The component resets its processed flag through beginOAuthPoll
// on every new attempt, so a retry after a completed/errored attempt still polls.

export const OAUTH_POLL_INTERVAL_MS = 1500;
// Google's consent/plan-upgrade screen can run past 5 minutes; its proxy keeps
// the listener for 10, so poll at least that long.
export const OAUTH_POLL_MAX_ATTEMPTS = { default: 200, "google-ai-plan": 400 };

export function pollMaxAttempts(provider) {
  return OAUTH_POLL_MAX_ATTEMPTS[provider] ?? OAUTH_POLL_MAX_ATTEMPTS.default;
}

// A new sign-in attempt always starts polling with a cleared processed flag.
// This is the fix for "Try Again / reopen never polls": the flag from a previous
// attempt must not gate the new one.
export function beginOAuthPoll() {
  return { attempts: 0, processed: false };
}

// Decide what one poll tick should do.
//  - cancelled/processed → stop (no further scheduling)
//  - done/error → terminal, mark processed
//  - max attempts reached → timeout terminal
//  - otherwise → schedule the next tick
export function oauthPollDecision({ provider, attempts, processed, cancelled, status }) {
  if (cancelled || processed) return { action: "stop" };
  if (status === "done") return { action: "done", processed: true };
  if (status === "error") return { action: "error", processed: true };
  if (attempts >= pollMaxAttempts(provider)) return { action: "timeout", processed: true };
  return { action: "continue" };
}
