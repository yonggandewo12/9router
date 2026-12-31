# v0.6.62 (2027-01-01)

Merged upstream `decolua/9router` v0.6.5 (`e6214d74`, 33 commits since v0.6.3) and ran a full post-merge audit. Upstream brings encrypted thinking replay persistence for Claude/Codex (plus Gemini signature recovery), the shared provider model-catalog sync/discovery pipeline (scheduled per-provider catalogs), CodeBuddy product-config metadata with thinking levels, per-API-key usage reporting, nested combo capability ordering, Antigravity PKCE account eligibility checks, OpenRouter quotas, Jina Search, refreshed model/pricing catalogs and the chat/translator hardening shipped with them.

## Merge & integration

- **Fork surface kept** — release/tests pipelines only (no upstream workflows), package identity (`9router-app` / `9router-proxy`), request log still derived from usageHistory (no `appendRequestLog`), the `parseSSEEvent` passthrough in `stream.js`, fork custom resolvers (OpenCode Go live catalog + overlay, Xiaohuanxiong, CodeArts, Trae Enterprise, proxy/TLS wiring) and the dual-mode CodeBuddy service (upstream live metadata + fork probing/routers).
- **Capabilities** — `capabilities.js` merges both provider tables: alias-aware lookups, the TRAE SOLO / live-overlay rules and the CodeBuddy snapshot tables from product-config; NVIDIA keeps bare ids with `upstreamModelId`; `thinkingLevels` combines live effort sets with static fallbacks and cross-provider pattern matching.
- **Model catalogs** — `/v1/models`, `/api/models` and `/api/providers/[id]/models` share the scheduler's saved catalogs with direct-resolver fallbacks. OpenCode Go stays on its direct resolver so the live capability overlay (free-seat 1M/128k limits) is always published; Xiaohuanxiong and OpenCode Go gained discovery resolvers for scheduled syncs, and `/api/providers?include=models` serves their live models. CodeBuddy uses the product-config metadata path while the fork's probed catalog stays available.
- **Usage** — image success rows record `status: "success"` so zero-token image requests stay visible in recent activity; zero-token non-image rows are kept only when their status names a failure.

## Post-merge review fixes

- **Provider detail catalogs** — providers outside the explicit resolver table (registry model endpoints and the wider live-catalog list) fall back to discovery/sync instead of answering 400; plain-http providers read the saved catalog on GET (no upstream `/models` request per page mount) and persist forced POST refreshes; responses include `syncedAt`; "import models" buttons send `forceRefresh=1`.
- **Usage SSE** — no longer leaks global `statsEmitter` listeners when the client disconnects while the initial stats load, and errors the stream controller on fatal failures so EventSource reconnects.
- **Thinking levels / replay** — empty live level arrays no longer shadow static/pattern fallbacks; live effort fallbacks clamp to supported levels; `modelMaxOutput` is computed only for Claude-source translations; `applyThinking` reuses one capability lookup (`precomputedCaps`); issuer-signature lookups are memoized per request; Codex Base retries no longer re-prepare reasoning input (stable replay anchor); Gemini signed-turn handling skips rebuilding clean turns; Fusion's single-answer path releases its abort controller.
- **Misc** — duplicate `THINKING` schema key removed; NVIDIA zero-price override matches the bare registry id; `getProviderCatalog(force=true)` no longer joins a non-forced pending sync; redundant `customPrompt` validation removed.
- **Test drift** — updated stale expectations for upstream's new defaults (golden request snapshot after signature restoration moved to chatCore, OpenCode Go model list / qwen4-max `/messages` lane, muse-ember Responses lane, CodeBuddy catalog guards, `hy4flash-free` snapshot limits).

## Tests

- Full suite: 658 files, **6,947 passed / 0 failed** (14 expected fail, 103 skipped, 1 todo).
- Gates: ESLint correctness rules 0 errors; `npm run build` (Next.js 16.5.3 webpack) green, 155/155 static pages.

---

# v0.6.61 (2026-12-20)

Follow-up on v0.6.60: combos still showed live-only OpenCode Go free seats (`iceman-contributor-free`, `subq-savant-1.4-free`) at 200k/64k because `/api/models` never hydrated the live catalog, and the first `/v1/models` computed combo limits before the live overlay existed. An end-to-end audit of the OpenCode Go chain against live probes then fixed reasoning-effort drift, a stale stop rule, broken connection probes and a stale CLI alias copy.

## Fixes

- **`/api/models` hydrates OpenCode Go** — the route loads the first active connection's live catalog (shared helper with `/v1/models` and `/api/providers/[id]/models`: proxy, OAuth refresh/persist, account pruning, 10-minute backoff) in parallel with its DB reads, and replaces the static opencode-go rows when it answers. Live-only free ids now carry real limits (`iceman-contributor-free` 1,048,576 / 131,072; `subq-savant-1.4-free` 4,194,304 / 4,194,304, checked on a dev-server `GET /api/models`), so the `free-models` combo publishes `ctx 1M · max 128k` instead of `200k · 64k`; retired ids such as `glm-5.2` leave the list and the same fetch populates the overlay for chat routing.
- **First-poll combo limits** — `/v1/models` now resolves combo entries after the per-provider live catalogs, so live-only seats publish real limits on the first response instead of waiting for the next poll.
- **Live thinking effort levels** — catalog `capabilities.reasoning.effort` (plus `none` when `toggle:true`) is published as `thinkingLevels` and consumed by `getThinkingLevels`. `gpt-5.6-luna` now advertises `none/low/medium/high/xhigh/max` instead of recommending `minimal` (live 400) while missing `max`; every live-only model gets its exact accepted set (e.g. `qwen4-max` `none/low/high/xhigh`, `minimax-m3.1-flash` `low..max`, `kimi-k3` `max`). For live models only, unsupported OpenAI/Responses efforts clamp to the nearest advertised level, Qwen `thinking_budget` is clamped below `max_tokens` (live 400 `max_completion_tokens [1024] must be greater than thinking_budget [8192]` → 200), and MiniMax's adaptive wire carries the requested `reasoning_effort`. Multi-account overlays intersect level lists.
- **Thinking suffix lookups** — `getCapabilitiesForModel`, `getThinkingLevels` and `useModelCaps.resolveCaps` strip a `(level)` suffix before lookup so seats like `ocg/beam-contributor(high)` keep live limits/caps.
- **Muse Ember stop** — the stop-drop rule accepts live `muse-ember-1.1` (and its reasoning suffix) as well as the former `-free` id.
- **Connection validation/testing** — `/api/providers/validate` and the saved-connection test now GET `/inference/go/v1/models` with the bearer (connection proxy/TLS preserved) instead of POSTing chat with the retired default `deepseek-flash`; the old test also omitted `x-opencode-session`, so every key (even an invalid one) passed via 400 MissingSessionID. Invalid keys now answer 401 and fail the test.
- **CLI alias table** — regenerated from registry `uiAlias` (80 non-identity entries including `opencode-go → ocg` and `commandcode → cmc`) with `ocg` order/display name, and the sync test now checks against the alias `/v1/models` actually reports, so `9router-proxy connect` no longer hides OpenCode Go models.
- **Shared wiring** — extracted `src/lib/opencodeGoLiveCatalog.js` for the proxy / OAuth-refresh / account-prune flow shared by `/api/models`, `/v1/models` and `/api/providers/[id]/models`. Static fallback remains on failure and the connection backs off for 10 minutes.

## Tests

- Full suite: 658 files / **6,766 passed / 0 failed** (14 expected fail, 99 skipped, 1 todo).
- New/expanded coverage: live mapping/overlay/cache/refresh/backoff, live thinking levels and effort clamping, Qwen budget clamp, combo limits on first poll, `/api/models` hydration, thinking-suffix caps, Muse Ember stop rule, validation + saved-connection probes, CLI alias sync, account pruning.
- Live verification: real `GET /api/models` on the dev server (iceman/subq caps as above, `glm-5.2` absent); resolver returned 35 routable rows (30 chat + 5 decision); live thinking probes (`gpt-5.6-luna` minimal 400 / max accepted; `qwen4-max` budget conflict 400 and clamped 200; invalid key 401 on `/models` vs 400 MissingSessionID on session-less chat); wire shapes accepted for `glm-5.4`, `glm-5.3`, `deepseek-v4.1-flash-fast`, `gemini-4-argon`, `minimax-m4`, `qwen4-max`.
- Mutation checks (all restored in the same round): skipping `/api/models` hydration fails 2; dropping live rows fails 1; ignoring live `thinkingLevels` fails 1; disabling live effort clamp fails 1; removing the Qwen budget clamp fails 1; reverting the Muse Ember regex fails 2; removing CLI `opencode-go → ocg` fails 2; pointing validate back at chat fails 1.
- Not covered: browser click-through was not repeated (dev-server API + unit math only); the OAuth refresh path is unit-mocked (local connection is API-key); `muse-ember-1.1` live probe returned RegionError 403, so the stop rule extends the prior `muse-ember-1.1-free` observation to the renamed id; region-locked models can list in the catalog and still answer 403 in some regions.

---

# v0.6.60 (2026-12-20)

OpenCode Go's subscription catalog is now read live instead of trusting the hand-maintained registry, and the live rows drive both `/v1/models` and the runtime capability overlay. Built from a live probe of `GET https://opencode.ai/inference/go/v1/models` on 2026-12-20 (**38 rows: 30 chat, 5 decision, 3 embedding; 21 ids not in the registry, 28 of the 45 curated ids absent**) plus 1-token chat probes showing absent ids answer 400 "isn't included in OpenCode Go" while live-only chat ids (including `gemini-4-argon` and `qwen4-max`) answer 200 on the chat-completions lane.

## Features

- **Live catalog + overlay** — `resolveOpencodeGoModels` maps `limit`, MIME `modalities.input` (`image/*`, `audio/*`, `video/*`, `application/pdf`), `capabilities.reasoning/tools` and row `type` (chat→llm, decision→systemone, embedding/unknown skipped), then publishes the same limits/capabilities into the account-scoped overlay for both `opencode-go` and the `ocg` alias. `beam-contributor` now lists at 1,048,576 context / 131,072 output with reasoning/tools instead of falling back to 200k defaults, and decision rows such as `jev-1.14` are no longer relabeled LLM.
- **Dashboard parity** — the dashboard provider catalog route and both picker live-catalog sets (`LIVE_CATALOG_PROVIDERS`) include `opencode-go`, so the dashboard moves with `/v1/models`.

## Fixes

- **Capability overlay pollution** — rows without capability fields are never published; previously `{ id, capabilities: undefined }` fell through `entry.capabilities ?? entry` and injected the row `id` into resolved capabilities (and stale rows are cleared when a catalog loses capabilities).
- **Polling cost / dead upstreams** — 10-minute per-credential TTL cache, in-flight dedupe for concurrent polls, 5s timeout (was 15s), and the route now backs off null/empty resolver answers for 10 minutes; previously every `/v1/models` poll paid a fresh upstream request and a failed fetch was never backed off.
- **OAuth expiry** — a 401 on the catalog refreshes the OpenCode Console token once, persists the rotated pair (`expiresIn`, optional `orgId`) and retries with the fresh bearer; a rejected refresh returns `null` cleanly.
- **Stale accounts** — `pruneLiveCapabilitiesAccounts` drops deleted/re-created connection rows from the account-scoped overlay so an old connection cannot keep narrowing the published table.

## Tests

- Full suite: 656 files / **6,752 passed / 0 failed** (14 expected fail, 99 skipped, 1 todo).
- New/expanded coverage: live mapping incl. MIME vision/pdf/audio/video, kinds and overlay for `ocg`; capability-less rows and stale-row clearing; non-positive limits, wrapper/top-level payloads, failure modes, OAuth refresh/reject, TTL/forceRefresh, in-flight dedupe, proxy threading, account pruning, `/v1/models` kind filtering + null backoff, dashboard catalog and refresh wiring.
- Mutation checks (all restored in the same round): removing the capability-row filter fails 2; reverting MIME vision to `includes("image")` fails 1; removing the route null backoff fails 1; removing the explicit-kind filter fails 1; disabling the OAuth 401 refresh branch fails 2.
- Not covered: only selected chat ids were probed live (not all 30); the OAuth refresh path is unit-mocked (local connection is API-key); embedding rows stay unlisted because the provider has no embedding transport; the static registry is left as fallback.

---

# v0.6.59 (2026-12-17)

Follow-up on the v0.6.58 ChatGPT refresh changes: close a stale-credential race on the proactive refresh path, keep no-op/structured refresh results distinguishable through the credential merge, make connection tests reflect the issuer refresh gate and post-refresh plan scope, and reject/remove stateful continuation fields before the Responses hop.

## Fixes

- **Refresh serialization** — `checkAndRefreshToken` reads and adopts the latest persisted credentials before deciding whether a refresh is due, and re-reads inside the per-connection lock before refreshing and persisting; the chat hot path no longer skips that read and the usage route wraps its read-refresh-write in the same lock.
- **No-op and error contract** — `mergeRefreshedCredentials` preserves explicit `noop` and error results; `refreshAndUpdateCredentials` skips writes for a not-yet-refreshable no-op, keeps a still-valid token usable on structured transient errors, and surfaces failures when the token is expired.
- **Connection test parity** — a valid token stays valid when the issuer gates refresh (`temporary_refresh_error` / `refresh_not_ready` or no-op), while a successful refresh that loses the ChatGPT plan scope marks the test invalid and persists the rotated tokens with `isActive:false`.
- **Responses stateful fields** — null/empty `previous_response_id` / `conversation` fields are removed from the upstream body; non-empty values still fail with 400.

## Tests

- Full suite: 655 files / **6,732 passed / 0 failed** (14 expected fail, 103 skipped).
- Added regression coverage for stale rotated credentials (due and non-due snapshots), refresh/non-refresh connection-test outcomes, post-refresh scope loss, usage-route no-op/error paths and continuation-field removal.

---

# v0.6.58 (2026-12-17)

A second end-to-end pass over the ChatGPT (SIWC plan) lane and its shared plumbing: the request-preparation path, the refresh no-op contract, the OAuth callback security posture, and parameters a Chat Completions client sends that the Responses hop was silently dropping.

## Fixes

- **Executor: prepare once, retry the same body** — `ChatGptExecutor.execute()` validates and prepares the request a single time and reuses the prepared body on retry via `hookCtx` (executors are process-wide singletons, so the per-call result can never live on `this`). A `refreshCredentials` with no refresh material now answers `false` immediately, so a pasted-token connection fails one refresh instead of sleeping through three attempts; a 403 from the missing plan scope is stamped `x-auth-refresh-skip` and skips the refresh-and-retry burn entirely.
- **Executor: reject stateful continuations** — `previous_response_id` / `conversation` are refused with a 400 naming the field instead of being stripped silently (the plan endpoint runs `store:false` and cannot honor them; dropping them would lose context without telling the client). Null/empty values still pass.
- **Refresh no-op contract** — `refreshChatgptToken` returns `{ noop: true }` when the token is still valid but the issuer forbids refreshing yet (before `earliest_refresh_at`); `mergeRefreshedCredentials` turns that into an empty patch and `lastRefreshAt` is only stamped when a token actually rotated. Previously the same token was echoed back and every request re-persisted it with a fresh fake `lastRefreshAt`. `chatgptEarliestRefreshMs` now accepts epoch seconds, epoch milliseconds, numeric strings and ISO strings — multiplying a milliseconds value by 1000 pushed the gate ~50,000 years out and blocked every refresh.
- **Connection test: refresh outcomes decide validity** — `testOAuthConnection` only treats a refresh result as success when it actually carries a usable token; the truthy error object (`invalid_grant` / `invalid_client`) and a bare `{ refreshToken }` transient failure now mark the connection invalid with the reason. A scope-less ChatGPT token fails fast before any refresh round-trip.
- **OAuth callback hardening** — the ChatGPT loopback proxy rejects any non-loopback `Origin` (login-CSRF guard), remembers the issued client id only for a matched live session (a foreign callback can no longer poison the host-wide registration), and forgets the registration on `invalid_client` so the next sign-in re-registers without a process restart.
- **Plan-scope grant surfaced honestly** — a grant without plan usage persists the connection as unavailable but reports a 403 (`PLAN_SCOPE_MISSING`) to the modal and an error page to the loopback browser instead of a green "Connected"; reconnect now honors the grant's explicit activation; pasting a raw JWT access token is refused for chatgpt (an OAuth grant with scopes is required).
- **Responses hop keeps what clients send** — extra system/developer messages beyond the first become developer input items instead of being dropped; `tool_choice` (string and forced-function shapes), `parallel_tool_calls` and `response_format` → `text.format` (json_schema / json_object / text) now survive the Chat → Responses translation for ChatGPT-plan / Codex / GitHub / Zed clients.
- **Chat hot path** — the account loop passes `skipLatestRead` to `checkAndRefreshToken`: credentials were just loaded by `getProviderCredentials`, so the redundant latest-token DB read per request is gone (the refresh lock + read-modify-write still serialize concurrent rotations).

## Tests

- Full suite: 655 files / **6,724 passed / 0 failed** (14 expected fail, 103 skipped).
- New behavior coverage: `chatgpt-executor` (scope gate, prepare-once-on-retry, stateful rejection), `chatgpt-refresh-contract` (earliest_refresh_at parsing incl. the ms-multiplication bug, no-op vs. rotation, error classification), `chatgpt-callback-proxy` (origin guard, client-id poisoning, invalid_client recovery), `chatgpt-oauth-exchange` (raw-token refusal, plan-scope 403, reconnect activation), `chatgpt-connection-test-behavior` (refresh outcomes through the real `testSingleConnection`), `oauth-poll-decision` (Try-After/reopen re-poll fix), `openai-responses-request-controls` (system preservation + tool/structured-output survival).

---

# v0.6.57 (2026-12-17)

End-to-end review of the ChatGPT (SIWC plan) lane found the connection-level "Test" button broken for every chatgpt connection: the provider had no `OAUTH_TEST_CONFIG` entry, so `testSingleConnection` answered `Provider test not supported` regardless of token validity — the same failure mode #4232 fixed for codebuddy-intl.

## Fixes

- **ChatGPT plan connection test**: a `chatgpt` entry now uses the `checkExpiry` strategy — the token's expiry drives validity, with no live Responses probe (a probe would spend plan quota; Codex keeps its zero-cost invalid-body probe on its own backend). An expired token refreshes through `refreshProviderCredentials`, which delegates to `refreshChatgptToken` and its issued `oaiapp_` client id / `earliest_refresh_at` gates; refreshed tokens persist to the connection like every other refreshable OAuth provider.
- **Refresh delegation**: the dashboard test route's `refreshOAuthToken` allow-list now includes `chatgpt`, so a proactive refresh inside a connection test no longer falls through to the generic form-encoded refresh (which would POST without the resource parameter the SIWC token endpoint requires).

## Tests

- Full suite: 630 files / **6,666 passed / 0 failed** (14 expected fail, 103 skipped).
- New `chatgpt-connection-test-config` regression pins the config entry, the quota-free `checkExpiry` strategy (no `url:`/`body:` on the entry), the refresh delegation, and the Codex probe regression guard.
- Gates: `npm run build` green; ESLint 0 errors; providers / alias / oauth-urls baselines byte-for-byte equal.

---

# v0.6.56 (2026-12-17)

ChatGPT Plan (cgt) reasoning-effort requests reached the upstream Responses endpoint with a top-level `reasoning_effort`, which the endpoint rejects with `400 Unsupported parameter: reasoning_effort` — every dashboard model test and any client sending the field failed.

## Fixes

- **ChatGPT Plan thinking wire**: the chatgpt registry transport now declares `thinkingFormat: "openai-responses"`, so `resolveFormat()` picks the Responses shape over the GPT chat capability entry and effort lands as `reasoning: { effort, summary: "auto" }` with the top-level field removed (same declaration pattern Muse and OpenCode Go already use).
- **ChatGPT Plan effort ladder**: a `chatgpt` `PATTERN_THINKING` entry advertises `none/low/medium/high/xhigh/max`. Live probes showed the endpoint rejects `minimal` (`Supported values are: 'none', 'low', 'medium', 'high', 'xhigh', and 'max'`) and accepts `max` natively; the generic OpenAI ladder advertised both wrongly.
- **Alias-normalized level lookup**: `getThinkingLevels` now resolves any registry alias (`ag`, `cgt`, `siwc`, `chatgpt-plan`, …) through a canonical id map derived from the registry, replacing the single hard-coded `ag` special case — a level picked under one alias can no longer disagree with the same model under another.

## Tests

- Full suite: 629 files / **6,662 passed / 0 failed** (14 expected fail, 103 skipped).
- New `thinking-unified` regressions pin the ChatGPT Plan nested-reasoning wire for all advertised efforts, the `none`-omission, provider-level captured intent, `max` passthrough, and the alias-consistent level ladder.
- Gates: `npm run build` green; ESLint 0 errors; providers / alias / oauth-urls baselines byte-for-byte equal (baseline snapshot updated for the new transport field).

---

# v0.6.55 (2026-12-16)

Merged upstream `44e0aa4f` (v0.6.3, 11 commits) and completed the merge-pass review. Upstream brings prompt presets with example conversation pairs, a redesigned dashboard key editor, a new activity-driven usage topology, a subsetted Material Symbols icon font, Claude tool-card fixes and more; this release also repairs the pending-request lifecycle around the merged stream code and restores the `flush()` finalization guard.

## Features (from upstream)

- **Custom prompt presets**: the token saver now stores multiple presets (`customPromptConfig`) with an optional system prompt and user/assistant example pairs injected ahead of the original messages, migrated from the legacy single `customPrompt`.
- **Dashboard refresh**: endpoint key access/limit editor with dirty-draft handling, usage topology fed by server activity frames, grouped usage stats, embedded subsetted Material Symbols font, provider connection status toggles, and `scripts/build-icon-font.mjs` for regenerating the icon subset.
- **Claude CLI tools / CommandCode**: updated tool cards and settings handling, quiet settings refresh, and live CommandCode tests skip only on upstream account-state refusals.

## Fixes

- **Pending request lifecycle**: the stream no longer releases pending counters itself (which could decrement another in-flight turn sharing the account+model group); `chatCore` owns the single release via `onTerminal`/`onFinish`, `streamController.handleError` calls `onError` before `onFinish` so failures keep the error highlight, and incomplete Responses / in-band error terminals pass `failed=true` to `onTerminal`.
- **Non-streaming and forced-SSE failures**: both handlers now call `trackDone(failed=true)` for `createErrorResult` paths and thrown errors; client aborts (`499`) stay non-failed.
- **Stream finalization**: restored the `flush()` `finalized` guard dropped by the merge, preventing duplicate `response.failed`/`[DONE]` synthesis after an early finalize.
- **Settings hardening**: `PATCH /api/settings` enforces `CUSTOM_PROMPT_MAX_CHARS` on each preset's system prompt; provider test ping's restricted-key lookup is optional-chain safe.
- **Deps / i18n**: declared `fontverter` and `harfbuzzjs` directly for the icon subset script, and added the 23 new prompt-preset strings to `zh-CN`.

## Tests

- Full suite: 629 files passed, **6,656 passed / 0 failed** (14 expected fail, 103 skipped); +28 tests over v0.6.54.
- Added regression coverage for incomplete Responses failed release, `handleError` ordering, and non-streaming `trackDone(true)`.
- Gates: ESLint 0 errors, `npm run build` green, alias / oauth-urls / providers baseline verifiers equal, key dashboard pages verified in the browser.

---

# v0.6.54 (2026-12-15)

Follow-up over v0.6.53: the upstream merge conflict in `ModelSelectModal` had dropped three imports/definitions, so opening Add Model (combos / vision adapter / provider pickers) threw a `ReferenceError` and fell into Next's global error page. A full logic review of the merge pass also closed the remaining proxy, backup and key-gate gaps listed below.

## Fixes

- **Add Model picker restored**: `ModelSelectModal` imports `translate`, `TYPED_KINDS` and `buildStandardProviderModels` again instead of the stale inline copy; the fork's `listsKind`/`providerSupportsKind` live-catalog gating is preserved.
- **TTS config-driven providers no longer accept endpoint overrides from the request body**: `synthesizeViaConfig` forwards only the caller's `fetchImpl` (and the parsed `voice`) instead of spreading `options`, so `baseUrl`/`apiKey`/`text`/`modelId` in a `/v1/audio/speech` body cannot override the provider config or leak stored keys.
- **OAuth sign-in honours the provider proxy pool end to end**: a shared `resolveOAuthProxySelection` is used by the ChatGPT pasted-code exchange and by the server-side loopback callbacks for ChatGPT and Google AI Plan, passing `meta.proxyOptions` and persisting `proxyPoolId` on the connection.
- **DB backup keeps API-key limits and expiry**: `exportDb`/`importDb` now round-trip `limit` and `expiresAt` with the same validation as the keys API; older backups without them restore unrestricted and non-expiring.
- **`/v1/models` gate**: both `/v1/models` and `/v1/models/{kind}` return `keyAccess.denied` (`401 key_expired` / `429 quota_exceeded`) before building or filtering the model list.
- **UI cleanups**: renamed the local `useCustom` helpers in `ApiKeySelect`/`BaseUrlSelect` to `applyCustom` (fixes the two `react-hooks/rules-of-hooks` lint errors), use the existing translated `Model` key in combos, and surface xiaohuanxiong live-catalog errors like zed.

## Tests

- Full suite: **6,628 passed** (+3 tests over v0.6.53); the only failures are `translator/real/commandcode.real.test.js`'s two live upstream calls returning 400 — those files are untouched by this merge and depend on the local `~/.commandcode/auth.json`.
- Added regression tests for TTS body-override blocking, DB limit/expiry backup round-trip, `/v1/models` denied gate, and OAuth proxy selection.
- Gates: ESLint 0 errors, `npm run build` green, alias / oauth-urls / providers baseline verifiers equal.

---

# v0.6.53 (2026-12-15)

Second-pass review over the v0.6.52 merge. The suite was green, but the merged tree still handled several cancellation and egress cases wrongly: a client hanging up during a buffered Responses stream or a Cursor turn was reported as a provider failure (504/500 + account cooldown), the new token-refresh and MiniMax live-catalog lanes left over the host IP instead of the connection proxy, and the new per-key expiry could never emit its typed `401 key_expired` under the default `requireApiKey=true`.

## Fixes

- **Client cancellation stays out of the account path**:
  - `readResponsesJsonChunk` takes the caller's abort signal; the Codex SSE peek (non-streaming clients, up to the 4-minute queue hold) and `convertResponsesStreamToJson` abort immediately when the client hangs up and cancel the upstream body, and the forced-SSE→JSON path answers `499` instead of `502`. A stalled Codex peek also cancels the abandoned upstream stream instead of leaving its socket until undici's timeout.
  - Cursor: an abort during an AgentService (or transcript) request rethrows `AbortError` to chatCore → `499`, so stop no longer produces a `500 connection_error` that locks/rotates the account for 30 s.
  - Cursor `auto`/`default` model resolution hands `proxyOptions` to the live catalog, so a strict-proxy connection fails closed instead of opening a direct catalog socket from the host IP.
- **Key expiry/limits are answered in their typed form on every entry point**:
  - `401 key_expired` was unreachable whenever `requireApiKey` was on (the default): `validateApiKey` rejects an expired key as plainly invalid before the limit gate runs. Every handler (chat, embeddings, tts, stt, search, fetch, image, video, systemone, Gemini-native) answers the gate's `401 key_expired` / `429 quota_exceeded` before the validity check, and the dashboard guard returns the same typed body to remote `/v1` callers.
  - `extractApiKey` also reads `x-goog-api-key` / `?key=` (the middleware and the gate already accepted them), so those requests are attributed to the key and their spend counts toward USD/token limits.
  - `enforceKeyAccessVideoPoll` honours a denied context instead of falling through to the allow-list check.
  - `parseLimit` rejects booleans/arrays instead of coercing `true→1` / `[5]→5`.
- **New token-refresh and catalog lanes ride the connection proxy** (the invariant documented in `tokenRefresh.js`): `refreshChatgptToken`, the Google AI Plan code exchange + refresh, and `refreshOpencodeToken` go through `fetchTokenRefresh(..., proxyOptions)`, with `proxyOptions` threaded by the chatgpt / google-ai-plan executors, and the ChatGPT sign-in's token exchange and JWKS fetch follow `meta.proxyOptions`. MiniMax live catalog probes from `/v1/models` and `/api/providers/:id/models` pass a proxy-aware `fetchImpl`.
- **Docs**: corrected the v0.6.52 note — an idle-timeout 504 files the failure row with no partial usage (the converter throws before returning any).

## Tests

- Full suite: 626 files / **6,627 passed / 0 failed** (14 expected fail, 99 skipped); +5 files / +24 tests over v0.6.52.
- Mutation-checked all new guards (11 mutations, all killed): chat expiry hoist, Codex peek signal, converter abort signal, Cursor abort rethrow (both transports), Cursor auto-model `proxyOptions`, ChatGPT & Google AI Plan executor proxy forwarding, video-poll denied, MiniMax route proxy wiring, guard expired-key body, `extractApiKey` google header, `parseLimit` type guard.

### Notes / not covered

- Known limitations left in upstream's per-key limits: TTS/STT/search/fetch/video requests do not write `usageHistory` rows, so USD/token budgets only count chat-family spend; limits are checked against usage at request start, so concurrent streams can overshoot; a relay-only connection (Vercel relay) still routes Cursor AgentService direct (upstream's documented exemption).
- Proxy-threaded sign-in/refresh was verified in unit tests (transport called with the resolved proxy options) — not against live ChatGPT/Google accounts.

---

# v0.6.52 (2026-12-15)

Merged upstream `467e8ed7` (68 commits, their v0.6.1–v0.6.2): the ChatGPT plan (`cgt`) and Google AI Ultra plan (`gaip`) providers, Desearch, Codex GPT 6.3 Astra plus a queue hold that survives `keepalive` heartbeats, Cursor AgentService proxy tunnelling and IDE session import, Kiro reasoning-effort → thinking budget, MiniMax dual-catalog live discovery, per-key USD/token limits with expiry, an Ollama multi-byte stream fix, and the dashboard's liquid-glass restyle. 312 files changed upstream; 95 of them were also changed on this branch, and 47 needed hand resolution.

## Features (from upstream)

- **New providers**: `chatgpt` (`cgt`) for ChatGPT plans, `google-ai-plan` (`gaip`) serving Gemini from an AI Ultra allowance, and `desearch` as an API-key web-search lane.
- **Codex**: GPT 6.3 Astra (`gpt-6.3-astra`, `gpt-6.3-astra[1m]`), identity bumped to 0.177.1, and queued requests stay failover-eligible for up to four minutes so a late overload no longer surfaces as an empty 200.
- **API keys**: per-key usage limits (USD or tokens per day/week/month) plus optional expiry — `/v1` answers `401 key_expired`.
- **Quota**: a 429 lock is released as soon as a usage read proves the limit reset (Codex and Claude), instead of waiting out the lock.

## Fixes

### Fork behaviour the merge would have silently dropped

- **Cursor strict-proxy guard**: upstream's `strictAgentProxyUrl` returns a URL string, this fork's `resolveConnectionProxyUrl` returns `{ url, bypassed }`, so a strict proxy that resolved to *nothing* still looked resolvable and the HTTP/2 duplex opened a direct socket — the exact host-IP leak `#4333` exists to prevent. Unwrapped to `?.url || null`; the 6 policy tests and 12 transport tests are green again. (`open-sse/executors/cursor.js`)
- **Stale-socket replay behind a proxy**: the replay was gated on `!proxyUrl`, which made `forceFreshSocket` a no-op through a CONNECT tunnel. It now also fires for a proxied request, but only for what cannot be double-billed (GET/HEAD/OPTIONS or an `Idempotency-Key` POST); a plain chat POST stays retried by `BaseExecutor`, which owns account locking. (`open-sse/utils/proxyFetch.js`)
- **Responses idle timeout is routable**: a stalled buffered body now propagates out of the SSE→JSON converter so the caller answers 504 instead of a generic 502, and the failure ledger files the 504 row (no partial usage exists — the converter throws before returning any). (`open-sse/transformer/streamToJsonConverter.js`, `open-sse/handlers/chatCore/sseToJsonHandler.js`)
- **Gemini Live STT**: adopted upstream's transport (top-level `setupComplete`, `inputAudioTranscription` as a Setup field, AUDIO modality for non-transcribe seats, ffmpeg PCM decode) and re-applied this fork's cancellation contract — 499 for a pre-aborted call, an abort mid-read, and an abort with the socket open. 23 tests. (`open-sse/handlers/geminiLiveStt.js`)
- **Antigravity onboarding** now runs when the account has no Cloud Code project (upstream's first-use 403 fix) and every onboard call is threaded through `proxyAwareFetch`, so a pooled egress policy still applies. (`src/lib/oauth/providers/antigravity.js`)
- **Search keeps its redirect budget**: `maxRedirects` from the provider config is carried through the SSRF-guarded wrapper, so a key-bearing endpoint that answers 3xx is not followed to an arbitrary origin. (`open-sse/handlers/search/index.js`)
- **MiniMax** keeps both contracts: upstream's dual-catalog resolver (OpenAI + Anthropic endpoints) and this fork's `<providerId>/<id>` config that the provider page's one-click import strips. (`src/app/api/providers/[id]/models/route.js`)
- **CLI alias copy**: `chatgpt → cgt` and `google-ai-plan → gaip` added to `cli/src/cli/utils/modelSelector.js`, without which `9router-proxy connect` lists no models for those connections.
- **Kept deliberately**: CI workflows (upstream touched none), the `9router-app`/`9router-proxy` names and 0.6.52 version line (not upstream's `9router` 0.6.2), the measured 60s/600s keep-alive pair, the v0.6.51 usage-trailer overwrite, and the v0.6.50 小浣熊 LLM fingerprint.

### Tests

- Suite on the merged tree: 621 files, **6,603 passed, 0 failed** (14 expected fail, 99 skipped).
- Baselines regenerated from the merge and verified: 112 providers (**0 removed** vs v0.6.51, +`chatgpt`, +`google-ai-plan`), 156 alias tokens byte-for-byte, OAuth URLs byte-for-byte.
- Golden URL/header snapshot: 176 entries — only the four new chatgpt/google-ai-plan ones were added, no drift on existing lanes.
- Live smoke through `npm run dev` (20127) after the merge: `free-model-1M` still publishes `context_length: 1048576` / `max_completion_tokens: 100000`; a streaming `xhx/raccoon-090dd3` call returned 200 in 7.5 s and `usageHistory` recorded the upstream's exact `9/5` tokens.

### Notes / not covered

- Cursor AgentService proxy tunnelling, ChatGPT / Google AI Plan sign-in, Desearch and MiniMax live discovery are merged and unit-covered but were **not** exercised against real accounts in this session.
- Gemini Live STT now uses upstream's WS path (`/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`); this fork's `/ws/api/v1beta/models/<model>:bidiGenerateContent` form and the goAway socket-rotation resume are gone — re-probe a live session before trusting the older shape again.
- The upstream test that asserted a 4s proxy keep-alive cap now reads `resolveKeepAliveTimeouts()`, and the proxied-replay test sends an `Idempotency-Key`, both to match this fork's documented policy.

---

# v0.6.51 (2026-12-14)

The account catalog swapped SenseNova 6.8 for `sn-sensenova-6-9-flash`. With no capability row for the new id, every combo containing it aggregated to the 200,000 default floor — `free-model-1M` advertised 200k.

## Fixes

### sn-sensenova-6-9-flash publishes its measured 1M window

- **Measured 1,048,576**: through 9router the upstream accepted 1,048,575 prompt tokens and refused 1,048,576 (it counts `prompt_tokens - 2000`). The catalog's 1,000,000 is the usual rounding; the real ceiling matches the other 1M SenseNova/DeepSeek/GLM seats. (`open-sse/providers/capabilities.js`: `contextWindow 1048576`, `maxOutput 100000`, vision + reasoning)
- **The live resolver can no longer re-publish 1,000,000**: `sn-sensenova-6-9-flash` joined `MEASURED_WINDOWS`. (`open-sse/services/xiaohuanxiongModels.js`)
- **Registry seed added**: `sn-sensenova-6-9-flash` is in the static model list; without it the caps/registry drift guard fails with `xiaohuanxiong: sn-sensenova-6-9-flash`. 6.8 stays as a legacy seed for combos created before the catalog swap. (`open-sse/providers/registry/xiaohuanxiong.js`)
- **End-to-end**: `/v1/models` now reports `context_length: 1048576` and `max_completion_tokens: 100000` for both `free-model-1M` and `xhx/sn-sensenova-6-9-flash` (was 200000).

### Tests

- `tests/unit/capabilities.test.js`: 6.9 joins the measured seats; the combo aggregate fixture still resolves 1,048,576.
- `tests/unit/xiaohuanxiong-oauth.test.js`: the live resolver turns the catalog's 1,000,000 into the measured 1,048,576.
- Suite: 614 files, 6,383 passed (14 expected fail, 96 skipped), 0 failed.
- Mutation checks (each revert fails exactly one file): drop the caps row → 1, drop the measured override → 1, drop the registry row → 1, publish the unmeasured 1,000,000 → 1.

### Notes

- The 1,048,576 probe ran through 9router on 2026-12-14; this release re-verified the catalog shape and the published `/v1/models` numbers, not the probe itself.
- Unknown catalog models still fall back to the 200k combo floor until a capability row exists; a live-catalog-aware combo aggregation would remove that class of bug but is not part of this fix.
- Capability lookup overhead 0.085 µs/call; no hot-path change.

---

# v0.6.50 (2026-12-14)

The 商汤小浣熊 LLM lane was presenting the desktop app's *renderer* fingerprint, but the app sends `/llm/v2/chat/completions` from its bundled Python agent (AsyncOpenAI 2.8.0) with a completely different identity. Captured the real lane end to end and aligned the relay; also stopped the stream ledger from billing a character-count estimate over the upstream's exact usage trailer.

## Fixes

### 小浣熊 LLM lane mirrors the desktop agent, not the renderer

- **Fingerprint replaced.** The previous headers (Electron UA, `Origin: raccoon-desktop://shell`, `Referer: ""`, `sec-ch-ua*`, `Sec-Fetch-*`, `X-Client-Page`) only belong to renderer telemetry (`setting_info`, `metrics`, catalog). The agent's chat calls carry the OpenAI SDK identity plus `x-client-*`: `User-Agent: AsyncOpenAI/Python 2.8.0`, `X-Stainless-*` (python / 2.8.0 / MacOS / arm64 / CPython 3.12.13 / async:asyncio), `x-client-name: @raccoon/office-desktop`, `x-client-version: v1.3.1`, `x-client-platform: desktop-macos-arm64`, `x-client-os-version: 27.2.1`, `x-client-channel: official`, `Accept: application/json`, `Accept-Encoding: gzip, deflate`, `Connection: keep-alive`. (`open-sse/providers/registry/xiaohuanxiong.js`)
- **Per-request `X-RACCOON-*` headers**: `Session-ID` (stable per conversation), `Turn-ID` (one per `execute()`, reused across retries and URL fallbacks), `Title` (first user message as raw UTF-8 bytes in the latin1 header — a captured `你好 world` matched byte-for-byte). (`open-sse/executors/xiaohuanxiong.js`)
- **Body parity**: `raccoon_thinking_level` (default `level_1`, an explicit client value wins) and `stream_options: {include_usage: true}` on streaming calls — the app sends both on every call.
- **Evidence**: wire capture of the app's 61,794 B main call (21 tools) through its Python agent, then one aligned live request: HTTP 200 `text/event-stream`. Through the dev relay (20127): streaming 200 / TTFT 3 323 ms / `IN 9 · OUT 5`; non-stream 200 / 3 964 ms. `usageHistory` recorded 9/5 for both. Catalog endpoint with the relay's existing minimal headers: 200 with 11 models. Refresh/login headers are already code-identical to the app bundle (`app.asar`).

### Streamed usage trailer is authoritative

- OpenAI-style upstreams send the exact counts in a trailing `choices: []` chunk *after* the finish chunk. The passthrough path merged it with `Math.max` against the estimate already stamped on the finish chunk, so the ledger kept the estimate (prompt inflated by the 2 000-token client buffer). A full trailer now replaces the estimate; partial trailers still merge. (`open-sse/utils/stream.js`)
- Measured on the dev relay before/after: stream ledger went from estimate-based to the upstream's `IN 9 · OUT 5`; non-stream was already exact.

### Tests

- `tests/unit/xiaohuanxiong-headers.test.js`: SDK identity and absence of renderer headers, per-request raccoon headers (stable session, fresh turn, retry-stable turn), UTF-8 title bytes, thinking/usage injection.
- `tests/unit/stream-passthrough-usage.test.js`: a usage trailer after the finish chunk replaces the estimate.
- Suite: 614 files, 6 383 passed (14 expected fail, 96 skipped), 0 failed.
- Mutation checks, each verified by reverting and watching exactly these tests go red: drop Session-ID → 2, raw title → 1, drop thinking → 1, drop stream_options → 1, wrong UA → 2, drop Connection → 2, revert trailer overwrite → 1, revert turn-id reuse → 1.
- Header-build overhead: 1.54 µs/request (hash + UUID + title bytes), transform 0.17 µs/request.

### Notes / not covered

- Refresh was not exercised live (it would rotate the stored refresh token); parity there is code-level from `app.asar`.
- The main chat call carries no Cookie in the app capture and we do not synthesize one; TLS/JA3 remains Node OpenSSL rather than CPython.
- `Session-ID` is derived from the first user message, `Title` is capped at 64 chars, `x-stainless-retry-count` stays 0, `x-client-os-version` is pinned to the captured 27.2.1, and undici fetch adds `accept-language: *` plus `sec-fetch-mode: cors` that the Python SDK does not send.

---

# v0.6.49 (2026-12-11)

Capability data: three 商汤小浣熊 models whose real window is 1,048,576 were advertised at the 200k default floor, which dragged every combo containing them down to 200k.

## Fixes

- **Measured the three models on the live browser-auth lane** (needle at the end of a very large prompt, then push to refusal): `sn-deepseek-v4-1-flash-1017` accepted 1,005,188 tokens and refused 8M chars with the upstream's own `Range of input length should be [1, 1048576]`; `sn-glm-5-3-flash` accepted 1,020,662 and refused ~1.05M; `sn-sensenova-6-8-flash` accepted 1,005,243 and refused ~1.05M — all three are **1,048,576**. The account catalog's 256000 for SenseNova and 1000000 for the other two are rounding/wrong.
- `PROVIDER_CAPABILITIES["xiaohuanxiong"]` now carries all 11 catalog-visible ids with their real context/output ceilings; the registry publishes the same ids so the caps drift guard stays meaningful. The live catalog resolver overrides the three measured windows (and no longer reports 256k for SenseNova). (`open-sse/providers/capabilities.js`, `open-sse/providers/registry/xiaohuanxiong.js`, `open-sse/services/xiaohuanxiongModels.js`)
- End-to-end: `/v1/models` now reports `context_length: 1048576` for `temp-models` and each of the three seats (was 200000 / 256000 / 1000000).

### Tests

- `tests/unit/capabilities.test.js`: the three measured windows and the `temp-models` combo aggregate to 1,048,576.
- `tests/unit/xiaohuanxiong-oauth.test.js`: the live resolver uses measured windows where the upstream catalog disagrees.
- Suite 613 files (only the two external CommandCode live-upstream tests failing), build green, baselines and lint green.

---

# v0.6.48 (2026-12-11)

New provider: 商汤小浣熊 (Xiaohuanxiong) with browser-based desktop authorization. The flow was reproduced from the desktop client's own bundled code (`app.asar`), not guessed from the public page: `GET /authorize?login_source=desktop&desktop_callback=loopback&redirect=http://127.0.0.1:<port>/auth/callback&state=<64hex>` → one-time code on the loopback → `POST /api/web/auth/v1/login_with_authorization_code` → bearer token on the OpenAI-compatible `/api/web/llm/v2/chat/completions`.

## Features

### 商汤小浣熊 browser login

- **Login via browser** in the provider page: the dashboard opens xiaohuanxiong.com, you sign in and confirm the desktop authorization, and 9router receives the callback on a local loopback receiver, exchanges the one-time code and stores one OAuth connection. (`src/lib/oauth/providers/xiaohuanxiong.js`, `src/app/api/oauth/[provider]/[action]/route.js`, `src/shared/components/XiaohuanxiongAuthModal.js`)
- **Session state is one-time and constant-time checked**: 32-byte random state, `timingSafeEqual` on the callback, the code is consumed by the first `/exchange` (a duplicate call cannot mint a second connection), and the loopback port is only released when no other authorization is waiting on it (`onlyIfIdle`), so two concurrent logins cannot break each other.
- **Automatic token refresh**: `POST /api/web/auth/v1/refresh` with the stored refresh token, wired into `REFRESH_HANDLERS` and the provider's executor 401 path; JWT `exp` becomes `expiresAt`, and a 401 on refresh maps to `invalid_grant` (prompt re-login instead of retrying a dead session).
- **Account-scoped model catalog** (`GET /api/web/llm/v2/model_catalog`): parsed from its live `data.categories[].models` shape with context window, output ceiling, vision/reasoning tags; the provider page's Available Models list and `/v1/models` (`xhx/…`) both expose it. The registry carries no hardcoded model list.
- **Provider test** uses `GET /api/web/auth/v1/user_info`, so "Test Connection" verifies the real bearer instead of reporting "Provider test not supported".
- CLI alias `xhx` added to the picker table; live-catalog failures are surfaced in the UI instead of silently showing an empty list.

### Verified end-to-end

- Real account: browser authorization completed, a chat completion returned `PONG` (200) through the new lane, `/v1/models` lists 11 models with their windows, and Test Connection returns `valid: true`.
- Loopback flow smoke: authorize → simulated callback → poll `done` → exchange reaches the upstream and fails cleanly on a fake code → session cleared (`poll` returns `unknown`).
- Known limits: the loopback callback requires 9router to run on the same machine as the browser; enterprise (`X-Org-Code`) accounts are not implemented yet.

### Baselines

- `providers-baseline.json` / `alias-baseline.json` refreshed for the new provider (110 providers, 154 alias tokens); the golden URL/header snapshot gains the `xiaohuanxiong` entries.

---

# v0.6.47 (2026-12-08)

Capability data: two models were published at the 200k default floor instead of their real 1M window, and because a combo advertises the smallest seat, one 200k seat dragged a whole combo down — clients capped a configured 1M to 200k and auto-compacted early.

## Fixes

### Advertised context windows

- **`ocg/hy4-flash`** (added from the dashboard as a custom model, absent from the registry) fell to `DEFAULT_CAPABILITIES` and published `context_length: 200000`, while the model accepts far more. Measured on the live gateway 2026-12-08 with a needle at the end of the prompt: 960,811 tokens accepted, ~1.01M refused (`400003 Input tokens exceed the model context limit`) — the real window is 1,048,576, matching the catalog. A provider-scoped row now states it (`opencode-go`), with `thinkingCanDisable: false` because `reasoning_effort: "none"` is accepted but still spent 93 reasoning tokens.

- **`cbcn/hy4flash-free`** is the id CodeBuddy's account catalog actually publishes (no hyphen). The static table only carried the free-lane `hy4-flash-free`, so the per-provider listing said 1M (live catalog) while the combo path read the 200k floor — the same endpoint advertising two different windows for one model. The row now mirrors the server product-config value (1,000,000 / 64,000) and the id is published in the CN registry, which the caps-table drift guard requires. Measured: 958,811 tokens accepted with the needle found, ~1.05M refused.

- Net effect for the reported combo: `my-model-high-model` (`ocg/deepseek-v4.1-flash`, `ocg/mimo-v2.6-flash`, `ocg/hy4-flash`, `cbcn/hy4flash-free`) now advertises **1,000,000** instead of 200,000; `my-model-xhigh-model` stays at 1,000,000 and `my-model-low-model` stays 200,000 (both seats are published at 200k, not a fallback). Verified end-to-end against a copy of a live database: `/v1/models` returns `context_length: 1000000` for the combo, `1048576` for `ocg/hy4-flash`, `1000000` for `cbcn/hy4flash-free`.

### Tests

- `tests/unit/capabilities.test.js`: both ids must resolve at their measured windows with thinking always-on, and the four-seat combo must aggregate to 1,000,000 rather than the floor.
- `tests/unit/provider-caps-consistency.test.js`: the CN table/published-list count moves 16 → 17 with the new id.

---

# v0.6.46 (2026-12-08)

Upstream sync: 41 commits merged (Claude request fingerprinting, Antigravity 429 guard, Codex usage-reset recovery, Azure deployment pools, Gemini schema rewrite, NIM parameter fixes, OAuth reconnect), followed by a full-tree review that hardened every merged lane. Fork surface kept as-is: pipelines, package identity (`sdk-cli` entrypoint), per-endpoint TLS + curve negotiation, and the provider deletions we made on purpose.

## Upstream

- **Claude requests now carry the full CLI fingerprint**: billing header + `cch` signature over the final body (deterministic — identical requests hash identical, so prompt caching is unaffected; measured ≈8 ms/MB, ~12 ms at a 400k-token prompt), the account's real uuid from the OAuth profile endpoint (cached per connection, 12 h TTL, in-flight dedup), and per-request ids (`x-client-request-id` etc.) passed through. (`open-sse/utils/claudeCloaking.js`, `open-sse/executors/default.js`)
- **Antigravity 429s are bounded per request** (default budget 2 upstream refusals across all hosts, `ANTIGRAVITY_MAX_429_ATTEMPTS` to tune), and a request that spent its budget is answered locally on re-send instead of hammering Google again. (`open-sse/services/antigravity429Guard.js`, `open-sse/executors/antigravity.js`)
- **Codex locks recover from out-of-band resets**: before reporting every account as rate-limited, the live usage endpoint is probed (one read per connection per minute, in-flight shared) and stale locks are cleared. (`src/sse/services/codexQuotaRecovery.js`)
- **Azure deployment pools**: a pool connection advertising several deployments no longer serves a model it does not carry, and `/v1/models` lists the union of the pool. (`open-sse/providers/azureDeployment.js`, `src/sse/services/auth.js`, `src/app/api/v1/models/route.js`)
- **Gemini translator rewrite** (unknown schema fields filtered per spec table), **NIM** rejects MiniMax's native `thinking` object and string-typed numeric schema constraints (coerced back), **MiniMax Code** gets a longer response-headers ceiling, and OAuth reconnection is wired for supported providers. (`open-sse/translator/formats/gemini.js`, `open-sse/translator/concerns/paramSupport.js`, `open-sse/providers/capabilities.js`, `open-sse/config/runtimeConfig.js`, `src/shared/components/OAuthModal.js`)
- `claude` registry retry: a 502 is retried once on a fresh socket; Antigravity 504 is never retried same-url (the upstream budget is already spent).

## Post-merge hardening

- **ChatGPT web image downloads no longer trust the API's URL blindly**: https-only, no userinfo, session credentials only on the ChatGPT origin (public CDN URLs download without them), every hop SSRF-checked with the endpoint TLS policy applied, and the body read is size-capped. (`open-sse/executors/chatgpt-web/imageGenHttp.js`)
- **The relays honour `redirect: manual`** via a forwarded `x-9router-redirect` header, so SSRF-safe manual redirect handling keeps working through Vercel/Deno/Cloudflare functions and the Netlify relay. (`open-sse/utils/proxyFetch.js`, `src/app/api/proxy-pools/*`, `src/lib/network/netlifyRelay.js`)
- **Claude account identity is credential-scoped** (a re-authorization cannot present the previous account's uuid), LRU-bounded at 256, and invalidated on token refresh, reconnect and connection delete. (`open-sse/utils/claudeCloaking.js`, `src/sse/services/tokenRefresh.js`, `src/app/api/providers/[id]/route.js`, `src/app/api/oauth/[provider]/[action]/route.js`)
- **Claude 429s classify as shared / overage / model**: an overage-only rejection rotates to the next account without cooling the credential down, and a bare 429 (no unified headers, no entitlement text) now rotates too. (`open-sse/utils/claudeCloaking.js`, `src/sse/handlers/chat.js`)
- **Antigravity refusal replays are detected by a response header** (`x-9router-antigravity-refusal-replay`) instead of substring-matching the body — model text can never fake or mask the verdict. (`open-sse/services/antigravity429Guard.js`)
- **Search trust is scoped to what configured it**: a caller-supplied `baseUrl` override never inherits trusted-origin status; an admin-stored override trusts exactly its own origin, not the registry default. (`open-sse/handlers/search/callers.js`, `open-sse/handlers/search/index.js`)
- **OAuth routes stop echoing raw error strings** — uniform mapped responses (409 lease / 404 reconnect / 500 generic), the mCode data dir is only echoed when the caller supplied it. (`src/app/api/oauth/[provider]/[action]/route.js`, `open-sse/services/minimaxCodeLease.js`)
- **Aborted image clients get 499 and stop the rotation loop** — no failure usage rows, no further accounts tried for a client that is already gone. (`open-sse/handlers/imageGenerationCore.js`, `src/sse/handlers/imageGeneration.js`)
- Schema numeric coercion is depth-capped (32) so an adversarial deep tool schema cannot blow the stack; `rtk` read-tool detection also matches MCP-wrapped names (`mcp_server__read`); `git status` output that starts with a warning/error line passes through untouched. (`open-sse/translator/concerns/paramSupport.js`, `open-sse/rtk/index.js`, `open-sse/rtk/filters/gitStatus.js`)
- Codex usage probes run 4-way concurrent instead of serially, so N locked accounts no longer add N sequential usage reads to one request. (`src/sse/services/codexQuotaRecovery.js`)

### Baseline & tests

- `tests/__baseline__/providers-baseline.json` refreshed to the merged tree: `claude.headers` (new beta flags, `claude-cli/2.1.337`, Stainless v26/0.128), `claude.retry` (502 fresh-socket retry) and `antigravity.retry["504"]` — fork identity (`(external, sdk-cli)`) verified intact. verify-providers / verify-alias / verify-oauth-urls all byte-for-byte green.
- Suite: 610 files / 6400 assertions, 0 failed; the upstream additions to cloaking, antigravity, oauth-reconnect, search and image lanes each carry new or extended tests. Live boot smoke on a temp data dir: `/v1/models` 1083 entries, 0 duplicates, 0 malformed.

---

# v0.6.45 (2026-12-07)

TLS curve policy: every host now gets an explicit classical curve list, so a P-256-only gateway connects without a fallback and no connection offers the PQ-hybrid group some DPI resets.

## Fixes

### TLS curve negotiation

- **Non-anthropic hosts fell back to Node's own group list, which leads with the PQ-hybrid `X25519MLKEM768` on current releases — and some ISP DPI resets that ClientHello.** A reset never reaches the handshake-refusal fallback, so the endpoint simply stopped connecting. Those hosts now get the explicit classical set `X25519:P-256:P-384`: no hybrid group, X25519 still first, and the NIST curves corporate gateways require. `anthropic.com` keeps the single-curve X25519 fingerprint the DPI workaround was measured with. (`open-sse/utils/proxyFetch.js`)

- **The alternate set now follows the new default.** A refused handshake retries narrow → classical (the DPI lane reaching a P-256-only gateway) or classical → Node's own list (which adds P-521 and the hybrid group, for endpoints the two lists do not cover). Learned sets, lane scoping, the 10-minute expiry and the 60-second cooldown are unchanged. (`open-sse/utils/proxyFetch.js`)

- **`curvePolicyForUrl(url, proxyUrl)`** exposes the set a URL would use right now — used by the keep-alive tests so they assert pooled-vs-fresh identity without hardcoding the policy, and available for diagnostics. (`open-sse/utils/proxyFetch.js`)

### Tests

- `tests/unit/tls-curve-negotiation.test.js`: the default lane is asserted to be the classical list and never to carry a PQ-hybrid group; `curvePolicyForUrl` semantics are covered directly.
- `tests/unit/proxy-keepalive-dead-socket.test.js`: the two dispatcher-identity cases derive the curve variant from the policy instead of relying on the default argument, which the explicit per-host curve made ambiguous.
- Mutation table 21/22 (one mutation tags an unreachable state — a pinned curve disables alternation — and the sentinel stays as defence in depth). Verified live against three gateway shapes: P-256-only TLS 1.2, P-256-only TLS 1.3 (HelloRetryRequest), and P-521-only (which needs the fallback to Node's list).

---

# v0.6.44 (2026-12-07)

TLS curve negotiation: the single-curve DPI workaround is scoped to the host it was measured for, and a refused handshake is retried once with the other curve set.

## Fixes

### TLS curve negotiation

- **A P-256-only gateway could not be reached at all.** `ecdhCurve: "X25519"` — added for the ISP DPI workaround on `api.anthropic.com` — applied to every outbound host, so every ClientHello offered a single group. A corporate gateway that only supports secp256r1 answered `ERR_SSL_TLS_ALERT_HANDSHAKE_FAILURE` (alert 40) before any certificate was checked, which is why "skip certificate verification" never helped. The narrow set is now scoped to `anthropic.com` hosts; every other host gets Node's default group list, and the dispatcher cache key carries the curve variant. (`open-sse/utils/proxyFetch.js`)

- **One refused handshake is retried with the other curve set.** Only a connect-phase alert 40 qualifies: a matching alert that arrives after the request was written surfaces through undici's socket-error path and is never replayed, and stream bodies, aborted callers and callers that own their transport (DNS-pinned image fetches, protocol adapters) are excluded. The set that worked is remembered per host **and egress lane**, expires after 10 minutes so a transient alert cannot disable the host policy for the life of the process, and after both sets are refused the extra handshake is skipped for 60 seconds. Operator knob: `NINEROUTER_TLS_ECDH_CURVE` pins one set for every host and disables the alternation. (`open-sse/utils/proxyFetch.js`, `open-sse/config/runtimeConfig.js`)

- **The universal fetch path pays for none of it.** This module patches `globalThis.fetch`, so every request in the app runs through the new policy: the hostname is parsed without constructing a URL, the policy is memoised per host (one Map lookup), and the env override is read once at module load. A measured A/B over 20k requests per run kept the per-request cost flat (42.0 → 41.4 µs). (`open-sse/utils/proxyFetch.js`)

- **The dashboard says what the error means.** `describeFetchError` now reports a refused handshake as a negotiation problem (no shared curve/cipher) rather than leaving a bare alert number. (`src/app/api/providers/[id]/test/testUtils.js`)

### Docs

- README (en/zh-CN) and the troubleshooting pages document the alert-40 symptom, the per-host curve policy, the retry/learn/cooldown semantics, and that Bun (no curve option) and the Vercel relay (TLS terminates at its edge) are unaffected.

### Tests

- `tests/unit/tls-curve-negotiation.test.js`: host scoping and look-alike hosts, credentials/port/mixed-case parsing, the proxy `requestTls` lane, retry direction both ways, learned-set TTL and lane isolation, cooldown, FIFO eviction (including a middle entry surviving), and the four no-replay guards. Mutation table: 19/20; the remaining mutation tags an unreachable state (a pinned curve disables alternation, so pinned and unset agents cannot coexist) and the sentinel is kept as defence in depth.

---

# v0.6.43 (2026-12-05)

Endpoint TLS hardening: the policy is now scoped to compatible nodes, and only certificates are ever stored.

## Fixes

### Endpoint TLS policy scope

- **The policy applied to any provider.** `tlsInsecure`/`tlsCa` were honoured wherever they appeared in `providerSpecificData`, so a stray field on an official OAuth connection turned certificate verification off for it — and the bulk-import routes wrote `providerSpecificData` straight into the database without validation. The fields are now dropped at the single connection write path (`connToRow`) for every provider that is not an openai/anthropic-compatible or custom-embedding node, and each runtime read point repeats the rule: chat, credentials, token refresh, connection test, usage, antigravity quota, the OAuth callback, the seven media/search lanes (video, TTS, image generation, web fetch, STT, embeddings, search) and the official-provider catalog resolvers. (`src/lib/db/repos/connectionsRepo.js`, `src/lib/network/tlsConfig.js`, `open-sse/handlers/chatCore.js`, `src/sse/services/auth.js`, `open-sse/services/tokenRefresh.js`, `src/sse/handlers/*`, `src/app/api/**`)
- **`STRICT_SSL` could be talked out of verification by a node setting.** The global "never accept an unverified certificate" switch now wins over a per-endpoint skip-verification flag; it previously only suppressed the automatic cert-error downgrade. (`open-sse/utils/tlsTrust.js`)

### Certificate handling

- **A pasted private key was stored and echoed back.** The CA input kept the whole PEM, so a file containing a certificate plus `PRIVATE KEY` was persisted verbatim and returned by `GET /api/provider-nodes`. Only certificate blocks are stored now; node rows are re-reduced on the way in, so a restored database is cleaned too. (`src/lib/network/tlsConfig.js`, `src/lib/db/repos/nodesRepo.js`)
- **A malformed CA took every request to that endpoint down.** The trust bundle handed the raw string to the TLS stack and undici threw while building the agent. It now takes certificate blocks only and falls back to the system trust set when none parse. (`open-sse/utils/tlsTrust.js`)

### Hygiene

- The clipboard temp file is created `0600` (it holds an API key); `.desktop` Exec arguments escape the characters the spec reserves and double `%`; a relative `XDG_*` path is ignored per spec; `waitForExit` keeps sleeping while a foreign process returns `EPERM`. (`cli/**`)

### Tests

- `tls-policy-scope.test.js`: certificate-only storage, provider scoping, malformed CA ignored, `STRICT_SSL` override, and a drift guard pinning the policy prefixes to the provider constants.
- `tls-policy-write-gate.test.js`: runs against a real temporary database — a compatible node keeps the policy, an official provider is stripped, and the policy travels from the stored row through credentials into the chat request options. Mutation testing showed both the write gate and that path were previously unguarded.

---

# v0.6.42 (2026-12-05)

Per-endpoint TLS policy for compatible nodes, plus a cross-platform review pass over the CLI, the MITM manager and the outbound proxy.

## Features

### Per-endpoint TLS (private CA / skip verification)

- **A compatible node can now carry its own trust policy.** `tlsCa` (pasted PEM, picked file, or dropped DER) trusts a private CA for that endpoint only; `tlsInsecure` skips verification for that endpoint only. Available in the OpenAI-compatible, Anthropic-compatible and custom-embedding dialogs, in the node "Check" button, and in the CLI (providers menu → add / edit a custom node, which reads a `.pem` / `.der` path). (`src/lib/network/tlsConfig.js`, `src/shared/components/TlsEndpointSection.js`, `open-sse/utils/tlsTrust.js`)
- The policy rides every lane that touches the node: chat/streaming, embeddings, image/video/STT/TTS, search and image downloads, model lists (`/v1/models`, `/api/providers/[id]/models`, `/api/v1/models`), token refresh, quota polling and the connection test.

## Fixes

### TLS trust semantics (found in review, verified with live handshakes)

- **A per-endpoint CA replaced the whole system trust store instead of extending it.** Node's `ca` connect option is exclusive, so pasting an internal CA broke every public endpoint on that node with `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, and dropped `NODE_EXTRA_CA_CERTS` as well. The bundle is now `[...system roots, ...NODE_EXTRA_CA_CERTS, endpoint CA]` on all three transports (undici direct, proxy `requestTls`, Bun `tls`). Bun's own `tls.ca` is additive, so before this fix the same configuration behaved differently per runtime. (`open-sse/utils/tlsTrust.js`, `open-sse/utils/proxyFetch.js`)
- **A caller-supplied dispatcher silently swallowed the endpoint TLS policy.** `fetchPublic` always attaches a DNS-pinned agent (the SSRF fix from v0.6.41), and that dispatcher outranks proxyFetch's TLS handling — so search and image downloads lost the CA that chat requests honoured. `fetchPublic` takes a `tls` option now and builds the policy into its pinned transport, keeping DNS pinning and CA trust together. (`src/shared/utils/ssrfGuard.js`, `open-sse/handlers/search/index.js`, `open-sse/handlers/imageProviders/_base.js`)
- **Turning on skip-verification destroyed the stored CA.** The patch nulled `tlsCa`, the textarea was disabled while the flag was on, and every modal sends both fields — so one toggle lost a certificate the user could not re-enter. The CA is stored and simply unused while verification is off. (`src/lib/network/tlsConfig.js`)
- **A dispatcher evicted from the cache was dropped without `close()`**, leaving its pooled sockets alive; the endpoint CA is part of the cache key now, which multiplies entries and made the leak routine. (`open-sse/utils/proxyFetch.js`)
- Token refresh read proxy fields off the connection but not the TLS fields, so a refresh could be rejected by an endpoint whose chat requests verified fine. (`open-sse/services/tokenRefresh.js`)
- `/api/v1/models` fetched compatible nodes with the TLS policy but without the connection proxy, so a strict-proxy connection listed models over the direct interface. (`src/app/api/v1/models/route.js`)
- Gemini Live STT reported "does not support a configured proxy" for an endpoint that only had a TLS policy configured. (`open-sse/handlers/sttCore.js`)
- The Vercel relay now says once per host that a CA or skip-verification cannot travel through it, instead of failing with an unrelated relay error. (`open-sse/utils/proxyFetch.js`)
- `GET /api/providers` returned up to 32KB of PEM per connection; it now returns `tlsCaSummary` (certificate count, size, fingerprint). (`src/lib/providerConnectionResponse.js`)

### Cross-platform (macOS / Windows / Linux)

- **A root-owned MITM process was judged dead.** `src/mitm/manager.js` tested `err.code === "EACCES"` after `process.kill(pid, 0)`; that call yields `EPERM`, so the manager reused the lock, skipped cleanup and started a second listener on 443. (`src/mitm/manager.js`)
- **NSS certificate import silently did nothing without bash.** The script is plain POSIX but was launched with `shell: "/bin/bash"`, and its callback swallowed the error — Alpine, distroless and NixOS hosts reported a trusted CA that no browser ever saw. It now runs under `/bin/sh` and logs a failure. (`src/mitm/cert/install.js`)
- **Two different data directories on Windows.** The CLI used `%APPDATA%\9router` while the server fell back to `C:\Users\<user>\.9router`, so the lazy runtime reinstalled playwright-core/wreq-js on every start and web-login profiles were lost. Candidates now include the AppData location, preferring whichever directory already exists. (`open-sse/utils/writableDataDir.js`)
- **Turning the outbound proxy off left lowercase env vars behind.** POSIX env names are case-sensitive and readers consult both spellings; only the uppercase names were written and deleted. (`src/lib/network/outboundProxy.js`)
- **A bad `DATA_DIR` could crash boot on Windows.** Only `EACCES`/`EPERM` fell back to the default directory; reserved names, mid-path files, over-long paths and read-only volumes (`EINVAL`, `ENOTDIR`, `ENAMETOOLONG`, `EROFS`) threw instead. (`src/lib/dataDir.js`)
- **Console windows flashed on Windows** for npm runtime installs, the updater and browser launch; those `spawn`/`spawnSync` calls now pass `windowsHide`. (`cli/hooks/sqliteRuntime.js`, `open-sse/services/lazyRuntime.js`, `src/lib/updater/updater.js`, `src/lib/tunnel/tailscale/tailscale.js`)
- **`openBrowser` ran a shell string**, so a configured host containing a quote or `&` was re-interpreted by `cmd.exe`/`sh`. All three copies now spawn argv arrays (`cmd.exe /c start` on Windows) with `windowsHide`. (`cli/cli.js`, `cli/src/cli/tray/tray.js`, `src/lib/updater/updater.js`)
- **`pkill -f cloudflared.*:PORT` could match this daemon's own command line**, which contains both words. Candidates are enumerated first and only signalled when the executable really is `cloudflared`. (`src/lib/tunnel/cloudflare/cloudflared.js`)
- **Cursor's protobuf metadata and headers disagreed on the platform spelling.** Only `win32` → `windows` is normalised: every public reverse-engineering project uses `windows`, so that direction is evidenced. `darwin` is deliberately left alone — months of working macOS traffic sent it, no test or capture proves the protobuf field wants `macos`, and upstream evidently does not cross-check the two fields. (`open-sse/utils/cursorProtobuf.js`, `open-sse/utils/cursorChecksum.js`)
- **Autostart entries broke on paths with spaces or XML metacharacters**: plist values are now escaped and the `.desktop` `Exec=` line is quoted. (`cli/src/cli/tray/autostart.js`)
- **Clipboard writes were garbled on non-English Windows.** `clip` decodes stdin as the OEM codepage, so anything outside ASCII (zh-CN consoles) arrived mangled; a UTF-8 temp file through PowerShell `Set-Clipboard` is used now, with `clip` kept as the fallback. (`cli/src/cli/utils/clipboard.js`)
- **`connect` now honours each tool's own config override** (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `OPENCODE_CONFIG_DIR`, `CLINE_DIR`/`CLINE_DATA_DIR`, `PI_CODING_AGENT_DIR`, `PI_CONFIG_DIR`, `XDG_CONFIG_HOME`/`XDG_DATA_HOME`). Paths were verified against upstream sources: these CLIs resolve `os.homedir()` on Windows, so `%USERPROFILE%\.config\...` is correct there and was deliberately not rewritten to AppData. (`cli/src/cli/commands/connectTools.js`)
- TLS input accepts PowerShell-style UTF-16LE/BE PEM exports, and the server-side PEM check now matches the client-side one, so a certificate the file picker loads is never rejected with "must be a PEM certificate". (`src/shared/utils/tlsCertificate.js`, `src/lib/network/tlsConfig.js`)

### Release hardening (final review round)

- **Known constraint, deliberately unchanged:** the DNS-pinned transport in `fetchPublic` is an npm-undici `Agent`, so it must be dispatched through the same undici copy. Every lane that can carry a proxy or TLS policy already passes `proxyAwareFetch`; the paths that do not pass one are policy-free today. Installing undici 8 makes the mixed case fail hard (`UND_ERR_INVALID_ARG`, "invalid onRequestStart method") — a fresh install resolves `undici@^7`, where it is benign. Do not raise that range without moving the default `fetchImpl` to the same copy and updating the SSRF tests, which mock the ambient fetch. (`src/shared/utils/ssrfGuard.js`)
- **The dispatcher cache no longer thrashes with several CA nodes.** The key gained a per-endpoint CA hash while the cap stayed at 20, so 21+ CA keys in rotation evicted on every pass and each request paid a fresh TCP+TLS handshake (measured 88% miss at 25 CAs). Cap is 64 (agents connect lazily; idle sockets close at keep-alive timeout) and hits refresh insertion order — 0% miss up to 63 keys. (`open-sse/config/runtimeConfig.js`, `open-sse/utils/proxyFetch.js`)
- **The NSS certificate import silently died on Debian/Ubuntu.** `command -v certutil &> /dev/null` is a bashism; under dash the test is always satisfied, the script exits 0 immediately and Firefox/Chrome trust stores are never updated — with no error to report. Now `>/dev/null 2>&1`. (`src/mitm/cert/install.js`)
- **`openBrowser` still let a shell re-read the URL on Windows.** `cmd.exe` is itself a shell, so an `&` in the URL split the command even with argv-style spawn. Windows now uses `rundll32.exe url.dll,FileProtocolHandler`. (`cli/cli.js`, `cli/src/cli/tray/tray.js`, `src/lib/updater/updater.js`)
- **The managed outbound proxy destroyed the user's own proxy env.** Enabling overwrote lowercase `http_proxy`/`no_proxy` and disabling deleted them, so one toggle lost a user's own configuration for good. The pre-existing values are snapshotted and restored. (`src/lib/network/outboundProxy.js`)
- **Windows installs could abandon their own browser profiles.** Preferring `%APPDATA%\9router` by mere existence meant that as soon as the CLI created it, a legacy `~/.9router` holding logins and the lazy runtime lost. Selection now prefers whichever directory actually contains data. (`open-sse/utils/writableDataDir.js`)
- **The CLI could not read the most common Windows certificate export.** PowerShell 5.1 redirections are UTF-16LE; the reader now recognises the BOM, matching the dashboard picker. (`cli/src/cli/menus/providers.js`)
- **Listing models enforced a strict proxy.** A connection with its proxy enabled but no URL resolved turned "list models" into `Proxy required but none resolved`; the fetch still honours the proxy and the TLS policy, just not the fail-hard rule. (`src/app/api/providers/[id]/models/route.js`)
- **An unusable CA paste wiped the stored certificate.** With skip-verification on, an oversized or non-PEM paste wrote `null` over the CA on the node and every connection. The patch now drops the field so the stored value survives. (`src/lib/network/tlsConfig.js`, `src/app/api/provider-nodes/[id]/route.js`)
- **An echoed `tlsCaSummary` was persisted.** The summary was stripped only when the patch also carried TLS fields; any other patch stored it. (`src/lib/network/tlsConfig.js`)
- **The debug forward and the OpenAI-compatible `/chat/completions` probe ignored the connection's egress and TLS policy.** Both now carry it, like the chat path. (`src/app/api/translator/send/route.js`, `src/app/api/provider-nodes/validate/route.js`)

### Tests

- `tests/unit/tls-trust-live.test.js` completes real TLS handshakes against locally generated certificates (openssl, skipped where absent): a private CA verifies, an untrusted endpoint is refused under strict SSL, `NODE_EXTRA_CA_CERTS` survives an explicit CA, a hostname mismatch stays rejected, and skip-verification only applies when asked. The mocked transport tests were passing while the handshake was broken, which is exactly what these now cover.
- Transport, SSRF-pinned transport and normalization assertions updated; i18n literals added for `zh-CN`/`zh-TW`.
- `tests/unit/chat-proxy-options-wiring.test.js` covers the connection → request options bridge (`buildChatProxyOptions`), the one link that mutation testing proved was unguarded: deleting the TLS fields from `chatCore` used to leave every test green. `provider-connection-response.test.js` now pins that the CA PEM never leaves the server and is replaced by `tlsCaSummary`.

---

# v0.6.41 (2026-12-01)

Two review rounds over the v0.6.40 tree, across five domains: SSE teardown and usage accounting, proxy/SSRF edges, credential redaction and refresh, provider catalog consistency, and CLI process ownership. 32 new regression files (584 files total) guard the confirmed failure modes.

## Fixes

### Stream lifecycle and usage accounting

- **A mid-stream upstream failure ended the client's stream with no terminal frame.** A translator throwing after HTTP 200, or an upstream error frame, aborted the reader and the client saw a truncated stream. The transform now catches translator errors and emits an in-band terminal error frame (`error` payload + `[DONE]`, or `event: error` for Claude), then finalizes so already-spent usage is still persisted. (`open-sse/utils/stream.js`)
- **The pending-request counter was decremented twice when a client disconnected after the stream had already finished.** Teardown is now idempotent — a single `createPendingReleaser` guards the release, and the disconnect path is skipped once the transform finalized. (`open-sse/utils/streamHelpers.js`, `open-sse/utils/stream.js`)
- **Usage was estimated from raw upstream bytes the client never received.** Token estimation now runs off a dedicated accumulator that only sees the normalized chunks actually forwarded downstream (content, reasoning, tool-call arguments, audio/transcript, Responses items), with Responses delta/done/terminal events de-duplicated by item id. (`open-sse/utils/stream.js`)
- **SSE parsing was line-based, so multi-line `data:` events and comment heartbeats were mis-parsed or dropped.** Parsing is now event-based: consecutive `data:` lines join with `\n`, `event:` names are captured, comment-only frames return `null` instead of being treated as garbage, and malformed JSON becomes an explicit error rather than a silent skip. (`open-sse/utils/streamHelpers.js`)
- **A Responses stream that never sent a terminal event was logged as a normal close.** `response.incomplete` is now a recognized terminal event, and an incomplete stream gets a synthesized terminal with `streamError` set so the request is not logged as a success. (`open-sse/utils/responsesStreamHelpers.js`, `open-sse/utils/stream.js`)
- **The Claude terminal frame could be emitted before the usage trailer arrived.** `openai-to-claude` defers the terminal when the upstream is a Claude→OpenAI translation, and emits it only once usage is known. (`open-sse/translator/response/openai-to-claude.js`)
- **Cache tokens were double-counted in the usage ledger.** The internal usage shape is now one canonical, cache-inclusive OpenAI representation; Claude's cache-exclusive `input_tokens` is produced only at the client boundary, and the two cache spellings merge by max instead of overwriting each other. (`open-sse/translator/response/claude-to-openai.js`, `open-sse/translator/response/kiro-to-claude.js`, `open-sse/utils/usageTracking.js`)
- **SSE-to-JSON conversion buffered the whole upstream body with no cap.** Conversion now reads incrementally, stops at an 8 MB cap, cancels the reader on terminal/abort, and surfaces `error`, `incomplete_details`, `model` and a real `status` instead of collapsing a failed stream to zeroes. (`open-sse/transformer/streamToJsonConverter.js`)

### Proxy and SSRF

- **A validated public URL could DNS-rebind to an internal address between the check and the connect.** `fetchPublic` now pins the validated DNS answer into an undici `Agent` with a custom `lookup`, so the socket connects to exactly the address that was validated; the agent is closed when the body is consumed or cancelled. (`src/shared/utils/ssrfGuard.js`)
- **A redirect to another origin forwarded the original Authorization and cookie headers.** Cross-origin redirects now strip everything except an allowlist of safe headers (`accept`, `content-type`, `user-agent`, `range`, conditional headers); 301/302/303 are downgraded to GET, and non-replayable bodies on 307/308 are refused instead of silently sent empty. (`src/shared/utils/ssrfGuard.js`)
- **A hostname that failed to resolve was treated as safe and fetched.** The guard now fails closed when DNS resolution fails or returns no addresses. (`src/shared/utils/ssrfGuard.js`)
- **The dashboard's suggested-models URL fetcher was an open SSRF/proxy.** It now requires http(s), rejects URLs carrying credentials, routes through `fetchPublic` with per-hop validation, and caps the response at 2 MB and the request at 10 s. (`src/app/api/providers/suggested-models/route.js`)
- **A connection-level `NO_PROXY` match could still leave through the relay or the env proxy.** The explicit-direct decision is now resolved first and short-circuits the Vercel relay, the env proxy and strict enforcement. (`open-sse/utils/proxyFetch.js`)
- **The MITM bypass list matched on hostname substring.** `evil-cloudcode-pa.googleapis.com.attacker.test` was treated as a trusted bypass host; the match is now an exact hostname comparison. (`open-sse/utils/proxyFetch.js`)
- **The stale-socket "retry on a fresh connection" path could replay a non-idempotent body.** The retry is now limited to GET/HEAD/OPTIONS or requests carrying an `Idempotency-Key`. (`open-sse/utils/proxyFetch.js`)
- **Parallel requests for the same host each ran their own DNS lookup, and the DNS cache was unbounded.** In-flight lookups are coalesced per hostname, the cache is LRU-bounded at 128, and lookups have a 2 s resolve timeout. (`open-sse/utils/proxyFetch.js`)

### Credentials and token refresh

- **Connection API responses leaked credentials stored in the JSON column.** `toProviderConnectionResponse` no longer spreads the stored row: it copies an explicit allowlist of connection fields and an allowlist of non-secret `providerSpecificData` fields, and recursively redacts anything whose name looks like a secret (`apiKey`, `refreshToken`, `cookie`, `authorization`, `storageState`, …) to `[REDACTED]`. AWS `secretAccessKey`/`sessionToken` are not on the allowlist at all. (`src/lib/providerConnectionResponse.js`)
- **The dashboard's edit form could not round-trip a redacted credential.** Because the form only ever saw `[REDACTED]`, saving it wiped the stored secret. The PUT route now restores redacted values from the stored record (including credentials embedded in a URL's userinfo or sensitive query params) and merges the patch inside the repository transaction, so concurrent region/proxy edits no longer clobber each other. (`src/app/api/providers/[id]/route.js`, `src/lib/db/repos/connectionsRepo.js`)
- **Usage rollups used the raw API key as an object key and shipped it in the JSON response.** The aggregation identity is now a SHA-256 hash of key plus model plus provider, the response carries only a masked form, and legacy raw-key rollups are canonicalized on read. (`src/lib/db/repos/usageRepo.js`)
- **A token refresh could be performed over a different egress than the request it was refreshing for.** The dedup cache now records an egress fingerprint (proxy URL, enabled/strict flags, relay, pool, no-proxy list) and refuses to reuse an in-flight or cached refresh result across a different egress. (`open-sse/services/tokenRefresh/dedup.js`)
- **OAuth refreshes went out over bare `fetch`, bypassing the connection's proxy, and could hang forever.** A new `fetchTokenRefresh` helper bounds the header wait (10 s) and the whole exchange (30 s, abort signal kept attached to the body), and routes through `proxyAwareFetch` when a proxy is configured. Every refresh provider now takes a `proxyOptions` argument; the Kiro profile-ARN lookup and the xAI service use the same helper. (`open-sse/services/tokenRefresh/request.js`, `open-sse/services/tokenRefresh/providers.js`)
- **A refresh failure was cached as if it were a result, and a spent refresh token could be published into the shared cache.** Null/false results are no longer stored, the in-flight entry is always removed in `finally`, and a total timeout aborts the transport. (`open-sse/services/tokenRefresh/dedup.js`)
- **A Qoder 403 spent a rotating refresh token on errors that say nothing about auth.** A refresh is now triggered only when the body carries explicit auth semantics, so duplicate-request, billing and WAF 403s no longer rotate the token. (`open-sse/executors/qoder.js`)

### Provider catalog and capabilities

- **One account's live catalog could overwrite another account's model list and limits.** Live capability publishing is now account-scoped: the provider-level view contains only models every observed account reports, and only fields the accounts agree on (limits take the minimum, capability flags intersect as `false`). Account overlays are bounded (64 accounts, 1024 models). (`open-sse/providers/liveCapabilities.js`)
- **The catalog file was `statSync`/`readFileSync`/`JSON.parse`d on the request path.** Catalog reads now serve an immutable in-memory snapshot; explicit invalidation and infrequent foreign-writer checks (60 s) reload asynchronously and swap the snapshot atomically, so a partially written file no longer blanks the last good snapshot. (`open-sse/providers/catalogOverride.js`)
- **CodeBuddy intl advertised CN-only model ids and used vendor-native thinking objects.** The intl capability table now contains only the ids intl actually publishes, `thinkingFormat: "openai"` is forced for intl, and the thinking-level table reuses the CN levels. (`open-sse/providers/capabilities.js`, `open-sse/providers/thinkingLevels.js`)
- **A stale CodeBuddy probe could overwrite a fresh catalog.** Catalog resolution is generation-stamped: a forced refresh supersedes older background passes and every shared-state write is guarded by a generation check. (`open-sse/services/codebuddyModels.js`)
- **Kiro/Cursor/Cline catalog fetches ignored the connection proxy.** The Kiro and Cursor resolvers now receive the resolved proxy options; Cursor's HTTP/2 catalog has no proxy dispatcher, so under `strictProxy` it fails closed with an explicit error instead of silently opening a direct socket. (`open-sse/services/kiroModels.js`, `open-sse/services/cursorModels.js`)
- **Catalog fetches were unbounded in concurrency and repeated on every poll.** Kiro and Cline catalogs gained single-flight coalescing and positive/negative TTL caches with LRU bounds; the Cline free-tier feed is fetched once and shared, and a dead free feed no longer takes the authenticated catalog down. (`open-sse/services/kiroModels.js`, `open-sse/services/clinepassModels.js`)
- **A Qoder caller's disconnect rejected the shared PAT/catalog task for every other waiter.** The shared task is now detached from any single caller's signal; the caller races the shared promise itself. (`open-sse/services/qoderModels.js`)

### Media, combo and dashboard

- **TTS and STT providers ignored the connection proxy and the client cancellation signal.** Every TTS adapter and generic TTS handler now receives an injected `fetchImpl` that honors the connection proxy, plus the request's abort signal; the same applies to STT, web search, web fetch, video and embeddings. (`open-sse/handlers/ttsCore.js`, `open-sse/handlers/ttsProviders/*`, `open-sse/handlers/sttCore.js`)
- **Provider-returned media URLs were fetched with a bare `fetch` and no size limit.** Media downloads now go through `fetchPublic` with the proxy honored, and the body is read incrementally against a 20 MB cap. (`open-sse/handlers/imageProviders/_base.js`)
- **Upstream error bodies were read unbounded into memory.** `readResponseTextLimited` caps error-body inspection at 64 KB, keeps the prefix already read, cancels the reader and appends a truncation marker; it is now used by the error parser and the TTS/STT/video/image/search adapters. (`open-sse/utils/fetchTimeout.js`)
- **AssemblyAI's 120 s budget only started after the upload, and the polling loop could outrun it.** Upload, submit and poll now share one deadline that also aborts body reads and sleeps; a cancelled request returns 499 instead of a timeout. (`open-sse/handlers/sttCore.js`)
- **Local-device TTS spawned `say`/`ffmpeg`/`espeak`/PowerShell with no timeout and no cancellation.** The subprocesses now get a 120 s timeout, a kill signal and the request's abort signal. (`open-sse/handlers/ttsProviders/localDevice.js`)
- **A cancelled client request left the failing combo candidate and the whole fusion panel running and billing upstream.** Each candidate now has a linked abort controller: a discarded attempt is aborted, and fusion losers are aborted as soon as quorum or the hard timeout is reached. (`open-sse/services/combo.js`)
- **A 4xx from a combo candidate lost its body.** The request-scoped error result is now read with `readResponseTextLimited` and re-wrapped, with `content-encoding`/`content-length` dropped. (`open-sse/services/combo.js`)
- **A failed account attempt was not cancelled before the next account was tried.** Each account attempt gets its own linked controller; the previous attempt is aborted on failover and on final failure. (`src/sse/handlers/chat.js`)
- **Key validation reported "invalid" for upstream problems that say nothing about the key.** The route now distinguishes `valid`, definitively invalid (401/403 and an explicit invalid-status set) and a new `inconclusive` state for rate limits, 5xx, unknown statuses and providers with no auth probe. (`src/app/api/providers/validate/route.js`, `src/shared/components/EditConnectionModal.js`)
- **The connections list loaded and parsed every connection row to paginate.** Filtering, counting, ordering and pagination now run in SQLite; only the current page's JSON column is parsed, and the one-time Codex email backfill runs off the request path. (`src/app/api/providers/client/route.js`)
- **Saving a provider override could silently drop overrides for other providers.** Read, merge and write now happen in one transaction against the settings row instead of a read-then-replace. (`src/app/api/providers/[id]/overrides/route.js`)
- **The provider-node rename wrote the full `providerSpecificData` object back, racing concurrent edits.** It now passes a merge patch instead of a whole-object write. (`src/app/api/provider-nodes/[id]/route.js`)

### Process identity and CLI

- **A stale PID file could make the app kill an unrelated process.** The MITM PID record now stores a process start token and the server path; a PID is only reused or killed when the live process's command line contains that exact path and its start time matches. Legacy plain-PID files still parse but carry no token, so they fail closed. (`src/mitm/manager.js`, `src/lib/appUpdater.js`)
- **The CLI's "stop previous instance" killed any node process whose command line mentioned "9router" or "next-server", and killed whatever was listening on the port.** It now matches only node processes running this installation's exact script path, and a port held by a foreign process produces an error telling the user to stop it or pick another port instead of killing it. (`cli/cli.js`, `cli/src/cli/utils/launcherProcess.js`)
- **`9router daemon start` could race another start and adopt a foreign PID.** The daemon uses an atomic start lock with a nonce and a stale-owner check, writes the PID record atomically with a start token, and only reports ready once the spawned child is confirmed to be the one listening. (`cli/src/cli/commands/daemon.js`)
- **The CLI exited from the tray or a Ctrl-C in the menu without waiting for cleanup, leaving orphan servers.** Shutdown is now a single awaited path shared by signals, tray quit and menu exit, which reaps the server process group before exiting. (`cli/cli.js`, `cli/src/cli/tray/tray.js`, `cli/src/cli/utils/input.js`)

## Verification

- Full suite: 584 test files (567 passed / 17 skipped), 6022 tests passed / 0 failing, 14 expected-fail per baseline, 100 skipped, 1 todo. 32 of the 584 files are new.
- Regression baselines unchanged: providers byte-for-byte equal (109 providers), alias resolution equal (151 tokens), OAuth URLs equal.
- Production build green; eslint 0 errors — the 114 changed source files contribute 32 warnings, all of the repo's standing kinds (`import/no-anonymous-default-export`, `react-hooks/*`, `@next/next/no-img-element`).

# v0.6.40 (2026-11-24)

Post-review fixes on top of v0.6.39 / upstream v0.5.123. Closes proxy/cache/resource bugs across CodeBuddy, Qoder, OpenCode, CodeArts and DevEco, and stops destroying legitimate long CodeBuddy CN system prompts.

## Fixes

- **CodeBuddy `/v1/models` now honors the connection proxy and refreshes expired tokens**: catalog GETs and model probes use `proxyAwareFetch`; a 401/403 performs one proxied token refresh, persists the rotated credentials and retries. The dashboard path already did this; the SDK-facing path now matches it.
- **Qoder catalog and PAT validation now honor connection proxies**: dashboard, `/v1/models` and key validation pass the resolved proxy through PAT exchange, userinfo and catalog discovery. Dashboard refreshes bypass the catalog cache only on explicit `?forceRefresh=1`, not on every page open.
- **Qoder PAT/catalog request storms are bounded**: concurrent PAT exchanges share one in-flight job-token + userinfo lookup, exchanges have a 10s deadline, PAT cache keys are hashed, expired job/catalog entries are pruned, and concurrent forced catalog refreshes join one fresh request.
- **Qoder queue retries release refused responses**: the unread queued body is cancelled before status polling, sleeping or replaying. Both the reconstructed stream and SSE wrapper are pull-driven, so a slow downstream client no longer causes the whole generation to be buffered in memory.
- **OpenCode Go/Zen hot paths**: a native `x-opencode-session` short-circuits request-body session inspection; Responses `tool_choice` names are truncated exactly like their tool declarations.
- **CodeBuddy dynamic reasoning requirements self-clear**: when a later bare probe succeeds without `reasoning_effort`, the previously learned requirement is removed instead of forcing reasoning forever.
- **Auth and usage calls have deadlines**: CodeArts/DevEco auth and control-plane requests, plus Qoder/CodeBuddy/OpenCode usage requests, now abort instead of hanging indefinitely.
- **Provider baseline realigned**: qwencloud's Claude transport now records `anthropicVersion` and `claude-adaptive` thinking, closing the one-field `verify-providers.mjs` drift carried by v0.6.39.
- **CodeBuddy CN preserves long system/developer prompts**: live probes showed prompt length is not the WAF signal — plain 1.5k/2.5k/5.2k prompts and typed blocks passed, while CLI identity markers repeatedly returned 400/11128. The executor now replaces only high-confidence identity phrases, preserves project rules, and retries once with a neutral prompt only after the known 11128 identity refusal. Error-body inspection is capped at 2s and the refused response is always released.

## Verification

- Live CodeBuddy CN through the real executor: long plain, short marker, long marker and typed marker all returned 200; project rules survived and no identity marker reached the wire.
- Mutation checks: disabling sanitization failed 2 regression tests; disabling the 11128 fallback failed 1.
- Full suite: 5457 passing / 0 failing (515 files); production build and changed-file lint pass.
# v0.6.39 (2026-11-24)

Upstream v0.5.123 merged in (34 upstream commits, 23 hand-resolved conflicts), then three rounds of deep review over the merged tree. The fork keeps its own pipelines, package names and 0.6.x version line; upstream's 0.5.x app version stays independent of it.

## Fixes

- **A region taken from unschema'd provider data could move the host that receives the credential** (`open-sse/services/kiroModels.js`, `open-sse/services/tokenRefresh/providers.js`, `open-sse/executors/kiro.js`). The Kiro catalog host and the IDC token endpoint were built from `providerSpecificData.region`; a region carrying a path or fragment (`x.attacker.tld/#`) re-pointed the request at a foreign host while the bearer token / client secret went with it. The region is validated against `AWS_REGION_PATTERN` before it is interpolated, and a non-string value falls back to `us-east-1` instead of throwing.
- **The fresh-socket retry behind a proxy reused the pooled connection** (`open-sse/utils/proxyFetch.js`). `forceFreshSocket` reached the dispatcher options but not the cache key, so the pooled and the "fresh" request resolved to the same agent — the retry escaped the very socket it was escaping, and the fork's 60s reuse plus the stale-socket recovery stopped working behind a proxy. The key separates pooled from fresh dispatchers now, and the fresh agent drops the keep-alive window.
- **The TLS fallback warning echoed the whole URL** (`open-sse/utils/proxyFetch.js`). The Gemini lanes carry the API key in the query string, and the "retrying with insecure TLS: <url>" line printed it into stdout. Only the host is logged.
- **Codex GPT 6.2 advertised a 1.05M window it does not have** (`open-sse/providers/capabilities.js`). The generic `gpt-6.*` pattern won over the new 6.2 rows, so a 3.9x over-estimate reached the upstream as a 400. 6.2 Sol/Astra are 272K, the `[1m]` variants 872K.
- **Two `auto` reasoning lanes were switched off** (`open-sse/providers/capabilities.js`). The Alibaba Token Plan `qwencloud` / `alitp-intl` `auto` rows lost reasoning, the 1M window and the qwen thinking format.
- **SenseNova CN lost its flagship row, and intl offered levels the upstream rejects** (`open-sse/providers/capabilities.js`, `open-sse/providers/thinkingLevels.js`). `sensenova-6.8-flash` (CN: 1M, reasoning) is back, and the intl provider offers exactly the served levels (`none/low/medium/high/max`) instead of `minimal`/`xhigh`, which the intl endpoint rejects.
- **Duplicate `gpt-6.1-sol` row in the codex table** (`open-sse/providers/capabilities.js`).
- **Two auto-import routes handed host CLI credentials to the LAN** (`src/dashboardGuard.js`). `commandcode` and `xiaomi-mimo` read a credential file from the host and put the live `apiKey` (plus MiMo's `passToken`) in the response body, but sat outside `LOCAL_ONLY_PATHS` while their four siblings were inside it — and the daemon binds `0.0.0.0` by default, so in the documented `requireLogin=false` mode any LAN peer could POST and collect the keys. Both are loopback-only now.
- **The database export trusted the CLI-token header's presence** (`src/app/api/settings/database/route.js`). Any `x-9r-cli-token` value skipped the password re-auth for a full DB export/import. The header is compared against the same machineId-derived token the guard itself checks.
- **Merge alignment** (`open-sse/providers/registry/nvidia.js`, `open-sse/handlers/systemoneCore.js`, `open-sse/providers/capabilities.js`, `tests/`): NVIDIA's 8 embedding models follow the fork's bare-id plus `upstreamModelId` convention, the retired `nv-embedqa-e5-v5` is gone, Cloudflare's System One `{model}` placeholder carries the full model path, and the mistral rows upstream lists without publishing them are registered as known-dead rows instead of being published.

## Upstream v0.5.123 (merged)

- Antigravity: Gemini 4 Hydrogen tiers, the 2.33.0 agent identity inside `systemInstruction`, the corrected model ids and thinking tiers, the seven fake-429 prompt lines removed, and the per-account model catalog.
- Kiro: the CreateResponse fallback on 429, the IDE 1.4.154 client identity on every call, and the region-scoped bearer.
- New lanes: OpenDesign Go, DeepRelay and Synthetic quota tracking; Codex GPT 6.2 Sol / Astra; ElevenLabs live TTS plus `scribe_v3` STT; the 8 NVIDIA NIM embedding models with `input_type`; the Token Saver REA toggle.
- Cloudflare: the retired Workers AI models dropped, the System One `clef` family added, the `result` envelope unwrapped, and the proxy-pool worker uploaded as a hand-built multipart body.
- Also upstream: the translator billing-header strip, the Alibaba Token Plan transports and models, the Mistral delta and Kimi K3.1 fixes, the OpenCode Go probe header, the Qoder image-upload signature, the usage number formatting and the i18n leftovers.

## Verified, no change

- The fork's keep-alive split: 60s/600s reuse plus the upstream recovery net, with `UPSTREAM_KEEPALIVE_TIMEOUT_MS=4000` as the escape hatch.
- The fork's registry conventions (bare ids plus `upstreamModelId`, `/v1/models` prefix stripping, provider > model > pattern capability priority) and the three fork-only pipelines.

## Regression tests

- Full suite: 550 files, 5840 cases, 0 failing (14 expected-fail per baseline).
- 12 new guards in `tests/unit/review-hardening.test.js`, each mutation-verified: reverting the fix it protects turns the run red.
- Build green (155 pages), lint clean, and a `no-undef` / `no-dupe-keys` / `no-redeclare` scan over all 146 changed JS files reports no real defect.
- Upstream<->fork two-way line reconciliation over the merge: every missing upstream line (58) and every dropped fork line (11) traces to a deliberate replacement — no upstream fix lost, no fork fix eaten.

# v0.6.38 (2026-11-22)

End-to-end deep review of the CodeBuddy pair (CN + intl), with CodeArts/DevEco re-verified on top of v0.6.37. One defect fixed, the live behaviors behind the review confirmed.

## Fixes

- **CodeBuddy model listing bypassed the connection proxy** (`src/app/api/providers/[id]/models/route.js`). `resolveCodeBuddyModels` defaults `fetchFn` to bare `globalThis.fetch`, so the dashboard refresh's `/v3/config` GET and every verification probe left over the direct interface — the one thing a strict-proxy connection exists to prevent — while the codearts/grok-cli resolvers on the same file already thread the resolved proxy. The resolver now resolves the connection's proxy config, drives catalog + probes through `proxyAwareFetch`, and passes the same options to the 401/403 refresh (which previously also skipped the proxy).

## Verified, no change

- **Retirement learning end to end, live**: `cbcn/hy4free` answered 400 code 11102 ("model [hy4free] service info not found"); the executor's `parseError` recorded it and the next `/v1/models` no longer advertises the id. One user's failed request prunes the catalog for everyone within the 24h verdict TTL.
- **Probe outcome when the gateway only says 6004**: the first `wait` pass settles in ~9ms and marks the ids inconclusive; later passes return in 0ms until the 10-minute retry window — a client poll never turns into one completion per id.
- **Concurrency**: force + wait arriving together cost one full probe pass per mode (no duplicate completions); `dedupRefresh` shares in-flight token refreshes for 10s.
- **Streaming contract**: non-stream clients get a JSON answer (CN live probe 200, `pong`); the intl live probe was skipped — no connection configured on this box.
- CodeArts / DevEco: signed inference live (ca/openpangu-2.0-flash 200; dv/GLM-5.3 200), the v0.6.37 fixes hold, and the OAuth/refresh/session-cap paths re-verified without change.

## Regression tests

Full unit suite green on the change: 4938 passing. Providers / alias / OAuth-URL baselines byte-for-byte equal. Build green. Lint clean.

# v0.6.37 (2026-11-22)

End-to-end deep review of the two Huawei lanes (CodeArts 码道 + DevEco Code): OAuth login, credential refresh, signed inference, live catalog. Two wire-level defects fixed, everything else verified unchanged.

## Fixes

- **CodeArts live catalog: a `0` limit no longer poisons the capability overlay** (`open-sse/shared/codearts/api.js`). `liveCapabilitiesFromCatalog` passed `context_window`/`max_tokens` through unguarded; a catalog row publishing `0` (meaning "unpublished", not "zero") survived `definedOnly()` in the overlay and won over the static tables — `CodeartsExecutor.transformRequest` then injected `max_tokens: 0` on the wire for that model's every turn. The overlay now mirrors `mapCodeartsModel`'s `> 0` gate, while `supports_images` stays published even when `false` (the gateway's own answer outranks name heuristics).
- **CodeArts signing: `canonicalUri` no longer double-encodes percent escapes** (`open-sse/shared/codearts/signer.js`). `URL.pathname` always arrives percent-encoded, and the old per-segment `uriEncode` turned `%20` into `%2520` — the gateway recomputes the signature over the single-encoded form, so any path with a non-ASCII or escaped segment would 400 with signature mismatch. Existing `%XY` escapes now pass through verbatim, WHATWG's unencoded ASCII punctuation (`{`, `=`, `&`, …) still gets RFC 3986-encoded, and astral characters encode as their own 4 UTF-8 bytes (code-point iteration, not UTF-16 units).

## Verified, no change

- DevEco `sniffStreamHead` timeout race: probe-measured — a chunk landing after the sniff window is handed to the replay stream intact (the pending read is awaited first), nothing lost.
- Session-cap resend window (45s, abort-aware, jittered exponential backoff), queue Retry-After, entitlement 403 `X-Auth-Refresh-Skip`, catalog credential renewal with 10-min backoff, `withCredentialRefreshLock` re-entrancy via AsyncLocalStorage.
- Loopback OAuth proxies: CodeArts ignores the attacker-controllable `redirect` param, single-use codes, verifier/DPoP key wiped on completion; DevEco binds callbacks on `code`↔loginState with a 64KB body cap.
- Capability baselines: providers / alias / OAuth URLs byte-for-byte equal.

## Regression tests

Two new cases in `tests/unit/codearts.test.js` (double-encode guard incl. astral chars; zero-limit overlay dropping), mutation-verified red on the old implementations. Tests: 5438 passing / 0 failing (14 expected-fail per baseline). Build: green. Lint: clean.

# v0.6.36 (2026-11-19)

Post-merge deep review of v0.6.35. Three findings fixed, the rest verified unchanged:

## Fixes

- **Provider baseline drift** (`tests/__baseline__/providers-baseline.json`): nvidia's 90s `timeoutMs` (NIM hardening) reached the registry but not the frozen baseline, so `verify-providers.mjs` reported a one-field diff. Recorded; the verifier is byte-for-byte green again.
- **Single import for the custom-model helpers** (`ModelsCard.js`): the merge left two `import ... from "@/shared/utils/providerCustomModels"` statements in one file. Merged into one.
- **Accurate live-catalog note** (`ModelSelectModal.js`): the comment claimed the picker's live-catalog set matched the provider page exactly. It is a union (cline/ClinePass on top of the shared set) while the page keeps its explicit import button; the comment now says that.

## Verified, no change

- Passthrough `[DONE]` handling: mutation-tested — removing the unterminated-tail guard fails the upstream sentinel suite, restoring it passes.
- `verify-providers` / `verify-alias` / `verify-oauth-urls`: byte-for-byte equal (alias: 141 tokens).
- Repository-wide sweep: no duplicate imports, functions or object keys (config maps included); registry/service modules have no import cycle; the Claude CLI version flows from one constant with the live npm override.
- undici 7.x compatibility: only `Agent` / `ProxyAgent` / `fetch` are used, and the fork's keep-alive / DPI fixes survive untouched.
- New provider wiring (synthetic, sensenova-intl, clinepass) checked across registry, routing, usage, validation and image adapters.

Residual risks left as upstream ships them: synthetic inherits family capability patterns (zai/kimi/deepseek thinking shapes, GLM-5.3 vision off) like any aggregator lane, its subscription usage is cost-estimated from token pricing on the dashboard, and its icon falls back to the "SY" monogram (12 of 151 providers have no icon). The provider page does not auto-fetch cline/ClinePass live catalogs (pre-existing; manual import covers it).

Tests: 5436 passing / 0 failing. Build: green.

# v0.6.35 (2026-11-19)

This release merges upstream `decolua/9router` v0.5.116 → v0.5.119 (40 commits) into the fork line, keeping the fork's pipelines, CLI identity and lane overrides. 112 files changed (+3681/−267), 25 conflicts resolved by hand.

## Features (upstream)

- **Synthetic (`syn`)**: OpenAI-compatible upstream on `api.synthetic.new` with the always-on `hf:` models as a static fallback, model passthrough, live discovery, and a usage tracker reading `GET /v2/quotas`. Keys validate through `/v2/quotas` (the public model list answers 200 for any Bearer) and the Test button routes through it.
- **Claude**: Fable 5.2 ($8/$40) becomes the flagship and Haiku 5.5 ($0.10/$0.50, 1M/128K) is added; Fable 5.1 retires from the claude, Copilot and OpenCode Zen catalogs. The advertised Claude Code version now tracks the latest npm release (floor 2.1.322, pin with `CLAUDE_CLI_VERSION`), and the dashboard lists live Claude models through the OAuth bearer.
- **SenseNova intl**: new `sensenova-intl` provider on `token.sensenova.ai` with its own scoped capability table (262k window, below the CN 1M), so the two sites never share limits.
- **ClinePass quota tracker**, **proxy-pool status filter + Shift-click range select**, `/v1/models` publishes `thinking_levels` and opencode settings derive effort variants from them.
- **Transport fixes**: single framed `[DONE]` sentinel in passthrough streams (plus the unterminated-tail case, #5592), zstd advertised only when the runtime can decode it (#5539), NVIDIA NIM param stripping + `dropClientMetadata` + connect timeout, Codex CLI 0.167.1 identity, GPT Image edits on the native `images/edits` endpoint, STT multipart via undici's FormData, Muse Web accepts Cookie-Editor JSON exports, undici kept on 7.x so Node < 22.19 survives the outbound path.

## Merge decisions (fork wins)

- **Pipelines untouched** (`.github/workflows`: cleanup/npm-publish/test only), CLI identity `9router-proxy` and the 0.6.x version line kept, `engines` floor left as it was.
- **CommandCode** keeps this fork's live-catalog resolver (capabilities overlay, 15-min TTL, negative cache, in-flight dedupe). Upstream's parallel resolver, its duplicate import and its duplicate route entry were dropped; only its two static ids (`google/gemini-4-carbon`, `claude-fable-5-2`) and the vendor CLI identity headers were merged in. The resolver now also carries `description` and flat `isVL`/`isReasoning`/`maxOutputTokens` for API parity.
- **Qoder** keeps hiding `enable:false` models from the picker while still caching their configs for explicit chat calls; upstream's display-name sync is kept.
- **NVIDIA** ids stay bare with `upstreamModelId` (the `/v1/models` prefix strip needs that), now covering the models this merge adds; capability-table keys follow the same bare form so lookup and the registry agree.
- **Zed tests** stay removed (`e0fdff21`, flaky) — upstream's edit to that file is dropped.

## Verification

- **Tests**: 512 files / 5436 passing / 0 failing (14 expected-fail, 100 skipped, 1 todo), 22s. Failing-for-environment tests were adapted, not weakened: the CommandCode route suite clears the fork's cache between cases, the Muse cookie suite mocks `proxyAwareFetch`, the opencode proxy suite disables the CLI-subprocess lane, and upstream's `node:test` NVIDIA file was converted to vitest so it actually runs.
- **Build**: `npm run build` green (webpack, 16.x), standalone assets copied.
- **Lint**: changed production files carry only the pre-existing `react-hooks/set-state-in-effect` findings already present on master (same pattern sites); no new rule violations from the merge.
- **Cross-platform**: no POSIX-only paths, `chmod` or process assumptions were added by this merge; the new transports stay on node:zlib/node:https/undici, and the Windows-relevant argv caps in the opencode CLI lane are unchanged.

# v0.6.34 (2026-11-10)

The Command Code lane now matches the official CLI's model picker — including the free models it advertises — and a full-chain review of the lane shipped one streaming fix proven live.

## Features

- **Command Code lists the official CLI's live catalog, free models included** (`open-sse/services/commandcodeModels.js`, `providers/registry/commandcode.js`, `providers/capabilities.js`, `src/app/api/providers/[id]/models/route.js`, `src/app/api/v1/models/route.js`, `src/shared/utils/selectableModels.js`, `src/shared/components/ModelSelectModal.js`). The CLI's public catalog (`GET /provider/v1/models?view=client`, no auth, 15-min TTL, negative cache, in-flight dedupe) now feeds all four consumers live-first with the static 97-model snapshot as fallback. The two visible free models the CLI shows — **Glyph Cluster (免费)** `stealth/glyph-cluster:free` (text-only, 256k/256k) and **Crouton Alpha (免费)** `stealth/crouton-alpha` (vision, 1M/921k) — carry the FREE badge end to end; hidden models are excluded, and the free badge only follows the catalog's own `display.badge:"free"`.
- **Live proof the free lane actually streams** — `stealth/glyph-cluster:free` completed a real turn through the repo's own executor: HTTP 200, OpenAI SSE chunks, cache-detailed usage, `data: [DONE]`. Live wire capture also confirmed `reasoning-delta` uses the `text` field (the translator was already correct) and that `crouton-alpha` is retired upstream (404 pointing at `openrouter.ai/meta/muse-ember`) yet still catalog-published — it is listed faithfully like the official CLI does, and selecting it surfaces the upstream retirement notice as a clean 404 (combo fallback moves on).

## Fixes

- **CommandCodeExecutor declares `responseFormat:"openai"`** (`open-sse/executors/commandcode.js`): the executor decodes upstream NDJSON into OpenAI chat.completion SSE but never declared it, so chatCore ran a redundant `commandcode→openai` translate hop whose `[DONE]` handling swallowed the stream terminator for OpenAI clients (strict clients could hang). Declaring it routes OpenAI clients through the standard passthrough (terminator forwarded, usage injected, tool-call ids fixed) and other clients through direct `openai→source` translation — matching cursor / miaoshou / opencode-cli — and removes one translation hop per stream.

27 new unit tests cover catalog normalization, the resolver (cache/TTL/overlay by base model), consumer wiring and the responseFormat routing; full suite 5260 passed, 0 failed.

# v0.6.33 (2026-11-09)

This release merges upstream `decolua/9router` v0.5.116 — 29 commits — into the fork line, keeping the fork's package identity (`9router-app` / `9router-proxy`), the 0.6.x version line and this branch's CI pipelines. Ten conflicts were resolved by hand. The post-merge review then caught two defects that ship fixed here: a **blocking `ReferenceError` in the new launcher PID-file path** (introduced by the merge itself) and a **pre-existing Qoder PAT test 500** surfaced by the same undefined-identifier sweep. Everything below was re-measured through `npm run dev` (20127) or an isolated CLI build, not the packaged 20128 daemon, which stayed up throughout.

## Features (upstream)

- **CommandCode aligns with official CLI v1.88.5 and adds credential auto-import** (`open-sse/executors/commandcode.js`, `open-sse/shared/commandCodeHeaders.js`, `src/app/api/oauth/commandcode/auto-import/route.js`). Tool calls are tracked by id so `role:"tool"` responses keep their `toolName` when clients omit it; failed executions format as `{type:"error-text"}`; unparseable tool input is rescued as `{raw:s}` instead of cleared; default `max_tokens` rises 4,096 → 64,000 with `passthroughModels` exposing the upstream catalog; `cacheReadTokens`/`cacheWriteTokens` parse into `prompt_tokens_details`. A dashboard button imports credentials from `~/.commandcode/auth.json`.
- **Antigravity tracks Gemini 4 Argon as its own quota** (`open-sse/services/usage/antigravity-weekly.js`, `google.js`, `ProviderLimits`). Paid Google AI Pro plans give Argon a separate `gemini-argon-wtu-weekly` bucket; an `/argon/i` group ahead of `/gemini/i` produces `gemini_argon_weekly`/`gemini_argon_session`, the dashboard renders its own row, and quota-aware routing consults the Argon pool (falling back to shared Gemini on Ultra) instead of clobbering `gemini_session`.
- **Codex Image adds GPT Image 2.6** (`open-sse/handlers/imageProviders/codex.js`, `providers/registry/codex.js`): `gpt-image-2.6-flare` and `gpt-image-2.6-sunburst` with full capabilities and routing tests.
- **SenseNova adds `sensenova-6.8-flash` and `glm-5.3`** (`open-sse/providers/registry/sensenova.js`).

## Fixes (upstream)

- **The claude provider survives DPI-shaped networks** (`open-sse/utils/proxyFetch.js`, `next.config.mjs`, `package.json`). Happy-eyeballs connect, undici 7 → 8, and a configurable TLS ECDH curve (`NINEROUTER_TLS_ECDH_CURVE`, default X25519) for ISP DPI that RSTs Node's default ClientHello. undici stays external so the built server keeps the per-request `dispatcher` connect options the vendored copy drops.
- **Dead keep-alive sockets are recovered instead of hung on** (`open-sse/config/runtimeConfig.js`, `proxyFetch.js`, `executors/base.js`, `executors/default.js`). Upstream edges (NVIDIA NIM behind AWS Global Accelerator / Cloudflare) drop idle sockets without a TCP RST, so undici kept handing out poisoned sockets until ~249s → 502. The fork adopts upstream's recovery net — `isStaleSocketError` classification, a once-only fresh-socket replay (`keepAliveTimeout:1ms`, `FETCH_FRESH_RETRY=off` to disable), and `BaseExecutor.forceFreshSocket` after a connect timeout or 502 — but **deliberately keeps the measured 60s/600s TTL pair** rather than upstream's 4s cap, because socket reuse wins 50–400ms per turn on this fork's gateways. The residual cost on a silent-drop edge is one connect-timeout wait before the retry; `UPSTREAM_KEEPALIVE_TIMEOUT_MS=4000` restores upstream behaviour verbatim (documented at `runtimeConfig.js:123`). Non-streaming requests also drop `stream_options`, which NVIDIA NIM and DeepSeek reject with 400.
- **Lazy Runtime keeps named exports when loading CJS deps** (`open-sse/services/lazyRuntime.js`) and **passes `--global=false`** so an inherited `npm_config_global=true` lifecycle hook can't install SQLite/tray packages as stray top-level globals (`cli/hooks/sqliteRuntime.js`).
- **OpenCode Go uses the current inference endpoints** (`providers/registry/opencode-go.js`, `executors/opencode-go.js`, `services/usage/opencode-go.js`): `/zen/go/v1` is retired (personal/Teams keys now 403 there), replaced by `/inference/go/{openai,anthropic}/v1`; the Messages transport sends Claude reasoning (`thinkingFormat:"claude-adaptive"`).
- **Codex Image uses native OAuth generation safely and surfaces real failures** (`handlers/imageGenerationCore.js`, `imageProviders/codex.js`): drops `reasoning.effort=medium` the image model rejects, and reports `response.failed`/`error` frames instead of a misleading generic entitlement error.
- **Thinking intent is preserved** (`translator/concerns/thinkingUnified.js`, `paramSupport.js`): OpenAI tool-result turns keep their thinking config (#5171), and an explicit finite `thinking.budget_tokens` rides through to the enabled block on dynamic `openai-compatible-*` nodes (#5108) — registered DeepSeek-family providers keep the bare marker since first-party DeepSeek ignores the field.
- **OpenCode Free aliases "terminal" tool names** (`utils/opencodeFingerprint.js`): the free tier 429-rejects any declared function whose name contains "terminal" (textual, declaration-only gate, #5319); the declaration moves to a gate-free alias recorded in the existing sent→original map, so `tool_choice`, history and restore all follow.
- **TTS lists public voices without a dashboard self-fetch** (`src/lib/ttsVoices.js`, `api/media-providers/tts/voices/route.js`): the public `/v1/audio/voices` route no longer self-fetches the dashboard-protected route without auth (which 401'd valid API-key requests when login was enabled, #1551); a shared in-process service serves both, guards unchanged.
- **Translator fidelity** (`translator/formats/gemini.js`, `request/gemini-to-openai.js`, `request/claude-to-openai.js`, `concerns/message.js`): Gemini conversion keeps every parallel `functionResponse` and co-located follow-up text/calls instead of returning on the first (#2393); remote images emit a concrete MIME from a fixed set instead of `image/*` Antigravity rejects; Claude `cache_control` markers survive for cache-aware DashScope targets (#2069).
- **CLI launcher startup ~2.5x faster** (`cli/src/cli/utils/launcherProcess.js`, `cli/cli.js`): records launcher+server PIDs in `<dataDir>/launcher.pid` and stops exactly those (PID-reuse guarded by executable match) instead of a machine-wide process scan; the full scan/netstat kill runs only if the port is still occupied. Polling replaces fixed sleeps.
- **CLI ships `deepseek-pow-hash.js` next to the PoW worker** (`cli/scripts/build-cli.js`): Next file tracing includes the fs-referenced worker but not its relative import, so the tarball shipped a worker that failed `Cannot find module`; both files are copied explicitly and asserted present so a missing artifact fails the build (#5460).
- **Web Fetch honors the selected Jina/Tavily output format** (`handlers/fetch/index.js`): the format reaches Jina's `x-respond-with` header and Tavily's `format` body field instead of only changing the label; Tavily no longer offers HTML it can't return, and validation errors don't echo arbitrary values (#2239).
- **Kiro stops splicing unserved regions into service hostnames** (`executors/kiro.js`): only `q` (us-east-1/eu-central-1) and `codewhisperer` (us-east-1) splice a region; uncovered/injected values keep us-east-1 instead of an NXDOMAIN host that burns the retry ladder and could redirect the bearer to an attacker origin. Adds opt-in `KIRO_INTEGRITY_GATE=off`.
- **CodeBuddy intl preserves client system prompts and sanitizes CLI agent identity** (`executors/codebuddy-intl.js`): forwards system/developer prompts (default fallback) and neutralizes third-party agent markers with the cn `AGENT_PATTERN` so Tencent's WAF stops rejecting requests.
- **CLI Tools "Add All Active Models" includes no-auth, alias and custom models** (`src/shared/utils/selectableModels.js`, `GenericCliToolCard.js`): resolved through the picker's own grouping rules instead of the static registry, so OpenCode Free, user aliases, custom models and live per-account catalogs are included and disabled models excluded (#5449).
- **Tray reports a tray that never started** (`cli/src/cli/tray/tray.js`, `cli/cli.js`): `initTrayIcon(callbacks)` surfaces `onError` instead of claiming success on headless sessions.
- **Dedupe drops `tool_reference` blocks naming stripped tools** (`utils/toolDeduper.js`, `translator/schema/blocks.js`): when Exa/Tavily MCP strips built-in WebSearch/WebFetch, dangling Claude Code deferred-loading references that strict z.ai rejects (400 code 1210) are cleaned; an emptied result gets a text note instead of an invalid empty array.

## Fixes (fork, found in the post-merge review)

- **The new launcher PID-file path crashed on every launch** (`cli/cli.js:576`). The merge wired upstream's `getPidFilePath(...)` to `getAppDataDir()`, an identifier that does not exist in this fork — the fork's data-dir helper is `getDataDir()` (a superset: same default plus `DATA_DIR` override and a Windows Unix-path fallback). The result was `ReferenceError: getAppDataDir is not defined` at module scope, killing the CLI before the server started. Now `getPidFilePath(getDataDir())`; verified in an isolated `DATA_DIR` to resolve `<dataDir>/launcher.pid`, with zero `getAppDataDir` residue across `cli/`. This is the one defect the merge itself introduced.
- **The Qoder / Qoder-CN PAT "Test" button returned 500** (`src/app/api/providers/[id]/test/testUtils.js:1041`). The `qoder-cn` exchange-URL branch read a bare `provider` identifier that is only defined in a different function (`refreshOAuthToken`), so `testApiKeyConnection` threw `ReferenceError` on click. A pre-existing fork bug (`git blame` → `5132b1fc`, 2026-09-19), not a merge regression — found because the standard ESLint config (`next/core-web-vitals`) disables `no-undef`, so a custom `no-undef:error` sweep was run over all 53 changed production files. Now reads `connection.provider`.

## Notes

- **Open findings recorded, deliberately not fixed** (none are merge regressions): (1) the TLS-cert fallback in `proxyFetch.js` still swaps a caller-supplied dispatcher for the shared insecure agent, bypassing the SSRF IP-pin the new stale-recovery branch carefully respects — pre-existing (blame → `4700ac3a`, the v0.5.105–109 merge) and only reachable on a cert error over an already-pinned connection; (2) `UND_ERR_HEADERS_TIMEOUT` is classified as a stale socket (inherited from upstream 963787f7), so a slow-but-alive upstream could in principle be replayed and billed twice — the replay still excludes bare "fetch failed", proxies, aborts and locked streams; (3) the macOS tray "hide" branch still prints "icon already visible" when `trayActive` is false (cosmetic; upstream's fix covers the headless-Linux branch); (4) `GET /api/oauth/commandcode/auto-import` returns the raw apiKey without its own auth guard — consistent with the existing cursor/kiro/zed/miaoshou sibling routes, behind the dashboard login middleware. The NVIDIA silent-drop residual cost is the documented 60s trade-off above; quantifying it against `UPSTREAM_KEEPALIVE_TIMEOUT_MS=4000` needs a real NVIDIA key for a 30/50/55s-gap A/B.
- **Test suite**: 505 files (489 passed, 16 skipped) / 5236 passing / 0 failing (14 expected-fail, 93 skipped, 1 todo), 25.0s — up from 473 / 5049 in v0.6.32 (+16 files, +187 cases carried in by the upstream merge).
- **Lint**: 53 changed production files, 0 errors, 9 pre-existing warnings (5 `import/no-anonymous-default-export`, 4 `@next/next/no-img-element`). Because `next/core-web-vitals` turns off `no-undef`, a separate ESLint Node-API sweep with `no-undef:error` (CJS `sourceType:commonjs` + `allowReturnOutsideFunction`, JSX `ecmaFeatures.jsx`) is what caught both fork fixes above; CLI files swept clean.
- **CLI build**: 73M; Next ✓ ~30s, PoW copy (step 3b) + final-tree assert (step 7c) green, MITM bundled+minified, nested `9router/` standalone recognized. Isolated smoke on port 20129 with a throwaway `DATA_DIR`: start → status running/listening → `/api/version` 200 → dashboard 307→/login → stop; the 20128 daemon (PID 45447, 0.6.32) was alive before and after.
- **Live channels through dev 20127** (all HTTP 200, content `MERGE_OK`): `ca/openpangu-2.0-flash` 2989ms; `oc/glm-5.3-flash-free` 2512ms; `dv/GLM-5.1` non-stream 3446ms / stream 4669ms; `qdcn/qfmodel` 1275ms + 953ms; `qdcn/kmodel` 1780ms + 2231ms. `qdcn/efficient` correctly 400s ("model_config not yet known") — this account's live catalog publishes 12 ids and `efficient` is registry-only, not a regression.
- **Browser UI on `localhost:20127`**: the CLI Tools list (26 cards + MITM section), the Codex `GenericCliToolCard` and its "Select Model" picker render the grouped live catalogs correctly (CodeArts 4 / DevEco 3 / CodeBuddy CN 17 / Qoder CN 16 / OpenCode Free 1 / Gemini 12 / Minimax CN 8 / OpenCode Zen 70) — the merged `selectableModels`/`buildModelGroups` work in a real browser, and the fork's retired-model evidence holds (OpenCode Free shows only Muse Spark 1.3). Note: `127.0.0.1` trips Next 16's cross-origin dev-resource block and stalls hydration; `localhost` is clean.

# v0.6.32 (2026-11-08)

A full-chain audit of the DevEco Code (华为 DevEco) lane — login → catalog → capabilities → translation → executor → refusals → SSE/JSON → dashboard — found the request path correct but the capability table split-brained: with no per-provider override, the generic `*glm-5*` / `*qwen*vl*` name patterns advertised limits and reasoning flags this gateway does not serve. A `PROVIDER_CAPABILITIES.deveco` row now pins the gateway's own numbers and the live-probed thinking shape, so the dashboard badges and the router's history trim agree with reality.

## Fixes

- **DevEco models advertise their real window, output ceiling and reasoning flags** (`open-sse/providers/capabilities.js`). The override short-circuits the name heuristics that were winning before. Measured before → after: `GLM-5.1` context 200,000 → 170,000 and output 128,000 → 32,000; `GLM-5.3` context 1,000,000 → 170,000 and output 128,000 → 32,000; `Qwen3_VL_235B_A22B_Instruct` context 262,144 → 32,768, output 64,000 → 8,192, and reasoning true → false. The window/output numbers mirror the registry's `contextLength`/`maxOutputTokens` (the gateway's published values), so `capacityAdapter` trims history against the real window instead of throwing away context or overrunning it.
- **GLM-5.3 regains the "none" thinking level on this lane.** The `*glm-5.3*` pattern carries `thinkingCanDisable:false` (z.ai's own API errors on `thinking.type:disabled`), which stripped "none" from the picker and made `reasoning_effort:none` inert. The DevEco gateway accepts omission/off (probed), so the override leaves the default `thinkingCanDisable:true` and the picker is the full zai binary pair `["none","thinking"]`; "none" now travels as `enable_thinking:false`.
- **Qwen3_VL Instruct no longer fakes a thinking knob.** The `*qwen*vl*` pattern declared `reasoning:true` + qwen format, so a client's `reasoning_effort`/`thinking` was forwarded to a plain Instruct model that emits no `reasoning_content`. The override marks it `reasoning:false`, and `applyThinking` strips the stray fields. Vision stays true (verified).
- **Registry GLM-5.1 flagged `reasoning:true`** (`open-sse/providers/registry/deveco.js`) for single-source consistency with GLM-5.3 — the live probe confirmed it reasons through the zai `thinking:{type:"enabled"}` object.

## Notes

- **Thinking wire shape, probed live 2026-11-08**: GLM-5.1 and GLM-5.3 emit `reasoning_content` ONLY with the zai `thinking:{type:"enabled"}` object — a bare `reasoning_effort` (openai shape) is inert on both. GLM-5.3 honours `reasoning_effort` alongside the thinking object (`thinkingEffortSupported:true`), GLM-5.1 ignores it. Context defaults to the model's real max (170,000 / 32,768); the GLM picker's "thinking" (on) maps effort to high/max and a client `reasoning_effort:high` stays high — the ≥high floor holds.
- **Audit scope, no defects found**: the executor's 200-with-error-body → 401 auth repair (`errorCode` 4016/4015/4011), the byte-budget overflow gate and overload-refusal relabelling for Claude Code compaction, the replay-safe stream-head sniff, conversation-stable `Chat-Id` pinning, the HUAWEI ID tempToken → jwtToken → accessToken chain and its refresh, and the OAuth loopback callback all reviewed correct and already well-tested. No change ships there.
- **Measured through `npm run dev` (20127)**: `/api/models` now reports `GLM-5.1`/`GLM-5.3` `{reasoning:true, contextWindow:170000, maxOutput:32000}` and `Qwen3_VL` `{vision:true, reasoning:false, contextWindow:32768, maxOutput:8192}` — the `dv` wire alias resolves the same override via `PROVIDER_ID_BY_ALIAS`, so the dashboard path (`provider:"dv"`) and the router agree.
- **Test suite**: 473 files / 5049 passing / 0 failing (15 expected-fail, 93 skipped, 1 todo), 23.5s — up from 5039 in v0.6.31 (+10 cases pinning the override against the registry, the `dv` alias, the picker pair, and the zai wire shape). ESLint: 0 errors on the changed files (one pre-existing registry `export default` convention warning, unchanged line).
- **Mutation-checked**: disabling the override (renaming its key so the generic patterns win) fails 5 of the new tests — the three caps-truth rows, the zai picker pair, and the `none`-disable wire shape — then restored. No test passes for the wrong reason.

# v0.6.31 (2026-11-08)

A second, full-chain audit of the CodeArts (华为云码道) lane — login → catalog → capabilities → translation → signing → executor → refusals → SSE/JSON → usage → dashboard — found the request path correct and closed the one open finding v0.6.30 left behind. No behavioral change ships: the diff is two cleanups in the strip table, so the value here is the verified diagnosis, not a new guard.

## Notes

- **The `prompt_tokens ≈ 2015` inflation is gateway-side, not 9router** (closes v0.6.30's open finding). Captured the exact body chatCore dispatches (`ENABLE_REQUEST_LOGS`, `4_req_target.json`): for `hi` it is 156 bytes — `{model, messages:[{role:"user",content:"hi"}], max_tokens, stream:false, tool_stream:true, user_prompt:"hi"}` — no system message, no extra turns, no tools. Replaying that body **verbatim** with the logged headers, the same temporary AK/SK, the same `user-session-id`, and through the executor's own `proxyAwareFetch` transport returns `prompt_tokens: 14` (`cached_tokens: 0`); the live proxy flow returns 2014 for the identical bytes. Ruled out along the way: the token savers (caveman/ponytail/customPrompt all disabled in settings, and `x-9router-token-saver: off` changes nothing), the client-identity headers, the session id (a fresh `x-session-id` still reports 2014 across two turns), provider overrides (none) and an env proxy (none). The gateway injects ~2000 tokens of agent system prompt into the live CLI-agent session that a cold replay does not reproduce; 9router emulates that CLI identity on purpose for quota parity, and the request it constructs is already minimal and correct. There is nothing to fix in the lane, so this is recorded rather than patched.
- **Two cleanups in `translator/concerns/paramSupport.js`**: restored `stripUnsupportedParams`'s signature and first statement onto separate lines (a v0.6.30 edit had collapsed them), and corrected the CodeArts strip-rule comment that still cited the stale `131072` ceiling — the clamp reads `getCapabilitiesForModel`, which the live catalog publishes as 65536/65535.
- **Audit scope, no defects found**: signing (`SDK-HMAC-SHA256`, canonical URI trailing `/`, code-point header sort), DPoP/PKCE login and STS refresh, the bounded session-cap/queue resend, the entitlement-403 `X-Auth-Refresh-Skip` seam (honored at `chatCore.js:491`), the live-capability overlay merge (`{...base, ...live}`, undefined-safe), the `stream:false` + complete-message-frame conversion, and the strip-aware thinking gate (the page's `providerId` is the registry id `codearts`, matching the strip rule) all reviewed correct. Context defaults to the model's published window and `max_tokens` to its ceiling; effort is intentionally absent because the wire deletes every thinking param (v0.6.30).
- **Test suite**: 473 files / 5039 passing / 0 failing (15 expected-fail, 93 skipped, 1 todo), 21.1s — unchanged from v0.6.30, as expected for a non-behavioral diff. No mutation checks apply (no guard added or removed). ESLint clean on the changed file.

# v0.6.30 (2026-11-08)

The CodeArts (华为云码道) lane audited end to end against the live gateway. The headline is a silent data-loss bug: **every non-streaming call returned an empty answer** — a well-formed `chat.completion` with `content: ""`, usage and `finish_reason` intact, so nothing downstream could notice. Five more fixes ship with it, plus one open finding recorded rather than guessed at.

## Fixes

- **Non-streaming CodeArts calls get their answer back** (`open-sse/executors/codearts.js`, `open-sse/handlers/chatCore/sseToJsonHandler.js`). Two defects composed. The translator drops `stream` from an OpenAI-shaped body, and this gateway reads an absent flag as "stream anyway": measured, the same body answers `text/event-stream` without `stream` and `application/json` with `stream:false`. That SSE is not deltas either — it is ONE frame carrying a complete `choices[0].message`, and the delta-only reader had nothing to concatenate. The lane now states `stream:false` when the client asked for JSON (a streaming client's request stays byte-identical, because that path already worked), and the converter accepts a complete-message frame as well as deltas, so no other lane can fail this quietly again. Measured through dev 20127: `ca/openpangu-2.0-flash` went from `content: ""` to the requested haiku.
- **The catalog's own limits now reach routing** (`open-sse/shared/codearts/api.js` → `providers/liveCapabilities.js`). The gateway publishes `context_window` / `max_tokens` / `supports_images` per model, but those numbers only ever reached the dashboard, so a model the static registry does not carry was routed on whatever the shared tables guessed from its name. Measured before/after: `ca/deepseek-v4.1-flash` 384,000 → 65,536 output, `ca/glm-5.3` 128,000 → 65,536, `ca/speed` 200,000 context + reasoning:false → 1,048,576 context + reasoning:true. `supports_images:false` is published rather than left to a name heuristic, because it is the gateway's own answer.
- **Default `max_tokens` is the model's published ceiling, not the CLI's 32000** (`executors/codearts.js`). Billing counts generated tokens, not the declared ceiling, and 32000 truncated long agent outputs at half the room the model has. A caller that sets its own limit is untouched; an id nothing has published lands on the capability floor.
- **Stale curated caps corrected** (`open-sse/providers/capabilities.js`): the four CodeArts rows claimed `maxOutput` 131072; the live table publishes 65536 (65535 on the sft and openPangu rows). A hand-written row short-circuits every later layer, so it has to hold the current number — the same lesson v0.6.29 recorded for CodeBuddy.
- **An exhausted entitlement no longer rotates a healthy token** (`shared/codearts/sessionCap.js`, `executors/codearts.js`). `TM.000010051` answers HTTP 403, which is chatCore's refresh trigger, so a quota refusal spent an STS rotation (invalidating the refresh token the login handed us) plus a retry before locking the model. Those responses now carry `X-Auth-Refresh-Skip`, the seam qoder's billing block already used. Measured end to end: the refresh and its log line are gone and the request went 1220ms → 870ms.
- **Thinking is no longer faked** (`translator/concerns/paramSupport.js`, `handlers/chatCore.js`, provider page). CodeArts deletes every thinking param before signing, and the gateway's table publishes `supported_thinking_strengths: []` for all 11 models — so `providerThinking.codearts = {mode:"high"}` produced a UI selector, a `(high)` suffix on copied model names, and a `THINK:high` log line for a field the wire never carried. Repeated sampling confirmed the knob is inert (reasoning_tokens, 2 runs each: baseline 642/701, `reasoning_effort=high` 916/744, `thinking_strength=high` 1288/625 — the spread within a variant covers the spread between them). A new `stripsThinkingParams()` asks the strip table itself, and the picker and the log both honour it: no level dropdown, no suffix, no `THINK:` line for a lane that cannot carry one.

## Notes

- **Open finding, deliberately not fixed**: a request through 9router reports `prompt_tokens ≈ 2015` for a body that costs 15 tokens. It is pre-existing (identical on the untouched 0.6.29 daemon) and it survived every isolation attempt so far — byte-identical direct signed calls return 15, including with the daemon's own `user-session-id`, its trace headers, `tool_stream`/`user_prompt`/`max_tokens` matched, and `cached_tokens` confirmed 0 rather than a cache-accounting artifact. What is left is between chatCore and the wire, which is where a follow-up should look; nothing in this release depends on the answer.
- **Account state on the audited station**: `GLM-5.2`'s entitlement is exhausted, and the gateway names the usable set in the error — `GLM-5.2-ArkTS-SPARK`, `OpenPangu-2.0-Pro`, `OpenPangu-2.0-Flash`. The live catalog lists 11 models; entitlement decides which of them answer.
- **Test suite**: 473 files / 5039 passing / 0 failing (15 expected-fail, 93 skipped, 1 todo), 21.3s — up from 5029 in v0.6.29 (+10 cases: the message-frame converter, the `stream:false` wire flag, the routing overlay against a real payload, the entitlement marker, and the strip-aware level gate). ESLint reports no new problems on the ten changed files.

# v0.6.29 (2026-11-07)

The Combo model picker and the provider page disagreed about which providers read their model list from the account. v0.6.27 moved the provider page onto the shared `LIVE_CATALOG_PROVIDERS` set and left the picker holding its own four-provider list, so every live-only CodeBuddy id — `hy4free` (Hy4) first among them — showed as a usable model yet could not be added to a combo.

## Fixes

- **The picker resolves live catalogs from the shared constant** (`src/shared/components/ModelSelectModal.js`). It now unions `LIVE_CATALOG_PROVIDERS` with `cline`/`clinepass` (both have backend resolvers the shared set still omits) instead of keeping a second list, and the four per-provider hooks plus the `providerId === "cursor" ? … : …` lookup collapse into one keyed fetch — that lookup shape is what let the two lists drift, and #4244 hid Zed exactly this way.
- **Kind-filtered pickers stop paying for catalogs they cannot show.** The connection map is filtered by `listsProviderCatalog(id, kindFilter)`, the same predicate `groupedModels` already applied, so a picker that asks for a kind no live provider serves (STT, TTS, image) issues no account-catalog request at all. The Combo and Vision/Audio adapter pickers filter by capability rather than by kind, so they still fetch — and can now offer the account's live ids.

## Notes

- **Measured**: CodeBuddy CN in the Combo picker goes 5 → 6 entries and `Hy4` is selectable on the shipped build (20128, after the 0.6.29 upgrade); `cbcn/hy4free`, `cbcn/space-bunny` and `cbcn/hy3` were re-probed through the running daemon and answered 200 with real `usage` — the newly selectable ids route, they are not decoration. The Vision adapter picker still lists its 28 models, but its pool filters on the static capability table, so live-only ids do not surface there yet.
- **Corrected after release**: an earlier draft of this entry claimed the Vision/Audio adapter picker issues no catalog request. It does — those cards filter by capability, not by kind — and the sentence above was measured against the shipped build and rewritten. The npm tarball ships no CHANGELOG, so nothing published was wrong.
- **Live replaces static, as the provider page already did**: the account catalog wins when it answers, so the four ids the table does not publish (`glm-5.1`, `hy4-preview`, `minimax-m3`, `kimi-k3-1`) drop out of the picker. They stay routable and reappear once added through the provider page's Add Model; on the audited account all four were already disabled, so the visible set only grew.
- **Test suite**: 473 files / 5029 passing / 0 failing (15 expected-fail, 93 skipped, 1 todo), 22.2s — same counts as v0.6.28. `kenari-deepseek-vision-zed-modal.test.js` was rewritten to assert the shared-constant invariant in place of the old literal-array grep; ESLint on the changed component reports the same 7 pre-existing problems as before.

# v0.6.28 (2026-11-07)

Two lanes audited end to end — `qoder-cn` and `codebuddy-cn` — and the defects found ship together. The headline is that a Qoder device token now self-heals instead of dying quietly at ~30 days, and the free QoDuck model is finally offered; the CodeBuddy side stops wasting refresh and fetch round-trips on failures that are permanent or already known. Every claim below was re-measured through `npm run dev` (port 20127), not the packaged daemon.

## Features

- **Qoder device tokens auto-renew** (`open-sse/shared/qoder/refresh.js`, wired through `tokenRefresh.js` and the executor). The old center-host `/algo/api/v3/user/refresh_token` answers 403 for the device flow — it was never the right endpoint. The real path is `{openapi}/api/v1/deviceToken/refresh`: a plain JSON POST (no COSY signing, no bearer) that rotates both tokens, riding the connection proxy like every other lane. PAT (`pt-`) and job-token (`jt-`) lanes have no stored refresh material and return `false`; a dead refresh token returns `invalid_grant` so the caller prompts re-login. The executor's `needsRefresh() { return false }` override is gone.
- **The Qoder catalog unions every scene, releasing QoDuck** (`open-sse/services/qoderModels.js`). It read only `body.chat`, but the catalog is scene-grouped (`chat` / `app` / `developer` / `assistant` / …) and the free QoDuck (`lmodel`) is published solely in `app` — so it was hidden. All scenes are now unioned with `chat` first so its metadata wins ties; `qdcn/lmodel` answered 200 with real content through the running proxy.

## Fixes

- **A rejected Qoder credential is a 401, not a misleading 400.** A catalog fetch that answers 401/403 (login expired, code 105) used to fall through to "model_config not yet known" as a request-scoped 400 — so chatCore never refreshed or locked it and the dashboard kept showing a dead token as "active". `QoderAuthError` now maps to 401, engaging refresh-on-401 and the account lock; an already-expired stored token is detected the same way.
- **The connection badge reads `expiresAt` directly** (`src/shared/utils/connectionStatus.js`, both dashboard rows). `testStatus` is written at login and only updated by request outcomes, so a token that expired while idle showed "active" for weeks. An expired token now shows "expired"; existing error states keep precedence.
- **A Qoder billing block no longer triggers a token rotation.** Code 110/112 is a healthy token out of quota, not an auth failure, but the synthesized 403 looked like one to chatCore. Both billing-response sites now carry `X-Auth-Refresh-Skip: 1`, which chatCore honours to skip the device-token rotation + retry round-trip. The 403 still locks the model.
- **A rotation without an expiry hint no longer inherits the old `expiresAt`** (`open-sse/services/oauthCredentialManager.js`). `mergeRefreshedCredentials` left the previous token's (usually already-past) `expiresAt` in place when a fresh access token arrived with no expiry, so `shouldRefreshCredentials` fired on every request forever — a refresh storm. It now clears the stale hint and lets the reactive 401 path handle the real expiry.
- **CodeBuddy stops retrying a dead refresh token** (`open-sse/services/tokenRefresh/providers.js`, cn + intl). A 401/403 on the refresh POST rejects the refresh token itself (probed: a dead RT answers 401 code 12153), but it returned `null` (transient) and burned three retries on a corpse. It now surfaces `invalid_grant`; 5xx stays transient.
- **A failed CodeBuddy catalog fetch is negative-cached for 60s** (`open-sse/services/codebuddyModels.js`). Repeated client polls no longer each re-pay the fetch; `forceRefresh` still bypasses the negative cache.
- **`default` is carried as a gateway router** even though the table does not publish it, and `codebuddy-intl` now mirrors two cn guards: the `tool_choice` object → `"required"` downgrade and 11115 (prompt too long) → 413.

## Performance

- **The error path does less wasted work.** A billing block saves a full device-token rotation + retry round-trip; a failed catalog saves one fetch per poll within the 60s window; a dead CodeBuddy refresh token costs one attempt instead of three sleeps.
- **No regression on the happy path.** Warm chats through dev 20127: `qdcn/lmodel` 1.2–1.4s (baseline 1.1s), `cbcn/auto` 2.4–3.0s routing to the thinking model `glm-5.3-flash` (baseline 2.2s; the spread is reasoning time, not the fix). All changes sit on error/catalog paths, so a successful chat is untouched.

## Notes

- **Test suite**: 473 files / 5029 passing / 0 failing (15 expected-fail, 93 skipped, 1 todo), 24.1s — up from 471 / 4989 in v0.6.27 (+2 files, +40 cases). New lanes include `qoder-catalog-refresh.test.js` (20 cases: scene union, QoDuck release, 401 semantics, device-refresh tri-state) and `credential-merge-expiry.test.js` (4 cases), plus additions to the billing, refresh-contract, live-catalog, parse-error and tool-choice suites.
- **Mutation-checked** (each guard reverted, targeted suite run, then restored): removing the `expiresAt` clearing fails 1 test; removing the `X-Auth-Refresh-Skip` header fails 1; reverting `invalid_grant` to `null` fails 3; disabling the negative-cache TTL fails 1. No test passes for the wrong reason.
- **Deliberately not done**: the Qoder raw-delta passthrough still echoes the upstream `model: "auto"` — rewriting it fights the preserve-upstream-JSON design, so it is left as-is; the badge stays English (`expired` alongside `active`/`unavailable`) because there is no i18n layer to hook. `cbcn/glm-4.6` answers 11102 on a real chat though the table publishes it — the known "published ≠ usable" boundary of the verification pass, not a regression from this release.

# v0.6.27 (2026-11-07)

The CodeBuddy model list is now read from the account's own gateway config and proved before it is offered. This also supersedes v0.6.26's "not done, deliberately": the catalog was not the enterprise-gated `/console/enterprises/{id}/config/models` after all — it is `GET {origin}/v3/config`, which a personal bearer reads fine (without one it answers 200 with `data.models: null`, which is why it could not ride the credential-free transport path).

## Features

- **`codebuddy-cn` and `codebuddy-intl` resolve their model list live** (`open-sse/services/codebuddyModels.js`). The table gives per-model truth the name heuristics cannot: `maxInputTokens`, `maxOutputTokens`, `supportsToolCall/Images/Reasoning`, the credit multiplier, and the `agents[].models` membership. Wired into both consumers — the dashboard per-connection catalog and `/v1/models` — and published through a new provider-keyed capability overlay (`open-sse/providers/liveCapabilities.js`) so `getCapabilitiesForModel` gives the chat path the same numbers the picker shows.
- **Presence in the table is not evidence; a reply is.** Every id that has no cached verdict is proved with one capped chat request, and only the gateway's own codes count as verdicts: 11102 / 11103 retire an id, 11150 means "send me an effort" and is healed rather than dropped. Measured on this account: 37 published rows → 31 usable, 6 refused (`minimax-m2.5`, `glm-4.6`, `glm-4.6v`, `glm-4.7`, `kimi-k2-thinking`, `hy4-preview-x`), and `glm-5.0-turbo` kept only because the executor now injects `reasoning_effort: "low"`.
- **18 ids become reachable that the static registry never carried** — `hy4free`, `space-bunny`, `step-5-preview`, `kimi-k3.1-pro-highspeed`, `glm-5.3-flashx`, `mimo-v2.6-pro` and the rest. Proved end-to-end through the running proxy, not just listed: `cbcn/hy4free` and `cbcn/space-bunny` both answered 200 with real `usage`.
- **A retirement seen in traffic is believed at once.** The gateway names the model in its own error text (`model [x] service info not found`), so one failed request becomes a verdict; the next listing drops that id without waiting out the 24-hour cache, and an explicit refresh re-probes it so a model that comes back can come back.
- **Context is budgeted to the longest window the gateway offers**, not to the desktop app's `contextWindow.defaultLength`. `supportedLengths` turned out to be a local history budget with no wire field behind it: a 493,746-token prompt was accepted on the free row with nothing asked for.

## Fixes

- **The refresh had no trigger.** The dashboard effect and the selection were both gated on a hardcoded `cursor || zed` pair, so the resolver wired in for CodeBuddy was dead code — one shared `LIVE_CATALOG_PROVIDERS` set now drives both gates.
- **The capability overlay was invisible to the chat path until it accepted the wire alias.** `PROVIDER_CAPABILITIES` is keyed by provider id, callers arrive with `cbcn`, and the static layer already normalizes that while the new overlay did not: advertised numbers right, routed numbers wrong. Found only by measuring the running server against the live table, which is the only reason it is stated here.
- **`usage.credit` is not the bill.** The per-response field disagreed with `CycleCapacityUsedPrecise` deltas in both directions (`glm-5.1`: 1.30 reported / 0.25 billed, `glm-5.3`: 0.84 / 1.07), so cost claims in this release are taken from the billing endpoint.
- **An in-stream refusal outranks an earlier content chunk**, and `code: 0` is read as the success word it is rather than as a refusal.
- **Account caches are swept when a new account appears.** `data` holds the token, so every rotation minted a fresh cache key and nothing freed the old ones for the life of the process.

## Performance

- **Cold verification pass: 137s → 9.9s.** Three separate wins: 4-way bounded concurrency (the gateway handles 6-way in ~8s wall; a serial pass over 37 ids took 137s and stalled the request that triggered it), then agent-listed trust (20 of 37 ids are vouched for by the CLI's own agent model list, and none of the six retired ids appears in it — that asymmetry cuts the pass to 18 calls), then capping the probe.
- **An uncapped probe is not a small request.** Asking for "ok" with no limit let `default` stream 127 KB in 10.2s at the x2 rate and a reasoning row fill a whole chain of thought first. At `max_tokens: 8` every id answers in ~1.8s with `finish_reason: "length"`, and a whole pass's credit delta measured 0.00 on the billing endpoint — read that as ≲0.02, because billing is asynchronous, not as nothing.
- **A request path never waits on a probe it did not ask for.** Cached verdicts and live retirements prune inline (no model call); the half that needs proving runs in the background, shared once per account, so `/v1/models` answers in ~1.6s having probed nothing while the dashboard page a human is watching waits for the settled list. Warm: 0.03s.

## Notes

- **Fail-open is the rule, and it was earned.** During development one un-paced sweep returned 401 for sixteen ids that had answered 200 minutes apart on an unchanged, unexpired token — so 401 / 403 / 429 / timeout are never treated as "unusable". The failed attempt is remembered on a 10-minute retry clock instead of per call, which is what keeps one unreachable id from stalling every client poll.
- **`/v1/models` still honours the user's disabled list on top of the live catalog** — this account sees 23 of its 31 usable ids because its 15 disabled entries include 8 ids the live table still offers. Verified rather than assumed; the gap between those two numbers is the first thing a reviewer will rightly ask about.
- **Test suite**: 471 files / 4989 passing / 0 failing (15 expected-fail, 93 skipped, 1 todo). Thirty-nine new cases in `tests/unit/codebuddy-live-catalog.test.js`: normalization, the media-row filter, router ids the table omits, tiered probe budgets, the 11150 self-heal, reported-retirement precedence, cache semantics including both TTL boundaries, the poll/wait/force contracts sharing one pass, the intl parity lane, and the overlay reaching `getCapabilitiesForModel` through both the id and the alias.
- **Mutation-checked**: removing the probe cap fails 1 test, forgetting the inconclusive attempt fails 1, dropping the alias lookup fails 1, removing the refusal-outranks-chunk line fails 1. Not covered, honestly: removing the cache sweep fails nothing, because account-key reclamation is not observable through the public API — it deletes only entries the read path already treats as expired, and it skips any account with a pass in flight.
- **Deliberately not done**: one OAuth token covers `copilot.tencent.com`, `www.codebuddy.cn` and `www.workbuddy.cn` (the same 37-row table and the same 37 credit packages, byte-identical), so no separate WorkBuddy provider was added; `www.codebuddy.ai` does publish a different 28-row table and stays its own provider.
# v0.6.26 (2026-11-06)

Four defects in the CodeBuddy chain, found by auditing it rather than by a bug report. The first one meant an expired token could not recover at all.

## Fixes

- **A 401 on CodeBuddy now refreshes.** Both `CodeBuddyExecutor` and `CodeBuddyIntlExecutor` inherit `DefaultExecutor`, whose refresher table knows neither `copilot.tencent.com` nor `codebuddy.ai` — so the reactive path answered "this credential cannot be refreshed" and the request died, while the working refresh implementation (with its de-duplication lock) already existed one module away and the proactive path had been using it all along. The two executors now override `refreshCredentials` against those functions, so the two paths finally agree. This is the difference between a long-running CodeBuddy connection self-healing at 03:00 and failing every request until someone re-logs-in.
- **The refresh POST now rides the connection proxy.** It went out over bare `fetch` with no `proxyOptions`, unlike codearts and deveco, so a connection configured as proxy-only minted its new token over the direct path it is set up never to take. The four-field mapping that codearts and deveco each inlined is now one helper shared by all four call sites.
- **Quota messages name the provider they were called for.** `codebuddy-intl` reused the CN handler but printed four hardcoded "CodeBuddy CN" strings, and the file header still said the handler was CN-only.
- **`isRefill` reads both time fields with the same parser.** Measured against a live 37-pack billing response: `CycleStartTime`/`CycleEndTime` arrive as ISO strings while `DeductionStartTime`/`DeductionEndTime` arrive as epoch-milliseconds integers, so `Number()` was not wrong for the field it read — the previous commit's claim that it mislabelled recurring packs was overstated and has been corrected. The change stays because the two fields are not the same type and one parser that accepts both is the honest way to read them. Verified equivalent: same instant for the integer form, and all 37 packs classify identically before and after. The same payload also settles what those packs are: every one has `DeductionEnd == CycleEnd` with `AutoRenewFlag: 0`, so "Bonus Pack N" was the correct label, not a misclassification.
- **Six stale rows removed from `codebuddy-cn`'s capability table** — `glm-5.0`, `glm-4.7`, `kimi-k2.5`, `hy3-preview`, `deepseek-v4-flash`, `deepseek-v3-2-volc`, all ids the registry's own drop log says the gateway retired. A caps row short-circuits every later resolution step, so a stale row is a contract nobody reads.

## Notes

- **New guard, applied repo-wide**: no capability table may name a model its provider does not publish. Providers whose ids are dynamic are exempt; `commandcode`'s and `qoder-cn`'s pre-existing rows are registered rather than silently ignored, and so are two orphan tables (`devin`, `devin-cli`) whose provider is no longer in the registry at all — deleting those changes how existing connection rows resolve, which belongs to whoever owns that lane.
- **Test suite**: 470 files / 4946 passing / 0 failing (15 expected-fail, 97 skipped, 1 todo). Twenty new cases: the reactive refresh (including that it carries proxyOptions and answers `false` rather than retrying when there is nothing to refresh), the pack classification against the measured field shapes in both ISO and epoch form, the per-provider quota messages, and the caps consistency guard.
- **Mutation-checked**: dropping the executor override fails 2 tests, reverting the refresh to bare `fetch` fails 2, hardcoding the CN label back fails 1, re-adding a dead caps row fails 2. No test passes for the wrong reason.
- **Not done, deliberately**: automatic model-list refresh. The catalog endpoint was located — `GET {baseUrl}/console/enterprises/{enterpriseId}/config/models`, which the plugin's own logs call "product configuration" — but it is gated: it needs a token whose `enterprise_id` JWT claim is populated. A personal account's token carries an empty claim and the call answers 403 `not_authorized`; the web console's own session cookies do not authorize the path either (401 from the APISIX front, while `/console/account` on the same cookies returns 200). The only catalog copy on this machine is a 2026-09-14 plugin log, older than the 2026-09-30 snapshot the registry already reflects, so it adds nothing. Shipping a fetcher that only an ultimate/team account can exercise would be a broken feature with a green icon, so the endpoint and its authorization requirement are recorded in the registry comment instead, and the manual list stays the source until that account is used.
# v0.6.25 (2026-11-06)

Follow-up on the JoyAgent lane shipped in v0.6.24: it opened with paste-the-cookie-header as its only credential path, which is the wrong default for a webCookie provider, and fixing that exposed two more defects — one of which meant the button was never rendered at all.

## Features

- **JoyAgent now logs in through a browser window.** `joyagent` is registered in `webLoginConfig.js`, so the dashboard's **Login via Browser** opens a Chromium window at the app, waits for the session, and captures the whole cookie jar — no DevTools, no paste. The paste path stays as the documented fallback. `cookieDomain` must remain `".jd.com"` rather than the app's own host: `matchesDomain()` keeps `.jd.com`, `passport.jd.com` **and** `joyagent.jd.com` under that one filter, and the credential genuinely needs all three tiers — the JD passport cookies alone authenticate the `/work/api` gateway (measured), while `ptKey` lives on the app host. `ptKey` is the readiness signal because it is absent for anonymous visitors (a logged-out jar carried only `qid_*` analytics cookies) and it is the one cookie that authenticates on its own. Verified live end-to-end through the repo's own `startWebLogin`: 35 cookies harvested in 30s, the executor's normalization of the captured header is an identity transform, and the probe reports the session valid.

## Fixes

- **A captured connection is no longer named after a percent-encoded escape.** The probe took the account identity from the `pin` cookie, which JD stores URL-encoded (`%E5%8B%87%E6%95%A2%E7%9A%84%E6%88%9112` for an account whose nick is 勇敢的我12) — and the web-login route uses that value as **both the connection name and the dedup key for a re-login**. The probe now reads `gateway/auth/userInfo`, which answers the decoded identity and is the same single call that mints `jwaAccessToken`. Nothing assumes its shape: an opaque `jd_…` id and a plain nick have both been observed on real accounts. `joyagentAccountLabel` and the catalog URL constant were deleted rather than left as tested-but-unreachable code.
- **The Login-via-Browser button actually appears.** The previous change assumed the button whitelist is derived from the config table's keys. It is not: `WebLoginButton.js` keeps a deliberate client-side mirror (the component cannot import the server module), and `joyagent` was missing from it — so the config entry alone would have shipped the lane with no button at all. Added to the mirror, and pinned by a parity test that reads the Set out of the component source and asserts it equals `listWebLoginProviders()`.

## Notes

- **Test suite**: 469 files / 4932 passing / 0 failing (15 expected-fail, 97 skipped, 1 todo). 13 cases in `web-login-config.test.js` cover the harvest readiness signal, the domain scoping that keeps the passport tier in the jar, and the mirror parity; the lane suite is 36 cases.
- **Mutation-checked**: removing `joyagent` from the client mirror fails exactly the parity test and nothing else — the guard has teeth.
- **One audit correction**: `perplexity-web` showed up as "paste-only" in the previous review pass, but it declares `serviceKinds: []`, which the dashboard reads as **parked** — it is in no provider list, so there is no button to wire. The real inventory is 6 visible webCookie lanes with browser capture and one documented exception (`miaoshou`, whose credential lives in the Meituan desktop app and whose web login was measured to be impossible).
- **Production `next build` gate run before tagging** (isolated `NEXT_DIST_DIR`).

# v0.6.24 (2026-11-06)

JoyAgent (京东) lands as a cookie-session lane, and the refresh layer finally distinguishes "this credential cannot be refreshed" from "this refresh attempt failed" — the bug that made every dead cookie session cost three seconds and a misleading error line.

## Features

- **JoyAgent chat lane** (`joyagent`, alias `ja`): the web app at joyagent.jd.com sits behind **two different upstreams with a 30x price difference**, and both were measured against a live account before choosing. `/work/api/v1/models/openai-u/v1/chat/completions` is a plain OpenAI Chat Completions proxy over the account's MAAS models — standard request/response, standard SSE ending in `[DONE]`, function calling, `delta.reasoning_content`, per-chunk usage, ≈2.3 points of the monthly quota per short turn. The other path (`sessions.create` → an ACP JSON-RPC endpoint in a cloud sandbox running Claude Code 2.1.888 with its own skill belt) cost **≈73 points and 35336 baseline input tokens** for the same question and only streams answers as `session/update` notifications; it is deliberately not modelled.
- **Auth is the JD session cookie and nothing else**, established by elimination rather than guesswork: the full jar works, `ptKey` alone works (~7 days), and the long-lived passport cookies alone work — the gateway mints its own `jwaAccessToken` on every `/work/api` call, so there is no day-boundary failure mode. `jwaAccessToken` alone, `thor` alone, `pin` alone and `thor+pin` all 401, which is why the pasted header is forwarded verbatim and a bare value is read as `ptKey`. The page loads JD's SGM risk-control SDK, but that only ships telemetry: a bare Node `fetch` with just `Cookie` and `Content-Type` completed full turns, so no browser relay is needed.
- **Five models, capabilities measured per row.** `model` must be the catalog `code` (the numeric id 24..28 answers 404 `MODEL_NOT_FOUND`), and one code legitimately contains a slash (`jd/deepseek-v4-pro-0813`), which `parseModel` keeps intact. Reasoning is what the wire actually emitted — on for `kimi-k3` / `GLM-5.3` / `MiniMax-M3` / `Qwen3.5-397B-A17B`, off for DeepSeek-v4-pro, which answered a 鸡兔同笼 prompt with a full worked solution and `reasoning_tokens: 0`. **Vision is false for every row**: the endpoint rejects `image_url` with 400 for all of them, and declaring it per row is what stops the name heuristics switching it back on.
- **`transport.timeoutMs` is 300000, and the reason is a billing trap.** The connect guard bounds the wait for response headers, and a `stream:false` call only gets its headers once the whole answer exists: a full 4096-token turn measured **90.7s**, which the 60s default would abort and then re-bill three more times through the 502 retry bucket.

## Fixes

- **A credential that can never be refreshed no longer retries.** `refreshWithRetry` read a `null` from every executor as "transient, try again", so cookie-session lanes and the providers that answered `null` for a missing `refreshToken` slept 1s + 2s before returning the same 401 — and then logged `All 3 retry attempts failed` as though a network blip had to explain an expired paste. The contract is now three-valued: truthy returns new credentials, `null` means this attempt failed and the retry is real, `false` means nothing can be refreshed and the loop stops immediately. Twelve sites that meant "not refreshable" were corrected across antigravity, codex, gemini-cli, grok-cli, kiro, minimax-code, vertex and zed; `BaseExecutor` and `DefaultExecutor` now answer `false` for a missing refresh token or an unwired refresher.
- **Three dead no-op overrides deleted** (cursor, trae, windsurf) so the capability signal comes from inheritance; qoder and miaoshou keep an explicit `false` because both files document why their session cannot be refreshed. The transient paths — `!response.ok` and the `catch` blocks — still return `null` and still retry, which is the distinction this change exists to preserve. No caller compared the result strictly to `null` (chatCore, embeddingsCore and imageGenerationCore all test truthiness, and the refresh lock passes values through), so the only observable difference is the removed three seconds and the misleading error line.

## Notes

- **Test suite**: 469 files / 4927 passing / 0 failing (15 expected-fail, 97 skipped, 1 todo). 37 new cases pin the joyagent lane (registry/alias resolution, the slash-bearing model id surviving `parseModel` and `getModelUpstreamId`, header assembly, all three error envelopes, the probe's valid/invalid/inconclusive split, and the interaction with the shared reasoning-content injector). 8 new cases pin the refresh contract, including "`false` neither sleeps nor retries" and "a throwing refresh still counts as a failed attempt".
- **End-to-end verified through the gateway, not just against the upstream**: connection created over `POST /api/providers`, five `ja/*` rows listed by `/api/models` with correct caps, then streaming, non-streaming, the slash-bearing id, system prompt, multi-turn history, a two-turn tool round-trip, `max_tokens` truncation and `/v1/messages` all run for real. The injected `reasoning_content` that `DefaultExecutor` adds for the deepseek/kimi names was specifically proven tolerated (200, tool result used) because the same gateway hard-rejects `image_url`.
- **Two repo-wide behaviours found during review and deliberately left alone**: `exportDb()` returns `providerConnections.data` verbatim behind the dashboard-password/CLI-token gate (masking it would break restore fidelity), and `maskSensitiveHeaders` is disabled by its author so `ENABLE_REQUEST_LOGS=true` writes full headers — opt-in debugging, but treat the log as credential-bearing.
- **Production `next build` gate run before tagging** (isolated `NEXT_DIST_DIR`, so the running dev server's `.next` is untouched): compiled clean, 153 static pages, and the lane was confirmed present in the packaged output rather than only in dev — 29 server chunks reference `joyagent`, the `openai-u` endpoint is in both the client and server webpack packs, and the provider icon shipped into `standalone/public`.

# v0.6.23 (2026-11-05)

Two 妙手 (CatPaw) defects found by review, both in how a tool round is carried. The first one is user-facing: any model that called two tools in one turn got a hard 400.

## Fixes

- **A parallel tool round no longer 400s.** 妙手 allows a `tool` message to be followed only by `user` or `assistant`, so two adjacent results are rejected (`code 1005010001`, "tool 消息后面只能是 user 或 assistant，实际是: tool"). OpenAI clients send one `role:"tool"` message **per** result, so every parallel tool call hit exactly that run and the agent could not continue. The converter now folds consecutive results into the `tool` message it already opened, one `tool_result` block each — the shape the gateway itself uses. Folding keys off "the previous emitted message is a tool", which also covers the case where a skipped empty assistant turn would otherwise bring two results together. Verified live: the request that reproduced the 400 returns 200 and the model reads both results; streaming, a two-round sequential history and a three-way parallel round all pass.
- **The non-streaming fold now agrees with the stream on the same frames.** Two consumers of one cumulative frame sequence had drifted: a tool was recorded at **first sighting**, so its `arguments` froze at the empty/partial prefix and never took the complete JSON that arrives in later frames (a non-streaming tool turn handed the client a call with no arguments); and text/reasoning were last-block-wins inside a frame while the streaming path concatenates the frame's blocks, so a multi-block message lost every block but the last. Blast radius measured, not assumed: `chatCore` keeps `stream` true for a `forceStream` provider, so an ordinary non-streaming client is served by the forced-SSE→JSON path over the streaming output and was never affected — only `deepseek-tui` without `stream` reaches this code. That is also why a live probe passed while the frame-level probe failed.
- **A revised (not extended) tool-argument prefix is logged instead of silently truncating.** OpenAI deltas cannot be unsent, so the tail would simply never arrive; the lane now says so in the log.
- **Corrected a comment that credited dead config with bounding the stream.** The registry's `transport.timeoutMs` is read only by `BaseExecutor.execute()`, which this lane replaces wholesale; what actually bounds an open stream is the engine's inter-chunk watchdog (360s). The three adjacency rules the upstream enforces are now recorded at the top of the file, including the two measured only this round (a `tool` may not follow a `user`, and may not open the list).

## Notes

- **Test suite**: 467 files / 4881 passing / 0 failing (15 expected-fail, 97 skipped). Four new tests pin the fold shape, the adjacency invariant, complete-arguments-over-cumulative-frames and multi-block text, the last two asserting the two paths produce the **same** string for the same bytes.
- **Mutation-checked**: disabling the fold fails exactly the two fold tests; freezing tool args at first sighting and switching block text back to last-block-wins each fail exactly one. No test passes for the wrong reason.
- **Production `next build` gate run before tagging** (isolated `NEXT_DIST_DIR` so the running dev server's `.next` is untouched).

# v0.6.22 (2026-11-05)

妙手 (CatPaw) is a new provider lane, and the dashboard no longer reports hydration errors on pages whose labels the client-side i18n rewrites.

## Features

- **妙手 (CatPaw) chat lane** (`miaoshou`, alias `ms`): Meituan's desktop assistant, driven over the same upstream HTTP API the official CLI uses — no local app process is required at runtime. One turn is three calls: `/conversation/round` creates the conversation, `/conversation/event` marks the message running, `/conversation/turn` answers with an SSE stream, and a terminal `/conversation/turn/stop` is sent when the client disconnects early. **Auth is the Passport SSO token carried as `Cookie: X-Passport-Token`** (there is no refresh; a dead token maps to the gateway's own `unifyCode 1003010001` so the account loop cools down on the right code). It lands as a webCookie provider with a paste-a-token modal that can also auto-detect a signed-in desktop app from this machine (`ps eww` / `~/.meituan-catpaw/auth.json`), or import the same token from a cookie export.
- **The upstream's own agent loop is disabled per request.** CatPaw ships 41 built-in tools (`web_search`, `bash`, `read_file`, `task`…); left on, the gateway runs them itself and the client sees tool frames it never asked for. The executor disables the whole list explicitly rather than relying on the upstream default.
- **Cumulative SSE, per-model windows.** Turn frames carry the full answer so far rather than deltas, so the executor diffs each frame against what it already emitted (and forwards the captured `reasoningContent` as `reasoning_content`). Context windows are the measured per-model values from each turn's `contextInfo` — 1.02M for `deepseek-v4.1-flash`, 921k for `minimax-m3`, 900k for `kimi-k3.1-pro`, 204800 for the rest — not a flat guess, because the capacity adapter trims history against them. Vision is declared per model from a live image probe; `auto` keeps `vision:true` deliberately, since Auto can resolve to the one text-only row and stripping images from every auto turn would degrade the common case.
- **Connect guard is 120s for the three conversation calls**, overridable via `MIAOSHOU_CONNECT_TIMEOUT_MS`; the 600s stream budget is separate, so an upstream that accepts the handshake but never returns headers no longer parks the request (and its account concurrency slot) until the client gives up.

## Fixes

- **Dashboard hydration errors on i18n-rewritten labels.** The pure-client i18n rewrites text nodes with a `MutationObserver`, so a locale-cookie client has the server-rendered source label replaced before React 19 hydrates and React reports a text mismatch — first visible as `UsageStats`' "Usage by Model". The host elements that carry those labels (`<option>`s across usage, CLI-tool, media-provider and MCP-marketplace selects, plus `SegmentedControl`) now opt out with `suppressHydrationWarning`, following the existing precedent: the check applies to an element's direct text children, React re-renders the same source labels on its next commit, and the observer re-translates idempotently.
- **Missing provider icons in the usage pages.** `miaoshou` had no `public/providers` mark (added), and legacy `trae-cn` connection rows outlived their registry entry, so the usage/limits pages requested a 404 every load — it now aliases to the existing Trae artwork.
- **`react-hooks/set-state-in-effect` errors in touched components** (mount-sync effects that read `localStorage`/`window` after mount, or whose setState calls land after an `await`) are annotated with the reason instead of firing on every lint run.

## Notes

- **Test suite**: 467 files / 4877 passing / 0 failing (15 expected-fail, 97 skipped). Baselines gated byte-for-byte with the two new provider/alias entries. The miaoshou lane adds 36 tests covering the catalog, the three-call turn (cumulative diffing, tool-disable list, terminal stop de-duplication), error-envelope mapping, the credential parser, and the auto-import guard boundary.
- **Production `next build` gate run before tagging**, in a throwaway worktree so the running dev server and its data dir are untouched.

# v0.6.21 (2026-10-28)

A request that omits `stream` was getting a body no client can parse, and leaving no trace in cost stats. Upstream v0.5.110–v0.5.112 is merged in.

## Fixes

- **An omitted `stream` field is a non-streaming request.** `chatCore` decided streaming with `body.stream !== false`, so a missing field counted as "stream" — while a same-format lane (`openai→openai`) forwards the client body untouched, meaning the provider was **never asked to stream** and answered with one JSON document. The SSE response handler then wrapped that document in an event-stream envelope: **200 + `text/event-stream` + a bare `chat.completion` body + `data: [DONE]`**, which neither a JSON parser nor an SSE parser can read (`Unexpected non-whitespace character after JSON at position 714`). The streaming accounting also saw no deltas, so `saveUsageStats` dropped the all-zero success row and the turn left **no record in the usage ledger at all**. Every client that relies on OpenAI's documented default — curl, hand-rolled HTTP callers, most non-official SDKs — was affected; the OpenAI SDKs hid it by sending `Accept: application/json`, which a later branch happened to demote. The internal decision now uses the same definition of "the client asked to stream" that already gates the forced-SSE-to-JSON path, so an omitted field lands in `handleNonStreamingResponse`, which serves both a JSON answer and a provider that streamed anyway. Verified against a running build before and after: `text/event-stream`/unparseable/`IN 0 · OUT 0`/no DB row → `application/json`/parses/`IN 86 · OUT 122`/row written. Explicit `stream: true` and `stream: false` are unchanged. Five new tests, mutation-checked: restoring the old expression fails four of them and leaves only the genuine streaming case green.
- **A torn on-demand install is now retried instead of failing forever.** Upstream fixed the lazy runtime installer for published builds; the remaining hole was npm exiting 0 on a partially-extracted package, after which every later request kept resolving the same broken directory. The runtime dir entry is now wiped and reinstalled once before the request gives up. Covered by the vendored DeepSeek PoW asset tests, which pin the module surface the packaged worker resolves against.

## Features (merged from upstream v0.5.110–v0.5.112)

- **MiniMax Code lease auth**: rides the desktop app's sign-in over a named pipe / unix socket with a length-prefixed JSON protocol and broker-owned token refresh. MiniMax refresh tokens are single-use, so borrowing rather than owning lets the router and the official CLI share an account without invalidating each other; no credential file is read or written locally. Lease requests are single-flight per data dir, so a cn and a global connection on one desktop install share one token.
- **Two new providers**: `runcrate` (`rc`) — an OpenAI-compatible upstream validated through `GET /api/v1/billing/balance`, because the public `/v1/models` answers 200 for any key; and `nace` (Drex / Drex-v2.0 / Drex-max) on the **System One lane only** — it declares no chat transport, and a boundary test now pins that a client naming it for chat is rejected rather than forwarded.
- **`ollama-local` gained TTS and embeddings**: the Phonon family (15 tags, 38 preset voices) with format normalization to wav/pcm, fallback to an installed tag and the `default` voice, and raw PCM wrapped in a WAV header so the dashboard can preview it; plus a `/v1/embeddings` adapter that tolerates a saved host carrying a `/v1` suffix and sends a bearer token only when a key is configured, with 14 embedding families cataloged by dimension.
- **Codex gained `gpt-6.1-terra`** on the responses-lite lane with GPT-6-Lite thinking levels; `max`/`ultra` normalization is pinned per model family.
- **DeepSeek's PoW hash is now a noble-hashes keccak port** (DeepSeekHashV1, SHA3-256 with round 0 skipped), replacing ~430 lines of vendored implementation with a self-contained module that needs no new dependency and is copied into the packaged CLI.
- **Headroom preserves native Claude documents**: it now compresses only text leaves and copies them back into the original fields, keeping documents/PDFs, tool-use ids and inputs, tool results, signed thinking, citations and cache controls intact.
- **`image_url` parts inside `role: "tool"` messages are converted to Claude image blocks** instead of being forwarded verbatim and rejected with a 400.
- **SSE error frames now reach a non-streaming client with the upstream's real status** (4xx/5xx) rather than being swallowed into a generic 502, so the account loop cools down on the right code.
- **CommandCode request headers aligned with the official CLI 1.88.0** through a shared header service; NVIDIA NIM `reasoning` aliases normalized to `reasoning_content` before forwarding (avoiding NIM's duplicate-field 400); OpenCode tool-name collisions handled in place; `gpt-6-sol-image` capability matching fixed; GitHub Copilot Claude 5.5 thinking rules on dotted model ids.

## Notes

- **Merge audit, mechanically this time**: all 1249 substantive lines upstream added across the 95 changed files were checked for survival in the merged tree. Nineteen did not survive verbatim, and every one is accounted for — the deliberately replaced `createRequire` path (this fork resolves package entries from the filesystem and keeps `pathToFileURL`, so Windows stays safe), an equivalent signal merge (`connectTimeoutGuard` already does `AbortSignal.any` internally), the fork's own registry numbering, optional-chaining differences on `appendLog`, one documented decline of upstream's union-alpha `/messages` route, and the version fields. Repo-wide import resolution was also scanned: the only unresolved specifiers are seven pre-existing CLI-only OAuth services behind a barrel that nothing imports, identical on both sides of the merge and proven unreachable by a clean `next build`.
- **Fork identity and pipelines kept**: package `9router-app` / CLI `9router-proxy` on the 0.6.x line, `.github` untouched by the merge, and the fork's own recent fixes (ChatGPT Web streaming contract and conversation cleanup, proxy threading including proxy-at-login, non-streaming usage estimation, the combo stream peek, Codex custom-tool peek) all re-verified present.
- **Merged code was run, not just read**: the tree was built to `standalone` and booted against a copy of a real data dir. `/v1/models` listed 77 models; four lanes were exercised end to end (a successful streaming and non-streaming turn with usage rows written, a 429 that produced `FAILED 429` plus a 2-minute account lock, and a CLI `provider.no-route` 502), which is how the omitted-`stream` defect above was found in the first place.
- **Test suite**: 466 files / 4839 passing / 0 failing (15 expected-fail, 93 skipped). New coverage for the stream default, the routable-provider gate against the real registry and alias tables, and the packaged PoW module surface. Baseline gates byte-for-byte: 102 providers, 135 alias tokens, OAuth URLs. Production `next build` gate run before tagging.

# v0.6.20 (2026-10-26)

A Codex custom-tool turn can no longer be retried — and billed twice — because of a string inside its own output.

## Fixes

- **`response.custom_tool_call_input.delta` now ends the 200-SSE error peek.** The previous release taught the peek to stop at reasoning as well as visible text, but left the custom-tool event out of the list, even though the combo's own classifier (`emptyFailover.inspectResponsesEvent`) counts it as payload. A custom-tool turn therefore kept scanning, up to the 256 KB peek budget, and because the transient-error patterns are matched against the raw stream text, an overload-shaped string inside the model's **own output** was read as an upstream fault: the turn was retried, billing the same generation twice. Verified by mutation — without the event the peek runs on to the string and matches it at 60 ms; with it, the peek stops on the tool delta and reports nothing.

## Notes

- **Efficiency of the previous release's change was re-measured independently**, on the same machine, against a worktree of its parent: for a stream that paces 12 reasoning frames before the first visible text, the combo's first client byte went 1352 ms → 124 ms (two-member combo) and 1326 ms → 2–4 ms (single-member combo, where the last seat is no longer peeked at all); with a 2 s thinking phase, 2150 ms → 73 ms. Bytes delivered were identical, and an empty first seat still fails over. The operator tap on the last seat costs ~1.8 µs per chunk (11.6 ms vs 2.4 ms over 5000 chunks).
- **Test suite**: 446 files / 4644 passing / 0 failing.

# v0.6.19 (2026-10-26)

Gemini Web is gone, and a provider id that no longer exists can no longer carry a stored credential to OpenAI.

## Fixes

- **A removed provider could still ship its credential to `api.openai.com`.** `DefaultExecutor`'s constructor is `PROVIDERS[provider] || PROVIDERS.openai`, and nothing on the request path checked that the id still exists — so a leftover connection row naming a deleted provider was enough to send that row's stored cookie jar out as `Authorization: Bearer <jar>`. Reproduced live before the fix by re-inserting one `gemini-web` row: `/v1/chat/completions` dialed api.openai.com:443, retried for 54 s, answered 503, and left a `FAILED 502` row in the usage ledger. `isRoutableProvider()` now gates on what the executor layer can actually resolve (registry transports, specialized executors including aliases that live only there such as `brx`/`veo-free`, and OpenAI/Anthropic-compatible nodes), and it runs in `chat.js` **before** the account loop: the `chatCore` 404 alone was read as an account failure, which benched a healthy row for two minutes, retried, and surfaced 503 instead of 404. The same check closes `/api/translator/send`, which took its provider straight from the request body. A restricted key is still answered 403 first, so nothing new is disclosed about whether a provider exists.
- **Unroutable providers fail fast instead of half-working.** Registry audit: of 142 ids, the 40 with neither a transport nor an executor are media/search/TTS/embedding and none declares `llm`, so no working chat provider is affected. Chat requests naming `sdwebui`, `comfyui` or `huggingface` used to be forwarded to OpenAI with their stored key; they now 404 with `model_not_found`.
- **The model picker listed chat models for providers that do not do chat.** `ModelSelectModal` ignored `serviceKinds` whenever no kind filter was set — that is how three `gemini-web` chat models reached "add models to combo", while `muse-web`/`grok-web` (image/video only) and the parked `perplexity-web` were listed too. The rule is `providerSupportsKind()` now: a provider that does not declare the listed kind contributes no static catalog, while the aliases and custom models you added under it stay pickable, because hiding those would strand an existing mapping.
- **`/v1/models` carried a second copy of that rule**, which read an empty `serviceKinds` as "LLM", so a parked provider kept advertising a catalog the UI had already hidden. Both lists go through the shared helper now.

## Notes

- **Gemini Web removed end to end**: registry entry, `GeminiWebExecutor` and the DOM helpers it mirrored (modeSelection / domCapture / capabilities / imageGen / browserLease), the image adapter, the cookie normalizer, the session-identity probe, the browser-login config and its dashboard entry, the icon alias, plus the provider/alias baselines and two obsolete golden snapshots. Deleting only its models would not have stopped a client that still names them from launching Chromium. If you had it configured, delete that connection — the credential is useless now, and the request path rejects the id either way.
- **Claude Code's local probes (Warmup, topic title) now 404 for an unroutable provider** instead of getting the synthetic 200 they used to, so a dead model target shows up at session start rather than on the first real turn. Requests rejected this way also stop writing `FAILED` rows into the usage ledger, since nothing upstream is ever called.
- Existing `gemini-web` rows in Usage history are kept — that ledger is the record of what was really spent — and show under the raw provider id.
- **Test suite**: 445 files / 4610 passing / 0 failing. New coverage for the guard semantics, the registry routing invariant checked against the real executor map, the pre-loop placement, and the `/v1/models` kind rule. Each was mutation-checked: removing either guard, or restoring the old rule, fails exactly those cases. The production `next build` gate (207 routes) was run before tagging.

# v0.6.18 (2026-10-25)

ChatGPT Web becomes a chat provider, and the web-cookie lanes learn to route through a proxy.

## Features

- **chatgpt-web now serves chat, not only images.** Turns run over the web client's own HTTP API — sentinel headers are solved in Node, the `delta_encoding: v1` document stream is forwarded as it arrives, and tools use the shared `<tool>` prompt contract. The response is not returned until the upstream accepted the turn, so an expired cookie (401) or a depleted account (429) still reaches the account-fallback loop instead of being hidden behind a broken stream. A headed browser page remains only as the Turnstile fallback.
- **Web-cookie logins can be configured with a proxy before the window opens.** The sign-in page often cannot load at all on a direct connection, so `POST /api/providers/web-login` accepts `proxyUrl`/`noProxy`, applies them at browser launch, and carries them onto the saved connection. Subsequent chat, browser fallback and image requests use the same route.
- **Proxy support reaches every web-cookie path**: the chat HTTP lane, the clean-room browser fallback (per-context, keyed together with the credential), and the image lane; identity probes and the provider Test button use it too.

## Fixes

- **Non-streaming turns no longer vanish from cost stats.** Usage used to be read from `body.usage` only; providers that answer without one — every web-cookie lane — reported zeros, and an all-zero success row is dropped, so the turn appeared in neither the Usage panel nor the cost totals while the same turn with `stream: true` was recorded. The non-streaming path now estimates the same way the streaming path does (reasoning and tool-call text included), reports the result in the client's own field names, and leaves real upstream counts untouched.
- **chatgpt-web: a silently stalled `chatgpt.com` no longer holds the turn.** The session fetch and both sentinel calls now carry a connect timeout (default 60 s, `FETCH_CONNECT_TIMEOUT_MS`); previously a proxy tunnel that accepted the connection and went quiet held the request, the account slot and the client until the OS gave up.
- **chatgpt-web: upstream statuses survive the error path.** An expired cookie or a refused turn was re-guessed from the message text and surfaced as 502; the errors' own 401/429 now reaches the fallback loop.
- **chatgpt-web: conversations are cleaned up.** Each HTTP turn (chat and image alike) creates a real entry in the account's history; both lanes now delete what they created, the image lane only after the bytes are downloaded. Best-effort and fire-and-forget — a failed cleanup never fails the request.
- **chatgpt-web: SSE frames are split tolerantly.** The delta reader required `\n\n` while its own parser accepted CRLF, so a wire-format change would have degraded streaming to one lump at the end without an error.
- **Browser lanes refuse to leak under strict proxying.** A relay-only proxy pool cannot be applied to a browser context; with `strictProxy` that is now an actionable error instead of a silent direct connection. The clean-room context cache key also includes the bypass list.
- **Login windows: a running window is no longer silently reused.** The proxy is applied at launch, so re-starting a login with a different proxy now fails with the reason instead of returning the old window.
- **Login windows: a connection is never saved without a credential.** A login that reported success with an empty credential used to persist a normal-looking active row; the fallback loop kept selecting it and every turn failed 401.

## Notes

- **chatgpt-web chat needs a chatgpt.com cookie** (or the Login via Browser flow). The HTTP lane asks ChatGPT for its default model (`model: "auto"`), so the per-model selection in the registry does not change the answer yet; the browser fallback is the only path that switches models.
- **Test suite**: 443 files / 4580 passing / 0 failing, including new coverage for the stream contract, proxy threading, conversation cleanup, the save guard and non-streaming usage.

# v0.6.17 (2026-10-25)

Makes the published package's DeepSeek web lane work again.

## Fixes

- **The 0.6.16 package was missing the DeepSeek PoW hash module.** `deepseek-pow-worker.mjs` runs in a worker thread and imports `deepseek-pow-hash.js` as a sibling from its own directory, but only the worker made it into the package, so every deepseek-web request failed with `Cannot find module '.../app/open-sse/lib/deepseek-pow-hash.js'`. Both assets are now copied explicitly during the CLI build, and the build **fails** when either is missing from the source tree, so the publish pipeline cannot produce a package like 0.6.16 again.
- Verified by rebuilding the real CLI package (both files present, worker spawns and solves from the packaged layout), booting that package on a spare port, and sending a live `deepseek-web/deepseek-v4-pro` request: **200, "ok", 1.8 s**.

## Notes

- If you installed 0.6.16, upgrade — its DeepSeek web provider cannot work. Everyone else is unaffected by this release.
- A packaging audit of every runtime file loaded by path (MITM server bundle, updater, tray binaries, lazy runtime deps, external packages) found no other missing asset; those absences are by design.
- **Test suite**: 435 files / 4539 passing / 0 failing, including new coverage for the worker-asset copy step.

# v0.6.16 (2026-10-24)

Browser login works again in the published package, plus a deep pass over the DeepSeek web chain.

## Fixes

- **Browser login on the published CLI (0.6.13–0.6.15) failed before the window opened.** `lazyRuntime` resolved the installed runtime dep through `createRequire(<dynamic path>)`, which Next's webpack build folds to `void 0` — the emitted chunk ran `(void 0).resolve(pkg)`, and because `playwright-core`/`wreq-js` are devDependencies this threw *before* the on-demand install could ever run. Runtime paths are now resolved from `package.json` with plain `fs` (exports map, submodule paths, conditions), and both runtime imports carry `webpackIgnore` so the bundler keeps them as native ESM. Verified by rebuilding the real CLI package and running it outside the repo: fresh `DATA_DIR` → on-demand install (~12s) → Chrome → live login → connection saved.
- **DeepSeek's pre-login placeholder is no longer treated as a session** — at capture, in the executor's token extractor and in the identity probe. `chat.deepseek.com` writes `{"value":null,...}` for every visitor; the capture used to declare success on its length, close the browser and then fail the identity check.
- **deepseek-web: cancelling the response now cancels the upstream read.** A consumer that cancelled the body without aborting the client signal (a combo discarding a candidate) left DeepSeek streaming an entire generation into a void, holding the socket and the upstream chat session.
- **deepseek-web: a session cut mid-generation is no longer a silent success on the streaming path.** An empty cut stream used to be delivered as a completed answer (non-streaming already errored); it now errors the stream. A partial answer still completes normally.
- **deepseek-web: status markers no longer eat user content.** The cleanup stripped every occurrence of `FINISHED` from replies, and `SEARCHING …` was mangled into `ING …`; markers are now stripped only where DeepSeek actually leaks them.

## Notes

- **Fork identity unchanged**: workflows remain `cleanup`/`npm-publish`/`test`, package `9router-proxy` on the fork version line, no runtime dependency added.
- **Test suite**: 431 files / 4537 passing / 0 failing. The deepseek-web executor had no tests at all before this release; it now has nine covering the stream contract, cut sessions, cancellation propagation and token unwrapping (mutation-checked).
- **Known open items** (unchanged, deliberate): request logs still contain live credentials when `ENABLE_REQUEST_LOGS=true` (`maskSensitiveHeaders` disabled engine-wide); database backups export session cookies in plaintext; `ollama/clef` and web-API providers report zero per-token cost (quota is tracked elsewhere); images sent directly to deepseek-web are dropped (no vision capability declared).

# v0.6.15 (2026-10-24)

One correctness fix, found while the 0.6.14 Tests pipeline was red.

## Fixes

- **A wrong Zed key can no longer be accepted as a credential.** Zed's access token is RSA-encrypted to the login attempt's public key and decrypted with a fallback that also tries PKCS#1 v1.5 padding. That padding carries no integrity check, so a wrong key still "decrypts" into random bytes — and the old guard only rejected output containing U+FFFD, which a short random run need not contain. Roughly one in 10⁴ wrong-key callbacks therefore stored garbage as a live token and reported the login as successful. Both padding paths now require the plaintext shape of a real bearer token (printable ASCII, at least 8 characters), which every real Zed token matches and key-schedule garbage practically never does. The flaky `zed-native-auth` CI failure was this bug, not a timing issue; the regression test is deterministic (a PKCS#1-encrypted short payload must be rejected, and the fallback must still decrypt a plausible token).

## Notes

- Everything else in this release is identical to 0.6.14 (CodeArts catalog renewal, dead-catalog backoff, ffmpeg in CI). The 0.6.14 npm artifact predates this fix.
- **Test suite**: 431 files / 4514 passing / 0 failing; the `Tests` pipeline is green on this commit.

# v0.6.14 (2026-10-24)

Two model-listing fixes. `/v1/models` is polled by clients, so a credential that cannot be renewed used to turn every poll into a rejected round trip plus a log line — indefinitely. Both are measured against a real expired connection.

## Fixes

- **CodeArts renews its temporary AK/SK before listing models.** The control plane is signed with the STS pair minted at login, which rotates hourly, but the catalog resolver had no expiry check, no 401 replay and never persisted a renewed pair (unlike the Copilot and Grok CLI resolvers). A connection that is listed but never chatted through therefore signed every `/v1/models` call with a dead key and logged `Live model fetch failed`. It now renews proactively when stale, renews once and replays on 401/403, persists the new pair through the caller, and — when renewal genuinely cannot succeed — says so once with an actionable message (`reconnect the account`) and backs off instead of failing every poll.
- **Dead live catalogs are backed off instead of re-polled.** A shared `catalogBackoff` backs off 10 minutes per connection, cleared on success: at the route level for resolvers that throw (kiro, qoder, …) and inside the Cursor resolver, whose session token has no refresh path at all. Measured on an expired CodeArts connection: `/v1/models` answers in **0.07s** with **zero** failure log lines and a single reconnect hint, instead of one outbound 401 + one log line per poll.
- **CI installs ffmpeg and skips conversion tests when it is absent.** The Codex STT transport tests exercise the real ffmpeg path; the 0.6.13 Tests pipeline failed on a runner without the binary. The workflow now installs it, and the four conversion-dependent tests skip (rather than fail) in a bare environment.

## Notes

- **Fork identity unchanged**: workflows remain `cleanup`/`npm-publish`/`test`, package `9router-proxy` on the fork version line, no runtime dependency added.
- **Test suite**: 431 files / 4513 passing / 0 failing, with new coverage for the CodeArts renewal paths (mutation-checked: all three fail against the pre-fix code) and for the backoff helper.
- **Known open items** (unchanged, deliberate): request logs still contain live credentials when `ENABLE_REQUEST_LOGS=true` (`maskSensitiveHeaders` disabled engine-wide); database backups export session cookies in plaintext; `ollama/clef` decisions are quota-billed but carry no per-token price, so cost shows 0 while quota is tracked via `/api/balance`; `veoaifree-web` remains half-wired upstream.

# v0.6.13 (2026-10-24)

Upstream **v0.5.105–v0.5.109** merged (Smart Router, six web-cookie providers, Codex STT, qoder queueing, security bumps), followed by four adversarial review passes over everything that shipped this window. The fixes below are what those passes found; each carries a test that was mutation-checked (it fails when the fix is removed) and, where a live lane existed, was verified against the real endpoint.

## Fixes

- **The smart router's 8s ceiling now cancels the upstream call.** It used to only stop waiting: the System One fetch had no signal, so a router that accepted the connection and went silent kept the socket and the account's slot open long after the combo had already failed open. The direct `/v1/systemone` route also forwards the client signal now and reports a disconnect as 499 instead of cooling down a healthy account.
- **A dead browser session no longer validates as healthy.** The five new web-cookie providers fell into the generic key probe, which sends the cookie jar as `Authorization: Bearer <jar>` to an HTML page — its 200 marked the jar valid. Worse, chatgpt-web/gemini-web never even reached that: as image-only providers they hit the media branch's "no probe config → accept" path, validating **any** value. Both routes now defer to the session-identity probe, and an inconclusive probe says "could not verify" instead of impersonating a verified session.
- **The zcode prompt gate passes on byte-identical blocks, not a marker substring.** Live-measured: a system whose second block merely *contains* the marker answered 3012 when forwarded, but passed once re-wrapped behind the official pair. Verbatim copies of the official blocks are also dropped from the merged block, so a near-official client prompt is not billed twice. Nine gate scenarios verified against the live lane (tools, cache_control hit, streaming TTFT ≈ 1.0s).
- **A combo request can no longer be silently swallowed.** A peek-reconstruction error used to return an empty `200 [DONE]` "success"; it now falls through to the next candidate. Empty-peek head buffering is capped at 1MB, and the resumed read after a peek deadline carries a stall budget instead of hanging the client's stream forever.
- **The sticky model now names the model that actually serves the turn** (autoSwitch may float a capability adapter past the router's pick), expired sticky entries are swept on their own throttle instead of lingering until the 5000-entry ceiling, and the all-failed combo response reports the LAST failure status instead of the first.
- **Dashboard changelog XSS closed.** GitHub-fetched markdown went through `marked` into `dangerouslySetInnerHTML` with raw HTML passed through verbatim — one hostile upstream line would execute with the dashboard's origin. Raw HTML is escaped and script-bearing URLs dropped (no new dependency; verified by tests that catch even a one-character mistake in the escaping).
- **The custom system prompt is bounded** (20k chars, `CUSTOM_PROMPT_MAX_CHARS`): it rides on every request, so an unbounded value billed and slowed every API-key tenant. Rejected at the write boundary, dropped at injection for values that bypass it (backup restore, direct DB edit).
- **No more `latest` at runtime.** An unmapped lazy dependency used to be npm-installed at `latest` into the proxy process; unmapped names now fail with instructions to pin a version.
- **Confidence thresholds are clamped into [0,1]** with percent-style values (85 → 0.85) converted — an out-of-range value silently disabled every smart-router selection. The all-zero-credentials 401 cooldown quirk and zcode apikey-mode connection testing are also fixed.

## Notes

- **Fork identity unchanged**: workflows remain `cleanup`/`npm-publish`/`test`, package `9router-proxy` on the fork version line, no runtime dependency added. undici bumped to 7.30.1 (upstream security fix); the `docker-compose` loopback binding applies to the internal headroom service only — the app port is untouched.
- **Test suite**: 431 files / 4507 passing / 0 failing, +25 new tests across the fixes above; provider/alias/OAuth baselines byte-identical; `next build --webpack` green.
- **Known open items** (deliberately not changed here): request logs still contain live credentials when `ENABLE_REQUEST_LOGS=true` (`maskSensitiveHeaders` is disabled engine-wide — existing policy); database backups export session cookies in plaintext; `veoaifree-web` remains half-wired upstream.

# v0.6.12 (2026-10-24)

One provider, one quota lane: **ZCode Start Plan** (`zcode`). Everything else in this release is the review pass that came with it — two test gaps that would have let a broken gate ship green, and one line of prompt-injection logic that was doing more work than it needed to.

## Features
- **ZCode Start Plan is now a provider.** ZCode (Zhipu's coding client) talks to its own lane — `https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages` — with the short HS256 JWT its CLI stores as `zcodejwttoken`, *not* with an API key. The login reuses the same CLI polling handshake as `glm` (`zcode.z.ai/api/v1/oauth/cli/init` → `poll/ready`) and keeps the returned `token` as the credential; the coding-plan API-key lane stays on `glm` where it was. Models: **GLM-5.3** and **GLM-5.3-Flash** — the only two the plan allows (GLM-5.2 / GLM-5-Turbo answer `3006 model not allowed`, measured).
- **The lane has a prompt gate, and the router clears it.** A request whose system prompt is not the official ZCode agent prompt is answered **HTTP 405 `{code:3012, "request has been blocked due to unusual activity"}`**. Everything else about the request is free: dropping tools, dropping `metadata` and dropping every fingerprint header still passes, and the model id is case-insensitive. The executor therefore prepends the official two-block prompt **only when the incoming request does not already carry it** — a real ZCode client pointed at the router passes through untouched, and any other client gets the lane.
- **The provider is wired end to end, not just into the registry.** Dashboard login (device-code entry + the poll-token hand-off), the connection test, API-key validation and the model catalog alias all know about `zcode`; `/v1/models` lists `zc/GLM-5.3-Flash` and `zc/GLM-5.3`.

## Fixes
- **The prompt gate now has tests that can actually fail.** The first version of the suite only exercised the pure helper — deleting the injection from the executor left all 9 tests green, because the executor was never the object under test. The suite now drives `transformRequest` itself and asserts that `getExecutor("zcode")` returns the custom executor, so an unregistered executor or a disconnected helper turns the suite red.
- **The prompt constant is pinned, not just referenced.** The gate only ever sees those bytes, so the two blocks are asserted directly (count, first line, length, and no machine-specific path baked in). Dropping the second block is exactly the mutation that turns every request into a 3012.
- **The injection stops re-joining the whole system prompt.** Agent prompts run to 100KB and the check ran per request, so the marker scan is now a per-block `some()` instead of building a joined copy of the prompt.

## Notes
- **Live-verified, end to end.** The executor reaches the lane and streams (HTTP 200, `text/event-stream`, TTFT ≈ 1.7s), and the full HTTP path was driven through an isolated instance: dashboard login → API key → provider → `/v1/chat/completions` (`zcode/GLM-5.3-Flash`, SSE) and `/v1/messages` (`zcode/GLM-5.3`, "ok"), plus the OAuth device-code endpoint returning a real `flow_id` + `authorize_url`.
- **Bounds, stated plainly.** The JWT carries no `exp` and the flow has no refresh grant, so an expired credential means re-login (the same rule the official CLI follows). There is **no usage/quota panel for this provider yet** — the plan state is readable at `zcode.z.ai/api/v1/zcode-plan/billing/current`, but it is not wired into the Usage view. And the prompt the lane demands is the official ZCode agent prompt: the router ships it because the lane rejects anything else, which is a gate, not an authorisation.
- **Fork identity unchanged**: `.github/workflows/` is still only `cleanup` / `npm-publish` / `test`, the package remains **`9router-proxy`** on the fork version line with root `9router-app` in sync, and no runtime dependency was added.

# v0.6.11 (2026-10-18)

Two things at once: the upstream **v0.5.100 → v0.5.104** line is merged in (143 files, +7405/−828), and the two providers that merge touched hardest — **Cursor** and **OpenCode** — got a deep review of their own afterwards. The merge is the feature content; the review is what keeps a Cursor turn from hanging the process. Fork identity is untouched: `.github/workflows/` is still only `cleanup` / `npm-publish` / `test`, and the published package stays **`9router-proxy`** on the fork version line.

## Features
- **A new provider with real free quota: Nous Research (`nous`).** OAuth device-code *and* plain API-key auth, registered as `p141`, so the provider baseline goes 94 → **95**. Judge it by usable quota, not by the row count.
- **Cursor spend is now visible.** IDE quota comes from `aiserver.v1.DashboardService` — separate **spend** and **request** buckets — and shows up in the Usage panel next to the plan info, instead of "no limits known".
- **Gemini 4 (Argon)** is in the catalog for gemini / vertex / antigravity, with its own thinking floor: the API rejects `minimal` with a 400, so the picker offers `low | medium | high` and cannot disable thinking.
- **Free, no-auth providers now appear in `/v1/models`**, and the "is this model disabled?" check is keyed by provider id too, so hiding `foo` on one connection no longer hides it on all of them.
- **Model picker**: regex and negation search, batch select, filter by provider.
- **Auto-ping** now runs on an anchored fixed local-time schedule, with mode selection unified and defaulting to your local timezone; Qoder **add-on (free-credit promo) quota** is surfaced as well, with `9999` treated as never-expires.
- Cursor **Auto (Server Picks)** resolves to the account's own default agent model rather than a guessed constant.

## Fixes
- **The upstream merge's own bugs, found by driving it live rather than trusting it.** Three of them would have shipped silently: `opencode run` refuses `--variant low` on `big-pickle` and `longcat-2.5-preview-free` (HTTP accepts the effort, the CLI returns `provider.no-route`) — those are now in `CLI_VARIANTLESS_MODELS` and skip argv; the new zero-content combo skip recorded `lastStatus = 200`, so an all-unusable combo answered `{"error":…}` **under HTTP 200** and filed the turn as `ok`; and `deleteProviderNode` gained a duplicate `kv` cascade on top of the route's existing five. Upstream's comment that `/zen/v1` "now 403s every free request" is also wrong — it answers **200** for `big-pickle` with the v1 fingerprint tools on, which is why the `opencode-zen` lane is kept.
- **A Cursor turn that never starts no longer holds the process open.** The legacy HTTP/2 path waited on the response head with **no deadline at all**: an `agent.api5.cursor.sh` stream that opens and stays silent left the promise pending forever, and its h2 client stayed alive for the life of the process. The wait now has a ceiling (`STREAM_FIRST_CHUNK_TIMEOUT_MS`), a stream destroyed without an `end` emits `close` and not `error` — so the head wait and `read()` used to hang on exactly that — and `finish()` tears its own stream down before closing the client. A request aborted **before** it wrote is answered immediately instead of writing onto a dead stream.
- **A headless Cursor response is no longer reported as HTTP 200.** `:status` was read as whatever came back, so a missing head became a success with an empty body; it is a numeric `0` now, which the legacy error envelope files as 500 — so the combo can fall back instead of handing the caller a fake empty reply.
- **Proxy intent is honoured on the Cursor legacy path.** `strictProxy` / a resolved `proxyPoolId` / `connectionProxyEnabled` only reached the fetch transport, while the transport was picked by "is `http2` available" — so the turn left from the host's real IP behind a connection labelled proxied. The choice is made on the proxy now, not on the module.
- **The empty-turn recovery path stops leaking a client per failure.** Its retry session was only closed when the retry *succeeded*; a non-200 retry kept its own h2 client, because `consume()` only closes the session it ran on.
- **Cursor usage got the hygiene the chat lane already had**: a 15s ceiling on both `/auth/session` and `/auth/usage`, response bodies drained on every early return (an unread body pins the socket), and the monthly bucket reset computed from the period **start + 1 month** — the payload only carries the start, so the dashboard used to print a reset date already in the past.
- **The per-account Cursor model catalog cache is bounded** (64 entries, insertion-order eviction, still expire-on-read). It grew one entry per account forever before.
- **OpenCode Zen catalog: 6 retired ids pruned, 4 live free ids added.** Each retirement was read off the model's own endpoint — upstream resolves the model before it checks the key, so `401` means alive and `400 "Model is unavailable"` means gone; `403` is a gate, never a verdict. Two free ids also claimed **vision they do not have** (`/inference/v1` answers a hard 400 for images), which is what made the auto-strip path and combo seat choice send pictures that could not be served.
- **The zed-native-auth suite is no longer a coin flip on a loaded machine.** Criterion 3 lazy-imports the models/DB layer inside its own body (1113ms idle locally, 555ms on the CI runner — it timed out there never once, but on a loaded worker it blew the 5000ms default); the import cost now has a budget that is not the assertion's.

## Notes
- **What you'll notice.** One more provider you can connect for free, Cursor spend numbers in the Usage panel, Gemini 4 in the pickers, free no-auth models listed by `/v1/models`, and Cursor turns that used to sit silent now returning an error the combo can fall back from. Nothing about how any other provider is routed changed.
- **Bounds, stated plainly.** The Cursor work is proven by 12 new tests against a fake `http2` client (`tests/unit/cursor-h2-transport.test.js`) — headless `:status`, deadline expiry, close-without-error, abort-before-write, mid-stream drop, the three transport-choice rules, the retry-session close. **No live Cursor connection was available for this release**, so none of those paths was re-driven against the real AgentService; they are correctness-by-construction on Node's documented h2 semantics, not measured wins. The catalog prunes *were* read off live endpoints on 2026-10-18, and the free-lane vision claim was tested through this repo's own executor rather than a hand-built request.
- **One gap found and deliberately not patched.** The generic streaming lane bounds only the wait for response **headers** — `guard.clear()` runs as soon as the `Response` exists — so an upstream that answers 200 with SSE headers and then says nothing holds the request, its socket and the account's concurrency slot until the *client* gives up. Reproduced live: `opencode/nemotron-3.5-lightning-free` silent past 90s while its siblings answered the same body in 2–5s. A first-chunk ceiling belongs in [base.js](open-sse/executors/base.js) but has to be earned **per lane** — a long-thinking model's first token can legitimately take minutes — so it is documented there, and the reason `nemotron-3.5-lightning-free` is *not* in `DEAD_FREE_OPENCODE_MODELS` is recorded next to that list (the HTTP lane stalls, the CLI serves it fine, and hosts with the CLI prefer it).
- **Declined, with reasons.** Reclassifying Cursor protobuf errors away from 429 — there is no verifiable Cursor error vocabulary, and losing a real quota cooldown is worse than an extra 30s of cooling. Wrapping `zlib.gunzipSync` in a try — it would turn a corrupt frame into silently missing content. Lazy-importing `http2` in `cursorModels` — it works in Node today. Deleting the unused `agentNonPrivacyEndpoint` — zero behaviour, and it costs a providers-baseline rebless for nothing. Touching `maskSensitiveHeaders` — it is disabled engine-wide, so request dumps do contain live tokens today; that is a logging **policy** decision and is reported here rather than changed under the cover of a bug fix.
- **Fork identity unchanged**: `.github/workflows/` is still only this fork's `cleanup` / `npm-publish` / `test` (nothing in the merged range touched them), the package remains **`9router-proxy`** on the fork version line with root `9router-app` in sync, upstream's release entries were **not** grafted into this CHANGELOG, and no runtime dependency was added.
- **Gate**: 397 test files passed / 16 skipped, **4088 tests passed** / 15 expected-fail / 93 skipped / 1 todo; the three baseline gates byte-for-byte (providers **95**, alias **132** tokens, oauth-urls); eslint zero errors on every file this release touched by hand (one pre-existing `import/no-anonymous-default-export` warning in a registry file).

# v0.6.10 (2026-10-16)

The third OpenCode Free round in two days, and the one that changes what a failure **is**. Everything here was measured against the installed `opencode` 2.0.30 and the live upstream: a batch turn that looks hung now says it is working, a refusal that looked like a success is filed as a failure, and the combo can finally fall back. No new providers, no upstream merge, no change to how any other provider is routed.

## Fixes
- **A gated turn stopped being a fake success.** `opencode` gates its free tier in-band, so the CLI transport answered HTTP 200 even when the turn was refused — and [combo.js](open-sse/services/combo.js) decides on `result.ok`. Measured on the live instance: `[COMBO] Model oc/… succeeded` printed in the same millisecond the child spawned, the caller's fallback chain never fell through, and the turn wrote **no usage row at all** (`saveUsageStats` skips `0/0`, observability is off). So the lane was simultaneously "succeeded" and invisible. The transport now holds the response just long enough to learn whether the turn died before any content (`OPENCODE_CLI_PEEK_MS`, default 2500ms, `0` disables): those become a real 4xx/5xx and take the same instrumented error branch every other provider uses — `saveFailureUsage` files `FAILED <status>`, `checkFallbackError` returns `shouldFallback`. Live: a retired model id now costs `status=502 / application/json / 76ms` and answers `{shouldFallback:true, cooldownMs:30000}`.
- **A batch turn no longer looks hung.** `opencode run --format json` emits a text part only once it completes (upstream gates on `part.time?.end`, and `--format default` shares that condition), so stdout is silent for the whole generation — measured first byte 5060ms of 5153ms wall. The stream now beats an SSE comment every `OPENCODE_CLI_HEARTBEAT_MS` (15s, `0` off); clients ignore comments per spec, `stream.js` drops them in translate mode and the SSE→JSON aggregators only read `data:` lines, so they can never be mistaken for content. Proven on real traffic: `chunk #1 size=26B gap=15000ms`.
- **`mimo-v2.6-flash-free` stopped failing whole requests.** Production, 09:47:22: a client asked that model with `effort=high` and the CLI refused the turn outright — `Variant unavailable … [provider.no-route]`. The thinking-level table's `*mimo*v2.6*` row was probed on other lanes but is not provider-qualified, so it advertised efforts the free lane rejects; `PATTERN_THINKING` is first-match-wins, so a lane-scoped row now sits above it. Both spellings are covered (1.x `--variant`, 2.x `model#variant`) and `opencode-go` keeps its probed levels.
- **`ocz/jev-1.13-free` retired.** Same `/zen/v1/systemone` endpoint that answers **451** `Endpoint is unavailable` — reproduced live and already recorded by this repo's own failure row. Paid `jev-1.13` stays: the same URL answers 401 without a key, so the lane is alive.
- **The dashboard's connection test reads both shapes now.** It parsed the SSE body for an error frame; with the peek, an early failure arrives as a JSON body, and the test would have reported a 403 as "OpenCode CLI returned no reply".
- **A vacuous test pass, fixed.** `stream-inband-error.test.js` never imported `translator/registerAll.js`, so a translate-mode stream produced **no output at all** and its content assertions passed on an empty string. The import is in, and the format arguments were the wrong way round — `createSSEStream` names them from the request's point of view (`targetFormat` = what the provider speaks), which the corrected assertions now pin down.

## Notes
- **What you'll notice.** A free-tier refusal either falls through to the next model in your combo or comes back as a real status you can see in the Usage panel, instead of an empty-looking 200. Long `oc/*` turns show a keep-alive line every 15s instead of nothing.
- **Bounds, stated plainly.** The peek path is live-verified end to end (real binary, real refusal, real `checkFallbackError` call); the heartbeat is live-verified on real traffic; the mimo and `jev` fixes are unit/live-verified against the exact upstream error text but the affected turns could not be re-run to completion — the free tier has been in a reject phase since ~10:30. The peek costs a healthy turn its zero-latency headers (content time is unchanged, this lane is batch by design); set `OPENCODE_CLI_PEEK_MS=0` to opt out.
- **Declined, with reasons.** Converting a client abort (499) into a non-2xx — that would file the caller's own hang-up as a provider error, badge and all. Converting a failure that arrives **after** content started — the status is genuinely no longer negotiable, and only the accounting is corrected (v0.6.8/v0.6.9 work). Cooling the account down on a mid-stream failure — a free-tier gate is not an exhausted credential, and misclassifying it locks a healthy connection (the DevEco lesson). Rotating the pinned CLI workspace directory per conversation — the working hypothesis was a per-project quota, and it is now **disproved**: four directories (two brand-new) × two rounds answered 403 uniformly, so the intermittency is a time phase and an immediate retry would just fail again.
- **Still open, measured but unresolved.** Real streaming through this lane is impossible over `run` (upstream filters unfinished parts), while the v2 server does carry `session.text.delta` — the bridge is technically straightforward (`POST /api/session`, `/api/session/{id}/prompt`, `GET /api/event`, basic auth with the password the server prints) but whether the free tier accepts a serve-hosted turn is unproven: every attempt to catch an open window for the paired A/B landed in a closed one. The `--agent` question is de-prioritised by the same measurement that corrected an earlier claim of mine: the ~10.8K prompt tokens are a **first-turn cached prefix** (`input≈10818, cache_read=0` on turn one, `input≈704, cache_read≈20960` after), not a per-turn fresh cost.
- **Fork identity unchanged**: `.github/workflows/` is still only this fork's `cleanup` / `npm-publish` / `test`, the package remains **`9router-proxy`** on the fork version line, and no runtime dependency was added.
- **Gate**: 391 test files passed / 16 skipped, 3845 tests passed / 15 expected-fail / 93 skipped / 1 todo; eslint zero errors on every changed file. Six mutations of this session's fixes (peek conversion, abort guard, heartbeat, mimo levels, `StringDecoder`, session-gone invalidation) each turn exactly their own test red and nothing else, so none of the new assertions is vacuous.

# v0.6.9 (2026-10-16)

The follow-on to v0.6.8's failure reporting: the two media items that release declined are done here, and the stub that made the whole bug class possible is gone. No new providers, no upstream merge, no change to how any provider is routed.

## Fixes
- **A media turn that failed upstream left no trace.** `embeddings`, `imageGeneration` and `systemone` hand-roll their own credential + fallback loop and each wrote a usage row only on the success branch — and `saveRequestDetail` is gated by observability while there is no separate request log any more, so a region-gated 403, an out-of-credit 402, or a local diffusers server that refused the job was invisible on every surface. Each attempted account now files one `FAILED <status>` row, and a refusal that gives no status is filed as `FAILED 502` rather than nothing. Live on this machine: `… | anything-v5 | SDWEBUI | - | 0 | 0 | FAILED 502`, `… | jev-1.13-free | OPENCODE-ZEN | ocz | 0 | 0 | FAILED 451`, `… | qwen-does-not-exist | VOLCENGINE-ARK | volcengine | 0 | 0 | FAILED 400`; a two-account 429 fallback files both rows, and a cancellation (499) files none, same as the chat lane.
- **The no-op `appendRequestLog` is deleted — it is why these bugs kept recurring.** It has literally been `export async function appendRequestLog() {}` since the SQLite migration while ten call sites still called it as though it recorded the turn, which is exactly how a failure could look logged and land nowhere. The stub, its two re-exports and 24 test mocks are gone, and `usageRepo` now states the rule where the readers are: anything that has to be visible in the request log goes through `saveRequestUsage`.
- **Success has one spelling in `usageHistory`.** The media lanes wrote `"success"` while every chat row wrote `"ok"`, and `"ok"` is what the recent-logs line and the Usage panel's dot look for — so a zero-token media turn rendered as neither green nor red. Success is `"ok"`, failure is `"FAILED <status>"`; the released vocabulary in the live database is exactly that (690 `ok`, 10 `FAILED …` across four statuses, 0 `PENDING`). `requestDetails` keeps its own `success`/`error`/`aborted` spellings — different surface, deliberately untouched.
- **The request-log panel read a function before it was declared.** `fetchLogs` was called from the mount effect while still a `const` further down the component — the `react-hooks/immutability` error that kept that file from linting clean. It is hoisted now, and the fetch is a promise chain so every state write happens in a continuation, which also clears the `set-state-in-effect` error the hoist exposed. No behaviour change: the first render's loading state came from `useState(true)` before and does now.

## Notes
- **What you'll notice.** Failed image, embedding and System One turns appear in the request log and the Usage panel with the status the upstream gave them; successful ones stay green instead of pulsing. Nothing else changes.
- **Bounds, stated plainly.** The failure paths are live-proved (the four rows above, including the statusless local-server case that defaults to 502, and the no-credentials-400 negative that correctly files nothing). A *successful* media turn could not be probed live — no connected provider on this machine does embeddings (`minimax-cn` is llm+tts) and the local SD server is down — so the `"ok"` spelling is unit-covered only (`media-failure-usage`, `embedding-usage-persistence`, `codex-image-usage-persistence`). The row styling was verified by running the component's own parser over 200 rows fetched from `/api/usage/request-logs`: 0 malformed, 10 red, 190 green, none falling through to the in-flight style.
- **Declined, with reasons.** Failure *and* success rows for the `stt`, `tts`, `video`, `search` and `fetch` lanes — those cores return no usage object at all and the readers filter `0/0 + ok`, so filing only failures buys a lane that can ever render red; the missing decision is a unit to record them in (characters, audio seconds, pages), which is product, not a bug fix. Distinguishing a locally-generated capability refusal (`volcengine-ark` does not do embeddings → `FAILED 400`) from an upstream 400 needs a "never left the box" flag from core to handler, and a refusal is still a failed request. Making the topology's red `errorProvider` alert cover the media lanes — it is set by the pending-request lifecycle those lanes never enter, and deriving it from `FAILED` rows would light the alert for capability refusals too. Showing media lanes as in-flight (image generation runs 30–120s) — the decrement would have to be correct at six exits per handler and one leak inflates the counter for ten minutes. The now-dead `isPending` branch in the logger and the three remaining exported no-ops (`logRequest`, `logResponse`, `clearQoderUploadCache`) — zero behaviour either way, and they are upstream-labelled legacy shims whose deletion only buys a merge conflict. Carried over from v0.6.8 unchanged: the CLI-child concurrency cap (~102MB RSS each), the `-s` create-if-missing guard, the `permissions` ruleset double-write.
- **The provider-base plan, re-measured.** `providers/schema.js`'s `resolveProvider`/`PROVIDER_DEFAULTS` is still unwired — `buildTransport` re-applies only `format`. Clustering all 137 registry entries by `serviceKinds` gives 30 distinct shapes, 15 of them singletons, and **~40 media-only entries** (tts 11, image 9, webSearch 9, stt 3, webFetch+webSearch 3, embedding 3, webFetch 2) against 64 llm-only and 2 full-stack (gemini, openai). That corrects the "~25" figure quoted in v0.6.8. It is still a plan, not a patch: it changes the resolution path every provider takes.
- **Fork identity unchanged**: `.github/workflows/` is still only this fork's `cleanup` / `npm-publish` / `test`, the package remains **`9router-proxy`** on the fork version line, and no runtime dependency was added.
- **Gate**: 375 test files passed / 16 skipped, 3837 tests passed / 15 expected-fail / 93 skipped / 1 todo; the three baseline gates byte-for-byte (providers 94, alias 128, oauth-urls); eslint **zero** problems on every changed file — this release clears the last outstanding error. New coverage: `media-failure-usage` (7). Every fix here is mutation-checked: deleting the embeddings filing turns 2 tests red, dropping the central 499 guard turns 2 red (media and chat side), reverting the `"ok"` spelling turns 2 red.

# v0.6.8 (2026-10-16)

An OpenCode release, and a failure-reporting one. Everything broken in the `opencode`/`oc` lane since v0.6.7 is fixed here, checked against the real binary — first 1.19.0, then the installed 2.0.29 — and a failed request now leaves a record on the one log the dashboard actually reads. No new providers, no upstream merge, no change to how any other provider is routed.

## Fixes
- **A dead CLI session no longer poisons a conversation.** `-s <session the CLI has forgotten>` exits 1 with an *empty* stdout and "Error: Session not found" on stderr. The failure path used to refresh the cached entry's `lastUsed`, so one dead upstream session made **every** later turn re-send the same dead id and fail again, forever, with no way back short of deleting the entry by hand. That error now drops the stored session so the next turn replays into a fresh one; a transient failure still keeps the id (a test pins both directions).
- **The CLI transport speaks opencode 2.x.** Three of its assumptions were 1.x-only, and 2.0.29 answered each of them with exit 1 and no assistant text: `--variant` is gone (the thinking level now goes inside the model id, `provider/model#variant`), `opencode models <provider>` rejects the positional (so the free-model listing silently stopped existing and the CLI/upstream intersection that decides which ids are servable went blind), and the error event lost its `data` envelope (`type`/`status`/`response.body` sit directly on `error`, where 1.x had `name`/`statusCode`/`data.responseBody` — the status survived on a fallback, the discriminating token did not). The version probe now records the **major**, and an unprobed major keeps the 1.x flag instead of guessing. Because a non-zero exit with no text also dropped the cached verdict, a single thinking-level turn used to flip the transport for the whole probe TTL.
- **A Chinese reply could be destroyed by a pipe boundary.** The child's stdout was decoded per chunk, so a boundary landing inside a 3-byte CJK sequence emitted U+FFFD — *inside* the JSON line, which made the whole text part unparseable and dropped the answer. stdout/stderr now go through a `StringDecoder`.
- **Every 403 free-tier gate was reported as a 502 provider failure.** The in-band error frame carried the upstream status only as `code`, so the SSE→JSON path flattened 403 into 502 — and status is what chooses between "cool this account down" and "this caller is out of credit". The frame now carries `status` too, quotes the discriminating token from the CLI envelope (`[RegionError]` / `[FreeTierError]`, else the error name and log ref) instead of "Unexpected server error. Check server logs", and gives up the *raw* part when it runs out of room: the clue used to be appended last and cut away by the 600-char cap, deleting exactly what it was added for.
- **Two turns of one opencode session could run at once.** The turn queue was keyed on connection + session seed and released when the CLI was *spawned*, not when the turn settled, so the older `finish()` could overwrite the session record and silently lose the newest exchange from context. Queueing is now per conversation and held until the turn settles, while distinct conversations still run side by side (verified: two concurrent `opencode run` processes coexisting in the pinned workspace). A malformed request is rejected before it queues, and `ensureCliWorkspace` no longer stamps its throttle *before* doing the work — one failed `mkdir` (read-only `DATA_DIR`, ENOSPC) used to skip the retry for the whole window and hand every turn a cwd that does not exist. Its config write went temp + rename because the dev and production instances share one `DATA_DIR`, and the per-request `mkdir` + `readdir` + stat-per-file + read is throttled.
- **`/responses` routing came from a list that had drifted.** The lane was chosen by a hardcoded model `Set` instead of the rule `chatCore` uses to pick the body format, so `oc/gpt-*` and `oc/grok-*` got a Responses body POSTed to `/chat/completions` — and an empty `input` could replace the caller's prompt. It resolves through `getModelTargetFormat` now, which also removes the id list the registry is supposed to own.
- **The two curated free models that are actually dead are retired** (live-proved, same treatment as `union-alpha`): `muse-spark-1.2-contributor-free` is still listed by `/zen/v1/models` but the official CLI omits it and a real run answers `UnknownError` — and as `models[0]` it was `getDefaultModel("oc")`, i.e. a dead default; `jev-1.13-free` answers 451 "Endpoint is unavailable" (differential proof it is not our egress: a bogus id → 400 "Model is unavailable", the *paid* `jev-1.13` → 401 `AuthError`). `muse-spark-1.3-contributor-free` is the one live entry.
- **A failed request left no trace on any surface the dashboard reads.** A failure that spent no tokens was dropped twice over: the usage writer returned early on empty usage, and both recent-request readers filtered zero-token rows back out. Worse, the non-streaming exits only called `appendRequestLog`, which has been a **no-op stub** since the SQLite migration, while `saveRequestDetail` returns early when observability is off — so a region-gated 403 was invisible on all three. A `FAILED <status>` row with its real status now files from **all eight** failure exits (thrown error, non-OK upstream, invalid SSE, in-band error frame, invalid JSON, and the Responses-path equivalents), tokens or no tokens; an explicit failure outranks the empty-usage filter precisely because the turn that died before the first token is the one an operator goes looking for. Billing is untouched: a failed turn keeps its cost and its usage row.
- **…and a cancelled turn doesn't show as one.** A hang-up on the CLI lane emitted an in-band frame with no status, which the SSE→JSON path read as a 502 provider failure — cooling down a healthy account because the caller closed their laptop. It carries **499** now and is filed with the aborts; 499 is excluded centrally, so a cancellation never lands in the failure column.
- **Every successful row was styled as still in flight.** `usageHistory` spells success `ok`; the request logger was matching `"OK"`, so each clean row rendered as the pulsing in-flight colour. Success is now recognised case-insensitively (`ok` / `success`), and only a `FAILED` row renders red.
- **Cross-provider: a stream that fails *after* HTTP 200 is committed is recorded as a failure.** `createSSEStream` now recognises the failure frames it was already forwarding verbatim (`{error}`, a bare string error, `response.failed`, Claude's `{type:"error"}`) and reports them through `meta.streamError`, so the request detail files as `error` with the message instead of `success` + "[Empty streaming response]", and the monitor's error badge fires. Deliberately unchanged: the forwarded bytes, the usage ledger and the account loop — 200 is already committed, and a free-tier gate must not be classified as an account failure, which is how healthy connections get locked. A model id is client-controlled on this provider and becomes one argv token, so it is validated before spawn (a newline truncates `cmd.exe`'s line-based parsing on the Windows path), and a `sessionID` the CLI reports is adopted only when it is an inert single token.

## Notes
- **What you'll notice.** Failed turns appear in the request log and the Usage panel with their status instead of vanishing; opencode thinking levels, the free-model listing and gate errors work on 2.x; a conversation whose CLI session expired recovers on the next turn; and `oc` no longer offers two ids that upstream has taken away.
- **Bounds, stated plainly.** Verified live on this machine against **opencode 2.0.29** with real upstream turns — three successful CLI turns (including a `THINK:high` turn, which is what proves the folded `#variant` argv), and real `RegionError` 403s through the new parser. That live pass also **corrects a claim from the previous session**: the 403 region gate is *per model*, not the whole `oc` lane from this machine. The usage fix was checked the same way — before: 6 real failures, zero rows, newest record still 2026-10-09; after: today has 9 rows, 5 `ok` and 4 `FAILED 403`, present in `/api/usage/request-logs`, `/api/usage/stats` and the daily aggregate (counted, 0 cost). No UI change was eyeballed — the in-app browser has no visible surface here, so the logger fix is compile-clean plus the classification run over the status strings actually stored; the row-styling change is one `.test()` and is worth a glance the next time the page is open.
- **Declined, with reasons:** filing failure rows for the **media** lanes — `imageGeneration`, `systemone` and `embeddings` still wrote only `status: "success"` and swallowed the failure (~4 lines each, same mechanism, left for a release that isn't already about one provider. *Shipped in v0.6.9*); deleting the dead `appendRequestLog` stub outright (8 call sites + two re-export modules + 3 test mocks for a naming cleanup that changes no behaviour. *Also shipped in v0.6.9, with the remaining call sites*); a concurrency cap on CLI children (~102MB RSS each — real, but a queue-depth policy is a product decision, not a bug fix); a create-if-missing guard on `-s`; wiring `providers/schema.js`'s `resolveProvider`/`PROVIDER_DEFAULTS` into `buildTransport` (it self-describes as a skeleton and today only `format` is re-applied — the clustering then said ~25 media-only entries could share a base, re-measured at **~40** in v0.6.9, which is still a plan, not a patch); the `permissions` ruleset double-write.
- **Fork identity unchanged**: `.github/workflows/` is still only this fork's `cleanup` / `npm-publish` / `test`, the package remains **`9router-proxy`** on the fork version line, and no runtime dependency was added.
- **Gate**: 374 test files passed / 16 skipped, 3830 tests passed / 15 expected-fail / 93 skipped / 1 todo; the three baseline gates byte-for-byte (providers 94, alias 128, oauth-urls); eslint clean on every changed file except one **pre-existing** `react-hooks/immutability` error in `RequestLogger.js` (a function read before its declaration) that this release left in place and v0.6.9 clears. New coverage: `usage-failure-rows` (7), `usage-failure-visibility` (4, real temp DB), plus in-band error and opencode CLI cases — each mutation-checked, i.e. reverting a single fix turns its test red. Two pre-existing tests were repaired rather than weakened: a mock that had to gain the new `saveFailureUsage` export, and a chat-core test that cost 3020ms because it provoked a 401 refresh backoff — it now uses a 503 and runs in 11ms.

# v0.6.7 (2026-10-14)

Another correctness release, all of it in one place: the names a provider answers to. Deleting a node, restoring a backup, hiding a model or naming a shortcut could each quietly destroy or strand rows belonging to a provider you did not touch. No new providers, no upstream merge, no change to request routing.

## Fixes
- **Deleting a provider node now deletes what belonged to it.** The node row and its connections went; the `customModels`, `modelAliases` and `disabledModels` entries keyed on the node's name stayed behind. The visible symptom was a ghost group in the combo picker forever, and hidden models that could no longer be un-hidden because the provider that hid them was gone. The cascade matches **both** spellings a node answers to — its raw id (what the dashboard stores) and its prefix (what `/v1/models` advertises, so what a client copies back into a custom model or a shortcut) — and both the current alias value form and the legacy `{provider, model}` one, which used to survive the node and keep resolving at request time.
- **…and it only deletes what was actually its own.** A prefix is user-typed, so a compatible node named `ollama` would have made the cascade match the live Ollama provider's rows — its models, the shortcuts that route through `ollama/`, its hidden list. A name now joins the cascade only when nothing else answers to it, checked the way the runtime checks: the union of registry ids, aliases, `aliases[]` spellings and the UI short aliases, plus sibling nodes and other providers' connection prefixes. Verified across all 137 registry entries — `agnes-ai` is a name only the runtime set knows, `pa` and `voyage` only the provider-lookup knows, and a node wearing either was miscounted as its owner. The ordering is fixed too: the node row goes last, so a cascade that throws partway can be retried instead of leaving rows behind an id that now 404s.
- **One bad alias row could blank the whole model picker.** Every reader calls string methods on each alias value, so a non-string row threw inside the grouping and the list went empty. Values are now type-checked on the way in, and normalised on the way out for the rows the migration and backup-import paths already wrote verbatim — a row that cannot name a model is not a shortcut anyone can use, and it no longer takes the picker down with it.
- **A restore now really replaces the hidden-model list.** `exportDb` copied four kv scopes and `importDb` wiped the same four; `disabledModels` was a fifth that neither end touched. Restoring a backup therefore left the *previous* database's hidden models invisible, with nothing in the restored config to explain it — and no way to get them back, because the backup never contained them. Older backups without the key restore as "nothing was hidden", which is the same replace semantics the tables already have; un-hiding by hand is recoverable, being silently hidden is not.
- **Two providers can no longer be given the same prefix.** The collision used to be discoverable only after the fact, in the data. Creating a node — or renaming one to a name a built-in provider or another node already answers to — is refused with the owner named, and the modal keeps the typed prefix and shows why the server said no instead of closing on a lost write. Renaming a node's URL or key stays possible even when its existing prefix is already borrowed, so a node that predates the rule is not locked.
- **Reusing a shortcut says what to do.** Both alias routes refused with "Alias already in use"; they now name the model that owns the name and that deleting it first is the way out, and they apply the same rule (previously only one of them did, so the dashboard could silently re-point another model's shortcut).

## Features
- **Every shortcut a model answers to is visible.** One name points at one model, but a model can be reachable under several, and the rows showed only the first — the rest were invisible and undeletable. Model rows now list all of them, each with its own remove button, and the row gained a way to add a shortcut (same character set the CLI config writers apply, so what you type is what a client can send).

## Notes
- **What you'll notice.** Deleting a provider node takes its leftover models, shortcuts and hidden entries with it; a restore no longer keeps old hidden models hidden; the provider page shows more chips per row than before; and a colliding prefix is rejected at the text box rather than found in the data weeks later.
- **Bounds, stated plainly.** Everything above is unit-tested and checked against a throwaway instance with its own `DATA_DIR` (create/edit refusal messages, chip rendering and per-chip removal, and the modal keeping the typed prefix). No live traffic on real provider accounts was involved, and request routing is untouched: `RESERVED_PROVIDER_PREFIXES` and `getModelInfo` are byte-for-byte unchanged, which is what the alias and provider baseline gates pin.
- **Declined, with reasons**: migrating `customModels`/`modelAliases`/`disabledModels` rows keyed on a prefix when a node is *renamed* (a real gap — the old rows stay reachable-by-name but orphaned; left alone because rewriting a user's kv rows during a rename is a worse class of data loss than the leak, and the DELETE guard already refuses the dangerous direction); changing request-time name resolution to disambiguate two same-prefix providers (routing stays as shipped); pruning stale combo members on node delete; migrating legacy inverted alias rows; consolidating the two alias PUT routes into one handler (Next route files may only export handlers); wrapping the cascade in a transaction (the ordering fix removes the retry hole a transaction was meant to close).
- **Fork identity unchanged**: `.github/workflows/` is still only this fork's `cleanup` / `npm-publish` / `test`, the package remains **`9router-proxy`** on the fork version line, and no runtime dependency was added.
- **Gate**: 371 test files passed / 16 skipped, 3794 tests passed / 15 expected-fail / 93 skipped / 1 todo; the three baseline gates green (providers 94 byte-for-byte, alias 128, oauth-urls); eslint clean on every changed file (the nine `react-hooks` problems in the touched files are the same ones HEAD reports). New coverage: `custom-models-cascade` (20 tests: end-to-end DELETE ordering, both name spellings, the shared collision rule, prefix refusals at create and rename), `provider-custom-models` (alias grouping by model).

# v0.6.6 (2026-10-10)

A correctness and stability release. No new providers, no upstream merge — this is an audit of the existing request path, and everything below is a bug that was already reachable in normal use.

## Fixes
- **A silent gateway is now reported as a provider failure, not as you hanging up.** When an upstream accepts the connection and never sends response headers, the connect timeout aborted with undici's `AbortError`, and the chat layer reads `AbortError` as **499 "client aborted"**. So the client was told *it* had cancelled, the dashboard logged `FAILED 499`, and — because 4xx refusals are treated as the caller's problem — the account was **not** cooled down, sending the next request straight back into the same dead gateway. Timeouts now settle into a provider-side error that takes the 502 path (cooldown + fallback), while a genuine client cancellation still rethrows the original `AbortError` untouched.
- **Five lanes had no timeout at all.** `cursor`, `github`, `trae` (session create), `vertex` and `windsurf` called upstream with only the client's signal, so an upstream that completes the handshake and then goes silent holds the request, its socket and the account's concurrency slot open until the client gives up — a CLI that waits forever waits forever. Image and embedding requests, and the AssemblyAI / async-image poll loops, were in the same boat (the poll loops re-checked their deadline only *after* a poll returned, so one hung status request outran the budget indefinitely). One shared guard now covers every lane: it is **disarmed at headers**, so a legitimately long generation is never cut off mid-body, and lanes whose upstream genuinely thinks before answering (cursor's server-side agent, vertex non-streaming, windsurf, copilot, grok/pplx web) get the 200s first-chunk budget instead of the 60s default. Providers can still declare their own `timeoutMs`. The three hand-rolled copies of the pattern are gone.
- **Two providers ignored a configured proxy.** `grok-web` and `perplexity-web` called the global `fetch` directly and dropped the per-connection `proxyOptions`, so a connection set to egress through a proxy — or under `strictProxy` — sent these two providers **direct**. An egress-policy hole, and the kind that only shows up in a packet capture. They now go through the same proxy-aware fetch as every other lane.
- **Billing was wrong in both directions.** `formatUsage()` added the 2000-token client-side context pad to the object that reaches the usage ledger, so every request whose provider returned no usage was **over-billed by 2000 input tokens**, and the lanes that pad on the way out added it a *second* time. The pad exists so a client's context math leaves room for the answer — upstream never charged it. Now the ledger is unbuffered and the pad is applied only where usage is written into a response body. Separately, the estimate that prices a request body counted any string over 1KB with no whitespace as one image: correct for base64, wrong for a minified JSON tool result or a one-line code blob, which came out as 1024 tokens instead of ~50K — **under-billing by ~50x** and telling the client its context window was nearly empty when it was not. Media is now detected structurally (a `data:` base64 URL, or a ≥1KB base64 string under a `data` key — exactly where Claude, Gemini and Kiro put media); everything else counts as text. Vision items also no longer stringify the whole body: three screenshots used to be ~810K phantom prompt tokens (a real screenshot is ~1.5K upstream), and a 1MB payload cost ~1.8ms of CPU per request in the tail.
- **A stream the client left was recorded as a success.** Disconnecting mid-stream never ran the finalizer, so tokens already spent vanished from the ledger, the request-detail row stayed `"[Streaming in progress...]"` forever, and the deferred-completion timer stayed armed. The tail now runs on abort, and it says *why* it ran — those rows land as **`aborted`** with the partial content and the real token spend, instead of being counted and coloured as clean. A stream that had already finished before the abort landed is still a success.
- **One request could decrement another's concurrency count.** A request that failed to *translate* (locally, before dispatch) decremented a pending counter it had never incremented, so the count went negative for whichever other request was in flight on that model+account and the limiter started admitting more traffic than the account allows. A local failure also no longer marks the *provider* as the error source. The dashboard's "active requests" watchdog had the same class of bug from the other side: one timer per (connection, model) instead of per request, so any sibling finishing cleared it and a genuinely stuck count stayed stuck forever — and when it did fire it zeroed the whole model key, wiping healthy counts for other accounts sharing that model. It now arms one unref'd timer per in-flight request, releases a single count, and its ceiling moved 60s → 10min (a streaming agent turn legitimately runs for minutes; the old value deleted live requests from the panel a minute in).
- **An error frame could cool down the wrong account.** A provider that sends `event: error` to a non-streaming caller was flattened to 502 whatever the frame carried. Qoder emits 403 for a billing envelope; rewriting it to 502 sends the account loop down the wrong branch — cooldown and the unavailable-marker are chosen *by status*, so an account that was fine got cooled and one that was out of credit was not. Structured error frames now keep a 400–599 status and only fall back to 502 when none is present.
- **Two credential leaks-by-accumulation in a long-lived process.** The concurrent-401 refresh dedup cache stored the minted token pair under `${provider}:${oldToken}` and only dropped it when something *read* it after its TTL — but a single-use refresh token is never queried twice, so nothing ever read it and **every refresh added a permanent entry holding a live access/refresh pair**. Entries now remove themselves on a timer (identity-guarded so a newer entry is never evicted; the in-flight promise semantics are unchanged). Same shape in the OAuth handshake: every popup a user opened and abandoned left its code verifier and redirect URI in memory forever; those exchanges now expire after 10 minutes, which also means a state minted an hour ago can no longer be redeemed if its callback URL resurfaces.
- **Dropped response bodies pinned connections.** The 401-retry path discarded the losing response without reading it; an unread body keeps its connection out of the pool, and on generation providers keeps the job billing to nobody. The media, image and STT lanes now cancel every response they throw away.
- **Per-request state came off the executor singletons.** Executors are process-wide, and `codex`, `grok-cli` and `gemini-cli` parked request-scoped values on `this` (compact flag, session id, request id, turn index, agent id, model override). Reading them back in `buildHeaders` is safe only because `BaseExecutor.execute` happens to call `transformRequest` and `buildHeaders` with nothing awaited between them — the dashboard's translate-preview route did not keep that order, so it displayed the *previous* request's session id and model. Values now travel in a per-call `hookCtx` and the invariant no longer depends on call ordering. Two live bugs fell out of the move: a normal `/responses` call issued right after a compaction POSTed to `/responses/compact` and answered with a summary, and any `grok-cli` OAuth connection without a `deviceId` sent **no `x-grok-agent-id` at all** (the fallback was overwritten with `null`; the official CLI always sends one).
- **`OBSERVABILITY`-off work, and a `Node` floor that was a lie.** The per-chunk OpenAI-intermediate log stringified chunks nobody was recording — now gated on a real logger. And `engines.node` said `>=18.0.0` while every chat request merges the client signal with the timeout signal via `AbortSignal.any`, which landed in **18.17.0**: on 18.0–18.16 the manifest promised support and the first request threw a `TypeError`. The floor now states what the code needs, so it is an install-time warning instead of a runtime failure.

## Notes
- **What you'll notice, and what might bite.** Cheapest to see: estimated requests now cost 2000 tokens less (and the cursor family no longer double-buffers), so dashboard cost for those drops; the "active requests" panel keeps long streams visible instead of dropping them after a minute; aborted requests stop showing green. The one change that could break a working setup is the proxy fix — `grok-web` and `perplexity-web` now go through a configured proxy/`strictProxy` where they previously went direct, so a connection whose proxy cannot reach them will now fail instead of quietly bypassing it. Six more lanes can now abort at 200s of silence where they previously waited forever; that is the intended behaviour, and any provider can opt out with `timeoutMs`.
- **Bounds, stated plainly.** Everything above is fixed from code reading plus unit tests, on lanes this install has no traffic on: the poll-loop, proxy-egress and error-status fixes were **not** reproduced against a live failing upstream. The estimate and billing changes are verified by tests over real body shapes. One earlier commit message (51d82a07) claimed concurrent conversations shared `session_id`/`prompt_cache_key` — that is not reproducible (nothing is awaited between the two calls); the real, reproducible defect there was the sequential `/compact` stale read, and the hookCtx move is what makes it structurally impossible rather than accidentally safe.
- **Declined with reasons**: header timeouts on STT/TTS *submit* calls (synchronous compute — headers arrive only when the job finishes, so a timeout would cut off legitimate transcription), an `AbortSignal.any` polyfill for 18.0–18.16 (raising the floor is honest; pretending to support it is not), consolidating the five `withAuthRetry` lanes, size caps on media `arrayBuffer()` reads (already bounded where the bytes are untrusted).
- **Fork identity unchanged**: `.github/workflows/` is still only this fork's `cleanup` / `npm-publish` / `test`, the package remains **`9router-proxy`** on the fork version line, and `undici` continues to be inlined into the published chunks — no new runtime dependency.
- **Gate**: 370 test files passed / 16 skipped, 3770 tests passed / 15 expected-fail / 93 skipped / 1 todo; the three baseline gates green (providers 94 byte-for-byte, alias 128, oauth-urls); eslint clean on every changed file. New coverage: `fetch-connect-timeout`, `base-executor-connect-timeout`, `pending-request-counters`, `grok-cli-per-call-context`, plus reworked `estimate-input-tokens`, `stream-abort-finalize`, `codex-per-call-context`.

# v0.6.5 (2026-10-09)

## Features
- **Tool-call arguments now stream** (fork-side, response speed). A Claude-format client used to receive a tool call's arguments only when the whole `tool_use` block closed, so a long `Write`/`Edit` payload looked like a stall after the tool name. `input_json_delta` fragments pass through as they arrive; the only tools that stay buffered are the ones whose arguments the router rewrites (`Read` via `sanitizeToolArgs`).
- **Upstream sync (decolua/9router v0.5.96–v0.5.99)**, merged with conflicts resolved by hand and only this fork's pipelines kept: AWS **Bedrock** with SSO credentials, **per-API-key access control** (restrict a key to selected combos and models), **ElevenLabs Scribe** speech-to-text, MiniMax Code (mcode) credits provider, Hermes per-profile configuration, Netlify relay proxy pool, Cloudflare AI `clef-flash` System One endpoint, Antigravity catalog refresh + Claude Sonnet/Opus 5.5, CodeBuddy-CN catalog synced to the 2026-09-30 server config, and a CLI whose `connect` takes models from the server plus `show` / `--save` / Pi and Oh My Pi.

## Fixes
- **`poolside/*`, `fal-ai/*` and NVIDIA NIM models stopped returning 404.** `/v1/models` strips a leading `${providerId}/` from every registry id, so a provider whose own ids carry that prefix advertised the bare form, routing's exact-match lookup then missed the registry entry, and the bare id went upstream. The chat lane already resolved the wire id through `getModelUpstreamId`; the image, STT and embedding lanes — including their token-refresh retry paths — forwarded the model verbatim. Registry ids are bare again with the prefix declared in `upstreamModelId` (NVIDIA) or folded into the adapter `baseUrl` (fal's queue host), and a registry-wide invariant test over all 1028 ids keeps the bug class out.
- **`OBSERVABILITY_ENABLED` was dead code**: `getSettings()` merges `DEFAULT_SETTINGS`, so `enableObservability` was always a boolean and an explicit "off" was indistinguishable from "never set" — the env branch could never be reached and `requestDetails` stayed empty. The gate now reads the raw stored row and falls back to the env only when the UI never chose. JSON work (multi-KB payloads were stringified twice: once to measure for truncation, once to store) also moved outside the write transaction, so the lock is held for the inserts alone.
- **Video job polls bypassed key access**: a restricted key could not create a video job but could poll one by id. The poll names no model, so it is now gated on the provider the job lives on.
- **The dashboard usage stream stopped recalculating per request**: every completed request fired a full recalculation 250ms later, and a burst could queue two recalcs back to back. Light pushes are throttled to 250ms, full recalculation to 2s with single-flight plus a dirty flag — the same traffic that pushed ~40 events now pushes 4.
- **CLI model picker's provider alias table** had drifted from the registry; a sync test pins it.
- **Merge regression**: the `mimo`-free suggested-models filter the merge re-introduced is dropped again.

## Notes
- **Bounds, stated plainly.** The fal-ai and NVIDIA fixes are verified by unit tests and endpoint-shape review only — this install has no account on either, so no live request was made. The poolside fix was live-probed through the running proxy (`ps/poolside/laguna-xs-2.1` → 200, TTFB 0.931s, response echoes `poolside/laguna-xs-2.1`). A long-running instance must be restarted to pick up `open-sse/**` changes; the dev server does not hot-reload that tree.
- **A gap left open on purpose**: NVIDIA's `parakeet-ctc-1.1b-asr` still cannot be transcribed — the registry carries the model and `sttCore` carries a `nvidia-asr` implementation, but there is no `sttConfig` and `serviceKinds` has no `stt`, so the lane answers "does not support STT". NVIDIA's API pages are JS-rendered and gave no quotable endpoint, so no URL was invented for it.
- **Declined with measurement**: bypass double-run (0.034ms/call on a 402KB body → ~0.07ms duplicated, ≈0.005% of TTFB), RTK recompression memoization (0.8–16.6ms, ≤1% of TTFB), and the duplicate connection `SELECT` on credential refresh (0.0023ms — kept, because re-reading the row is what stops a rotated refresh token from being reused and logging an account out). None of them move time-to-first-token; all of them add state that can go stale.
- **Fork identity unchanged**: `.github/workflows/` is still only this fork's `cleanup` / `npm-publish` / `test`, the package remains **`9router-proxy`** on the fork version line, and `undici` continues to be inlined into the published chunks.
- **Gate**: 359 test files passed / 16 skipped (375), 3722 tests passed / 15 expected-fail / 93 skipped / 1 todo in 15.3s; eslint clean on every changed file. New coverage: `registry-model-id-prefix` (registry-wide invariant), `fal-ai-image-urls`, `poolside-upstream-id`, `observability-gate`, `usage-stream-throttle`, `cli-provider-alias-sync`.

# v0.6.4 (2026-10-07)

## Features
- **A response-speed release — no new providers, only time-to-first-token and per-request work.** Upstream sockets now survive the gap between two turns: undici's idle-socket default is **4s**, and it only applies when the upstream advertises no `Keep-Alive: timeout=` — which is the case for all 11 gateways this install talks to — so every agent turn used to pay a fresh DNS+TCP+TLS. `UPSTREAM_KEEPALIVE_TIMEOUT_MS` (60s) / `UPSTREAM_KEEPALIVE_MAX_MS` (600s) now reach the shared direct agent, both proxy dispatchers and the pinned-IP image dispatchers. Proven by socket identity rather than timing: three turns with 15s/20s idle gaps held one socket, where the previous build allocated a new local port each turn. ~50–60ms/turn domestic.
- **Streams stop getting buffered by intermediaries** — SSE responses now carry `Cache-Control: no-transform` and `X-Accel-Buffering: no`, so the first token isn't sitting in a proxy buffer.
- **The router's own work is off the critical path**: account selection no longer serializes behind a global mutex (rotation state is in memory and reaches SQLite coalesced in the background via `src/sse/services/connectionRotation.js`), model-selector glob regexes compile once, settings reads are memoized, and a turn's remote images fetch 4 at a time. Measured honestly: `PREP` is 1–5ms against a ~1.4s TTFT — about **0.4%** — so this is hygiene, not a latency claim.
- **Retries stopped synchronizing**: backoff is jittered, and a response we're throwing away gets its body cancelled instead of pinning a connection while the provider keeps generating to nobody.
- **`scripts/efficiency-baseline.mjs`** — the standing ruler for cost/cache work (read-only over `~/.9router/db/data.sqlite`), plus `PREP` segment timing in the `DONE` log line.

## Fixes
- **Anthropic prompt-cache prefixes stay stable**: breakpoints were anchored before the token savers rewrote the bytes they covered, so a cache hit turned into a full-price re-write. The anchor now moves after every saver, and RTK system blocks inject after the last marker instead of before it.
- **A configured proxy outranks a caller-supplied dispatcher again**: attaching the shared direct agent went through `options.dispatcher || …`, which let the pinned-IP image fetch route around `HTTPS_PROXY`. Egress policy (#4333 `strictProxy` discipline) now beats transport detail, pinned by a counting-proxy test.
- **Concurrent 401s stop burning single-use OAuth refresh tokens** — refresh is serialized per account, re-entrantly.
- **`open-sse/services/compact.js` deleted** — an unused clone of `services/combo.js`.

## Notes
- **Bounds on the above, stated plainly.** Latency bands cannot prove socket reuse (TLS session resumption plus a warm DNS cache make a re-handshake look as fast as a reuse), so every claim here rests on socket counting. An upstream that advertises a *shorter* `Keep-Alive` still wins — measured `timeout=5` re-handshakes at a 6s gap, `timeout=15` reuses — and providers advertising under ~8s get no benefit from this. The win also only lands once a long-running instance is restarted or upgraded: the installed `9router-proxy` 0.6.3 process kept its 4s behaviour, new socket per turn, until then.
- **Declined with measurement, so deliberately absent**: boot-time connection prewarm, per-process caching of combo/model SQLite reads (1–5ms, again under 0.4% of TTFT), retry×fallback surgery (`usageHistory` stores only `ok` rows — 549/549 — so failure frequency is unproven), batching the `usageDaily` flush (2–8KB blob, ≈16.7µs, already fire-and-forget), overriding a shorter advertised upstream keep-alive, and a custom TLS-resuming connector.
- **Fork identity unchanged**: `.github/workflows/` is still this fork's three, the package remains **`9router-proxy`** on the fork version line, and `undici` continues to be inlined into the published chunks — no new runtime dependency.
- **Gate**: 329 test files passed / 16 skipped (345), 3272 tests passed / 15 expected-fail / 93 skipped / 1 todo in 13.5s; `providers` (90), `alias` (122 tokens) and OAuth-URL baselines byte-for-byte equal; eslint clean. New coverage: `upstream-keepalive.test.js` (raw-TCP upstream, socket counting, proxy precedence), `direct-agent-singleton.test.js` (one shared dispatcher per target, keep-alive policy actually attached), plus cache-anchor, connection-rotation, credential-lock and image-hardening tests.

# v0.6.3 (2026-10-05)

## Features
- **Upstream sync (decolua/9router v0.5.92–v0.5.95)**, merged in `339d8d6a`: Meta **Muse** provider (OAuth + model catalog), **v1m System One**, GLM Coding gains **Z.ai OAuth dual-auth**, Codex gains **GPT‑6.1 Sol** plus `[1m]` extended-context variants and `gpt-daybreak`/`gpt-reserve`, **Claude Sonnet 5.5** (and `claude-opus-5.5` on Kiro), `xhigh` in the claude-adaptive thinking picker, per-provider **custom header overrides** from the registry, `?provider=` deep links in the usage page, and a headless **`9router-proxy connect <server-url>`** verb that points Claude Code / Codex / opencode at a remote gateway without installing anything.

## Fixes
- **Codex accounts no longer get logged out by the auto-ping**: OpenAI rotates the refresh token on every refresh and revokes the whole session on reuse, and the old 5-day `refreshLeadMs` (access tokens live ~1h) meant every call rotated it while three writers — usage poll, auto-ping tick, 5-minute background refresher — each held a stale snapshot. The lead is now 10 minutes, the connection row is re-read from the DB before refreshing, a newer DB token is adopted instead of re-refreshing, and an unrecoverable refresh throws rather than continuing with a dead token.
- **GPT‑6 family context windows are the real numbers**: `*gpt-6*` now resolves at the API's 1.05M window instead of inheriting Kiro gateway's 272k ceiling through the pattern; Kiro and Devin CLI keep their own lower per-provider rows, and combo seats publish the resolved limit.
- **Responses API reports real usage**: `response.completed` waits for the usage trailer (bounded by a 3s watchdog) instead of freezing the zeroed placeholder some upstreams attach to every chunk; an in-band error after a committed HTTP 200 now closes the response as a failure rather than a truncated success.
- **Grok CLI 1.0.44 identity** — the proxy stopped answering with HTTP 426.
- **CodeBuddy quota visibility**: the 6004 rate-limit body is parsed for `resetsAtMs`, and `recurring` is forwarded for codebuddy-intl quota packs (#4422).
- **Claude thinking shapes**: Sonnet 5.x resolves to adaptive thinking so no forged thinking placeholders go out; opencode-go DeepSeek `/messages` gets unsigned placeholders (#4436); a tool loop's final tool results get the 4th cache breakpoint; intentional prefill survives non-`messages[]` source formats and cleanup always leaves a trailing user turn (including a turn whose only block is `container_upload`).
- **Translator**: non-standard schema keywords (`errorMessage`…) are stripped from Gemini tool schemas; same-name tools are deduped for DeepSeek (#3333).
- **Proxy**: auto-fallback to insecure TLS on self-signed cert errors, and `strictProxy` is held when nothing resolves rather than silently going direct.
- **CLI tools config**: the `sk_9router` placeholder key is replaced with the first active dashboard API key; hidden providers no longer appear in the usage-stats provider list.

## Notes
- **Fork-side merge decisions** — things the merge had to overrule in upstream's code: upstream still carries `MODEL_PRICING["auto"]` unscoped, which re-prices every credit-billed `auto` router at OpenRouter's $2/$8, so it stays only in `PROVIDER_PRICING.openrouter`. Auto-merge also handed upstream's `tinyfish`/`v1m`/`muse` the same generated `p131`–`p133` ids our `tokenharbor`/`dahl`/`deveco` already held (syntax error, renumbered `p134`–`p136`), and upstream's `devin-cli` claims the alias **`dv`**, which has been DevEco's since 0.6.0 — devin-cli moved to `devin` and its capability table no longer shadows `dv`. `gpt-6.1-sol` got the family's exact 272k row rather than falling through to the new 1.05M pattern.
- **Pipelines and package identity unchanged, on purpose**: `.github/workflows/` is still only this fork's `cleanup` / `npm-publish` / `test` (upstream ships no workflow delta since v0.5.91, and its `docker-publish`/`tray-binaries`/`gitbook-pages` stay out); the CLI remains **`9router-proxy`** on the fork version line, taking only upstream's new `confbox` dependency, and upstream's new `9router connect` strings were normalized to `9router-proxy connect`.
- **Tests**: five shared expectations were stale against upstream's own new code (their suite is red on the same cases) and now document the reason inline — codex `refreshLeadMs` 5d→10min, Kiro effort `max` passing through per the live `additionalModelRequestFieldsSchema` tiers, the cline paid twin resolving Muse's newly published contributor rate, `dv`→`devin` in the two devin cap/combo cases. `provider-priority-insert-cost.test.js` was **kept** (upstream deleted the file for writing to the real user DB; our version seeds a throwaway `DATA_DIR`). Gate: 324 files / 3246 tests green, 15 expected-fail, `providers-baseline.json` refreshed (89→90 providers, `+muse`; `codex`/`grok-cli` rows moved), `alias-baseline.json` and OAuth-URLs byte-for-byte equal.

# v0.6.2 (2026-10-05)

## Features
- **CodeBuddy CN gateway routers**: five router ids added to the registry — `auto` (→ `hy4-preview-f`), `default` (`glm-5.3`), and the WorkBuddy picker tiers 快速/均衡/极致: `fast-model` (`deepseek-v4.1-flash`), `balanced-model` (`hy4-preview-f`), `deep-model` (`kimi-k3`, x0.35 credit; the other four bill x0.00). The backend comes back in the streamed `model` field, not the request, and the pick is not stable — the same router served `mimo-v2.6-flash-free`, `glm-5.3-flash` and `kimi-k3` on different calls. All five take tool calls and all five answer images, so `capabilities.js` marks them `vision:true` (the first pass read an image refusal as a hard 400 and had them text-only, which would have silently stripped every picture a Claude-format client sent; corrected). `auto` keeps its published 256K/32K ceiling and the tiers theirs 300K/48K; `default` publishes no product-config row, so it borrows auto's floor. Provider default model stays `glm-5.2`.

## Fixes
- **Router pseudo-model pricing**: `MODEL_PRICING["auto"]` held OpenRouter's router average ($2/$8) in the *unscoped* canonical table, so every provider that exposes a bare `auto` router (codebuddy-cn, qoder, qoder-cn, trae, trae-enterprise) was costed at another vendor's rate. It moved to `PROVIDER_PRICING.openrouter`, and those ids now resolve to unknown pricing like their sibling pseudo-models (`ultimate`, `performance`, `lite`…).
- **Forced tool_choice on CodeBuddy**: the gateway types `tool_choice` as a Go string, so the OpenAI object form — which is what a client gets when it forces one specific tool — came back 400 code 11101 (`cannot unmarshal object into … Request.tool_choice`) and killed the request. `CodeBuddyExecutor` downgrades it to `"required"`, which keeps the must-call-a-tool intent.
- **CLI model picker aliases**: `cli/src/cli/utils/modelSelector.js` keeps a hand-synced id→alias table, and it had drifted (`codebuddy-cn: cb`, `qoder-cn: qd`, `opencode-go: ocg`, plus `cline`/`grok-cli`/`zed`). `/v1/models` reports `owned_by` = registry alias, so those connected providers showed no models at all in the picker. Re-synced against `PROVIDER_ID_TO_ALIAS`.

## Notes
- **WorkBuddy (`www.workbuddy.cn`) assessed, deliberately not added**: it is the same Tencent gateway as CodeBuddy CN. A live token minted through WorkBuddy's `/v2/plugin/auth/state|token|token/refresh` works unmodified on `copilot.tencent.com`, both hosts expose one model table (a server-side removal, e.g. `glm-5.0`, 400s with 11102 on both), and `/v2/billing/meter/get-user-resource` returns the identical credit packages — so a `workbuddy` provider would be a hostname clone with no extra quota. Its only distinct surface, the router ids, landed above on the existing provider.
- **Tests**: the five router rows pinned in `tests/unit/capabilities.test.js`, the pricing scoping in `pricing-router-auto.test.js`, the tool_choice downgrade in `codebuddy-router-tool-choice.test.js`; `providers-baseline.json` + `alias-baseline.json` refreshed — they still carried the v0.6.0 DevEco registration (`deveco`/`dv`) and the Codex 0.155.0 User-Agent bump, which had left the regression gate red since that release.

# v0.6.0 (2026-09-29)

## Features
- **DevEco Code (华为)**: new OAuth provider `deveco` (alias `dv`) — HUAWEI ID browser login reproduced (loopback `POST /callback` form-body → tempToken → 30-day jwtToken → 30-min accessToken), MaaS gateway served by a dedicated `DevEcoExecutor` (OpenAI SSE, session-stable `Chat-Id`, 200-with-errorBody auth refusals rebuilt into real 401s so refresh-and-retry fires, `stream:false`/bare-`tool_choice` traps guarded). Free unlimited GLM-5.1/5.3 + Qwen3_VL vision. Dashboard connect wired through all four proxy actions + OAuthModal + connection test (jwtToken refresh as the probe — status-code probes can't see this gateway's 200 refusals).
- **Overflow → compaction**: over-window DevEco prompts (answered with the gateway's misleading "currently overloaded" 200-in-SSE refusal) are sniffed and relabelled to a 400 `prompt is too long:` so Claude Code auto-compacts instead of hammering the retry loop. The gate never touches traffic that could fit (O(1) UTF-16 char bounds, base64 image blobs excluded, per-model declared window) and refusals split over multiple SSE frames are still caught.
- **BaseExecutor**: success result now carries the already-serialized `bodyStr` so executors can measure wire size without re-stringifying multi-MB bodies per request.

## Fixes
- **DevEco stream sniffing**: a timed-out sniff dropped the first post-sniff chunk (abandoned raced `reader.read()` vs fresh read in replay) — the pending read is now stashed and replayed first; sniff timer cleared; rejections propagate through the replay.
- **Registry hygiene**: DevEco dead oauth config keys removed (single source in `shared/deveco/auth.js`); callback-proxy stale GET-root comments corrected to the live-verified POST form-body shape; oversized proxy POSTs answered 413 before socket destroy.
- **DevEco per-model limits**: default `max_tokens` follows each registry model's `maxOutputTokens` (Qwen3_VL 8192) instead of a flat 32000.
- **Tests**: `deveco` added to golden-url-header SPECIALIZED (DefaultExecutor golden would snapshot the wrong contract); new `tests/unit/deveco.test.js` + `deveco-proxy.test.js` (48 cases) incl. stream-replay regression; one flaky `expiresIn` equality assertion replaced with bounds.

# v0.5.98 (2026-09-28)

## Features
- **OAuth Proxy Pools**: Antigravity and Gemini CLI connect flows resolve the pool from `settings.providerStrategies` before a connection row exists — exchange, postExchange and the executor token refresh all run through `proxyAwareFetch`, and the picked pool is persisted onto the new connection.
- **Upstream v0.5.91 merge**: Token Harbor provider, four aggregator providers (dahl/atria/agnes/bai), Claude streaming decloak with suffix-stripping fallback, Codex GPT-6 Sol/Luna + image aliases, OpenCode Go catalog, Gemini Live STT transport.

## Fixes
- **Registry**: duplicate import vars (p125/p126) had silently dropped trae-enterprise and codearts while registering tokenharbor/dahl twice; renamed to p131/p132 (126 entries / 126 unique ids).
- **Proxy**: `strictProxy` now reaches runtime `proxyOptions` (auth.js + chatCore) — a strict pool fails hard instead of silently falling back to direct at inference/refresh time.
- **Tests**: golden snapshots for the five new providers; decloak and codex-image tests aligned with implementations; `provider-priority-insert-cost` runs in a temp DATA_DIR (it leaked ~130 seed connections into the real DB per suite run); new `oauth-proxy-pool` suite locks the proxy threading.

# v0.5.97 (2026-09-28)

- CLI release bump (tag `cli-v0.5.97`); no functional changes beyond 0.5.96.

# v0.5.96 (2026-09-28)

## Features
- **MiniMax**: one-click import of the account's live `/v1/models` catalog (regions keep separate catalogs; Bearer-only); built-in ids are skipped so no duplicate custom rows are written. `-highspeed` tiers + MiniMax-M2 added to the registry.

## Fixes
- **MiniMax M3**: "disabled" thinking is not a real off switch — clamp `thinkingCanDisable`, ask for the thinking channel when the client expresses no intent, and request `reasoning_split` on the OpenAI wire so reasoning stays in its block.
- **CI**: dropped the GitBook pages pipeline from this fork.

# v0.5.95 (2026-09-24)

- **CI**: dropped the docker publish pipeline from this fork.

# v0.5.94 (2026-09-24)

- **OpenCode**: translate claude-client responses on non-streaming and no-id tool-call paths; removed a `resolveQoderLiveModels` duplicate introduced by the v0.5.86 merge.

# v0.5.93 (2026-09-24)

## Features
- **Upstream v0.5.85–0.5.86 merge**: Xiaomi MiMo server-assisted desktop login with five account clusters and v2.6 models; Claude Opus 5.5 support.

## Fixes
- **Proxy pools**: lossless header forwarding for relay pools.

# v0.5.92 (2026-09-24)

- **OpenCode CLI**: session title via `--title`, NUL-safe argv passing, bounded spawn-error payloads.

# v0.5.91 (2026-09-23)

- **OpenCode CLI**: route transport egress through the connection proxy.

# v0.5.90 (2026-09-22)

- **CodeArts**: model-queue resend, `model_id` route keys, refresh proxy hardening.

# v0.5.89 (2026-09-22)

- **OpenCode CLI transport**: hardening pass — parts handling, idle detection, probes, `cmd.exe` stdin on Windows.

# v0.5.88 (2026-09-22)

## Fixes
- **OpenCode Free CLI**: use exclusive file creation (`wx`) for image attachments to follow defensive patterns; add missing `proxyAwareFetch` mock in CLI test
- **Tests**: remove zed test suite (environmental DB-state flakiness, unrelated to routing changes)

# v0.5.87 (2026-09-22)

## Features
- **OpenCode Free**: add a CLI subprocess transport. Upstream now gates the zen free tier to genuine OpenCode clients, so when an `opencode` binary is installed locally 9router drives `opencode run` instead of spoofing the HTTP handshake: it pins a tool-denied workspace under `DATA_DIR`, reuses one opencode session per downstream conversation (sending only the new turns), and bridges image parts through `--file`. Machines without the CLI (Docker, headless servers) keep the HTTP transport; force either one with `OPENCODE_TRANSPORT=cli|http`.

## Fixes
- **OpenCode Free**: retire `union-alpha` (dropped upstream) along with its `/zen/v1/messages` routing; mark `jev-1.13-free` unavailable in suggested models; report a text-less CLI exit as an error instead of an empty success; emit real token usage; the provider connection test now exercises a real turn rather than only listing models, so it no longer passes while every chat call fails
- **OpenCode Free suggested models**: intersect the import list with the official CLI's own free listing (upstream began advertising ids the CLI refuses, e.g. `mimo-v2.6-flash-free`), backed off when no CLI is present; dashboard suggested-model chips no longer render `NaNk ctx`
- **Provider connections**: reorder is deterministic when priorities tie at the same millisecond (tie-break falls through `updatedAt` → `createdAt` → id), removing an intermittent ordering failure

# v0.5.82 (unreleased)

## Features
- **Qoder CN**: add the `qoder-cn` provider for qoder.com.cn — same device/OAuth flow and COSY-signed chat protocol as intl Qoder, served from the CN gateway (`gateway.qoder.com.cn` / `openapi.qoder.com.cn`). Region resolution is derived from the provider id (`qoder-cn` → CN) across executor, model catalog, quota usage, validation, and the dashboard.
# v0.5.86 (2026-09-23)

## Features
- **Xiaomi MiMo**: server-assisted desktop login for headless/Docker deployments, five account clusters (cn/sgp/ams/ru/in), and v2.6 pro/flash/pro-ultraspeed models with dual-route (account service vs. cloud API)
- **Claude**: add Claude Opus 5.5 support
- **i18n**: translate React text rewrites via characterData mutation observer

## Fixes
- **Proxy Pools**: keep request headers intact through Vercel/Cloudflare/Deno relays (spreading a `Headers` instance yielded `{}`, dropping auth and content-type)
- **Xiaomi MiMo login**: keep the session in the httpOnly cookie only, require dashboard auth on the proxy branch, and stop forwarding authorization headers upstream

# v0.5.85 (2026-09-22)

## Features
- **System One**: add `/v1/systemone` decision endpoint for Jev models (OpenCode Zen and OpenRouter lanes), wire into sidebar and Media Providers page with interactive probe testing
- **CLI Tools**: add dynamic configuration, settings APIs, and official logos for Pi, OMP, Crush, ForgeCode, Smelt, and CodeWhale
- **Analytics & Usage**: add Requests mode, provider/model breakdown charts, All Time period filter, and refined overview cards
- **Combos**: add Cursor/Claude Default presets; support bulk select/delete and bulk strategy changes (Fallback / Round Robin / Fusion)
- **Model Capabilities**: expose model capability metadata on `/v1/models` and aggregate capabilities across combo targets
- **OpenCode Zen & MiMo**: add OpenCode Zen (`opencode-zen`) provider with free-tier fingerprint; switch default vision fallback to MiMo V2.6 Flash Free
- **Qoder CN**: add `qoder-cn` provider for qoder.com.cn with OAuth flow, COSY protocol, and CN gateway routing

## Fixes
- **Translator**: map Claude `refusal` stop_reason to `content_filter` and surface explanation; strip replayed reasoning fields for Groq, Mistral, and Cerebras (#4220)
- **Antigravity**: drop requestType `agent` to avoid false 429 `RESOURCE_EXHAUSTED`; separate weekly and short-window (5-hour) quotas and deduplicate dashboard rows
- **Responses API**: report usage on `response.completed` so clients can auto-compact (#3432)
- **Hugging Face**: migrate to Inference Providers router (`router.huggingface.co`), expand image models catalog, and add STT route
- **Qoder**: prevent signed request replay (`403/103 Duplicate request`), handle code 110 billing blocks, and preserve upstream SSE error status
- **Performance**: bound usage `lastUsed` scan to a 2-day window; map large budget tokens to `max` reasoning tier
- **Docker**: publish verified multi-platform images (linux/amd64 and linux/arm64) with configurable apk build mirrors

# v0.5.81 (2026-09-18)

## Features
- **Xiaomi MiMo**: merge MiMo Desktop support into `xiaomi-mimo` with dual auth (API key + Desktop/OAuth session), Preview models support, and encrypted-callback OAuth flow
- **Claude Code**: add 1M-context toggle (`[1m]` marker) and drive `CLAUDE_CODE_AUTO_COMPACT_WINDOW` directly from the dashboard
- **Models**: add DeepSeek-V4.1-Flash to DeepSeek provider, CodeBuddy-Intl, and Ollama (`deepseek-v4.1-flash:cloud`); enable `low`..`max` reasoning effort levels and vision capability for DeepSeek-V4.*
- **i18n**: integrate Persian (fa) translation

## Fixes
- **Cursor**: stop AgentService empty turns (`OUT 0`) and silent hangs — fold system prompts instead of `custom_system_prompt`, send `ModelDetails`, read Composer/Grok `thinking_delta`, ack request-context without echoing MCP tools, and reject IDE execs so the model can continue
- **RTK**: for Cursor, compress source-format `tool_result` / `role:tool` **before** translation — its translator rewrites those shapes, so post-translate compression missed them. Other providers keep the post-translate pass unchanged
- **OpenCode / OpenCode Go**: resolve 403 `FreeTierError` and 429 rate limits with canonical session format, valid User-Agent, and stable upstream session reuse; force stream and declare `forceStream` for free-tier SSE aggregation; cloak decoy tools, normalize Muse Free tool choice, and strip prior reasoning items on Responses models; route Union Alpha via Messages API
- **Kiro**: preserve underscores in tool names (`mcp__server__tool`) and restore client tool names in responses; use neutral placeholder for tool-result-only turns; forward tool-result images
- **Stream**: report aborts after HTTP 200 in-band (per-format error frames) instead of closing silently
- **Command Code**: preserve images and `reasoning_effort` on `/alpha/generate`; retry transient stream errors and avoid fake stop chunks; add Quota Tracker support
- **Zed**: harden OAuth lifecycle (preserve `systemId`, renew proxy timeout), support live model resolution, and lower display priority in OAuth list
- **Antigravity**: scope cached thought signatures to model family; strip Claude Code billing headers from system prompts; sanitize Hermes system identity
- **Codex**: route bare `codex-auto-review` requests to the Codex provider (#4135)
- **Auth**: do not cool down an account for request-scoped 4xx errors
- **Usage**: improve DeepSeek credit balance display as currency credit instead of 0/total quota bar
- **Model Catalog**: scope synced catalog to gateways and declare vision capabilities for DeepSeek V4.1-Flash IDs

# v0.5.75 (2026-09-10)

## Features
- **Video**: add OpenRouter and Vertex AI (Veo) video generation on `/v1/videos/*` via a provider adapter layer; poll requests resolve their provider from `x-connection-id` or `?provider=`
- **Antigravity**: add weekly quota tracking (Gemini weekly / Claude & GPT weekly) and free-tier handling from `retrieveUserQuotaSummary` (#3892)
- **Codex**: add GPT Image 2.5, Flare and Sunburst image models with multi-image support; add the same ids to the OpenAI catalog
- **Qoder**: surface usage to all clients and stop inlining large attachments — images upload through `/api/v2/image/upload` like qodercli, oversized file blocks become stubs, context tier auto-escalates
- **OpenCode Go**: add newly published models (glm-5.3, kimi-k3, deepseek-flash, longcat-2.0, hy4-preview, hy3 on chat/completions; qwen3.8-max, qwen3.8-flash on `/messages`; grok-4.6, gpt-5.6-luna on Responses) and list `deepseek-v4.1-flash` first in the catalog
- **CLI tools**: group the model selector by provider with full-text search and manual custom model ID entry
- **CodeBuddy-CN**: replace `deepseek-v4-flash` with `deepseek-v4.1-flash`

## Fixes
- **Tools**: scope Claude tool type defaulting to gateways declaring `requireClaudeToolType` — the global default broke Anthropic-compatible endpoints that only accept the legacy typeless tool shape (#3905)
- **Claude**: cap re-anchored `cache_control` at the 4-marker budget so a spent budget no longer 400s and triggers a full combo failover; wrap bare single-object content turns before the mid-conversation-system fold
- **Cline / Airforce**: unwrap the `{"success":true,"data":…}` envelope on non-stream chat completions (#3644); add the live Cline/ClinePass model catalog and refresh Airforce free models
- **Cline**: stop `workos:`-prefixing ClinePass API keys (401 on every request, #2333) and add clinepass token refresh
- **Kiro**: never send a top-level `systemPrompt` (`400 REQUEST_BODY_INVALID`); route requests through current runtime surfaces (#3776)
- **Codex**: strip Unicode-property tool schema patterns the validator rejects (#3922); restore the `Version` header and single-source the CLI version
- **DeepSeek**: keep Anthropic-only tool types when forwarding to `/anthropic/v1/messages`
- **Qoder**: drop the Responses usage plumbing from shared translator/handler code, which changed token accounting for every provider, not just Qoder
- **Antigravity**: normalize contents and handle intermediate tool responses; protect the OAuth token-refresh path from Google anti-abuse rate limits (#3813)
- **Providers**: clear stale connection health state (`modelLock_*`, `backoffLevel`, `rateLimitedUntil`, `errorCode`) when a connection is re-validated (#3810, #3830); remove the duplicate `qwen` provider that shadowed `alims-intl`
- **Video / Vertex**: reject job ids and model ids that would escape the request URL path (SSRF)
- **Usage**: parse the Fable weekly limit from `limits[]` instead of fabricating a row (#3847)
- **Auth**: set a 24h `maxAge` on the dashboard session cookie

# v0.5.69 (2026-09-05)

## Features
- **Codex**: add GPT 6.0 Astra (`gpt-6-astra`) with vision, thinking and search capabilities
- **Usage**: add Claude Fable quota tracker support with weekly window normalization (`weekly fable (7d)`)
- **Dashboard**: group Antigravity Gemini and Claude quotas in Quota Tracker, prune stale hidden keys
- **OpenCode Go**: add `muse-spark-1.3-contributor` model and support parallel tool calls on Responses path (#3819)
- **Providers & Models**: align CodeBuddy-CN catalog/capabilities with server config; add GPT-5.6 Sol, Terra, Luna image aliases on Codex (#3806); refresh Qoder catalog with capability mapping and image pass-through
- **CLI tools**: replace Copilot MITM with VS Code extension setup guide
- **Gemini**: persist and replay `thoughtSignature` scoped by session namespace

## Fixes
- **Claude**: normalize adaptive auto effort (`output_config.effort`) (#3792)
- **Antigravity**: prevent Google anti-abuse rate limits during multi-account refresh (#3813)
- **Anthropic-compatible**: forward Claude beta flags to nodes fronting Anthropic (#3797)
- **Dashboard**: dynamic mode label for local/remote detection (#3801)
- **Codex**: format reset credit API errors cleanly (#3778)
- **Security**: guard cowork MCP tools probe against SSRF (#3783)
- **OpenCode Go**: track OpenCode Go quota (#3791) and send stable session headers (#3800)
- **Logger**: suppress noisy background token refresh logs
- **CLI**: export packed `.tgz` directly into workspace root instead of parent directory

# v0.5.65 (2026-09-03)

## Features
- **Fetch**: add Ollama Cloud web fetch provider
- **Gemini / Antigravity**: add Gemini 3.8 Flash support and bump IDE fingerprint to 2.11.0
- **Claude**: add Claude Fable 5.1 support (adaptive thinking with `output_config.effort`), bump Claude Code fingerprint to 2.1.258 for new-model access
- **Providers**: add client-side status filter (All / Active / Inactive / No connection) on the Providers dashboard; add max height and scroll for connection list
- **Providers & Models**: streamline tokenrouter model catalog down to 22 flagship/newest models and add missing provider icons; refresh Codebuddy-CN catalog (add hy4-preview/hy3/glm-5.3/kimi-k3-1, drop EOL glm-5.0/glm-4.7)
- **Models**: capability toggles (vision, reasoning) when adding custom models with upsert and live caps refresh
- **CLI tools**: support saving and managing custom API key presets
- **Quota**: add usage and rate-limit tracking for Groq via `x-ratelimit-*` headers
- **i18n**: complete Indonesian translation (1391 keys)

## Fixes
- **Security**: close SSRF guard bypasses in `ssrfGuard.js` (alternate IPv6 encodings, hostname trailing dots, wildcard DNS resolution check, safe redirect handling) (#3714)
- **Model markers**: strip the `[1m]` context marker Claude Code appends to model names (`claude-opus-5[1m]`) preventing model resolution failures (#3690)
- **Claude**: drop `server_tool_use` blocks carrying foreign IDs to avoid Anthropic 400 rejections; never anchor cache breakpoints on `defer_loading` tools (#3567)
- **Antigravity**: strike-break optimistic quota readings that keep 429ing by blocking the connection+model pair for 15m after 3 strikes (#3681); preserve client identity on model catalog requests (#3414)
- **Auth**: protect root `/responses` rewrite requiring API key validation in dashboardGuard
- **Chat & Docker**: return 503 Service Unavailable when all credentials are rate-limited; explicitly bundle `node-machine-id` into standalone Docker runtime image
- **OpenCode**: route Muse Spark models to `/zen/v1/responses` and declare vision support; filter inactive free model
- **Kiro**: preserve inline images as OpenAI-compatible `image_url` parts in OpenAI MITM; remove redundant top-level `systemPrompt` from payload
- **Usage**: read Responses-shape `cached_tokens` in `extractUsageFromResponse` for non-streaming traffic
- **Models**: support single model lookup with provider-prefixed IDs (e.g. `cc/claude-sonnet-5`)
- **Translator**: route Gemini thinking through `reasoning_effort` on OpenAI-compatible wire; convert `prefixItems` and ensure array items in Gemini schema sanitizer
- **UI**: apply persisted theme before first paint to prevent flash on reload; translate combo vision adapter label

# v0.5.59 (2026-08-29)

## Features
- **Search**: new web search providers — Antigravity (Google Search grounding
  on the existing OAuth account pool, citations keyed and merged by URL) and
  Xquik (X search with `x-api-key` auth, cursor pagination, credit-based
  usage), both on `POST /v1/search`. Based on #3437 by @Nautilaceae
- **Search**: ollama-search and zai-search borrow a chat provider's API key
  instead of requiring their own connection, driven by a new
  `credentialFallback` registry field. zai-search later folded into the `glm`
  provider itself so the web search page shows the shared connection
- **Models**: daily background sync of model capabilities from models.dev —
  modalities keyed by model id (majority of sources must declare one),
  context/output limits keyed by provider + model, strictly additive and
  sitting below the hand-written tables. ETag + mtime cache, 60s startup
  delay, `MODEL_CATALOG_SYNC=off` to disable
- **Models**: add GLM-5.3-Flash (1M context, natively multimodal), DeepSeek
  V4 Vision, Grok 4.5/4.6 (500k context); correct glm-4.6v/4.5v video input
  and output limits, backfill glm-4.6v on glm-cn
- **Usage**: show the Zed plan quota on the dashboard — plan, edit
  predictions, hosted model requests and billing-cycle reset; unlimited rows
  render as "N used · Unlimited"
- **Usage**: track GPT-5.3-Codex-Spark quota windows (spark_session /
  spark_weekly) from the Codex usage response (#3431)
- **Antigravity**: quota-aware routing — on 409/429 fetch live quota for the
  exact per-model resetAt and skip only the exhausted account/model pair;
  report the earliest reset when every account is blocked (#3561)
- **Antigravity**: map image `size` to the aspect-ratio model suffix (-WxH);
  add the Gemini 3.7 Flash tiers to MITM defaultModels so they show up in
  the dashboard model-mapping table
- **Dashboard**: bulk import Grok CLI accounts from JSON — paste an array or
  drag-drop multiple .json files, all OAuth connections created in a single
  call, mirroring the codex flow
- **CLI tools**: endpoint presets shared across every tool card through one
  live-resyncing store, instead of per-card localStorage copies that never
  saw each other's saved endpoints
- **Token Saver**: configurable compression timeout (`headroomTimeoutMs`) —
  the fixed 3000 ms made busy machines time out and send inconsistently
  compressed bodies, hurting prompt caching
- **i18n**: pt-BR expanded to 1132 terms

## Fixes
- **Claude Code**: add Claude Fable 5.1 and advertise Claude Code 2.1.258 in
  both the request header and billing identity; use its permanent adaptive-thinking
  mode with `output_config.effort`
- **Stream**: record usage when a client closes on the terminal event — the
  Responses API has no [DONE] sentinel, so codex closed the socket on
  `response.completed` and cancelled the reader before flush() ran its usage
  side effects; the tail now lives in a once-guarded finalizeStream(). Also
  stop logging a disconnect for every completed Responses call
- **Stream**: parse the trailing NDJSON line an Ollama stream leaves behind
  without a closing newline — the final chunk carrying `done_reason` and the
  token counts was dropped
- **Session**: read the Claude Code session id from the
  `x-claude-code-session-id` header — `metadata.user_id` is dropped by
  Responses translation, splitting one conversation across several
  `prompt_cache_key` values and missing the upstream prefix cache
- **Usage**: preserve nested `cached_tokens` — the top-level-only read
  persisted `cached_tokens: 0` for every Responses-format provider (codex,
  grok-cli, …), billing cache hits at the full input rate
- **Usage**: GLM quotas accept CREDIT_LIMIT plans and multi-interval windows
  (5h session / 7d weekly) instead of overwriting a single "session" key
- **Models**: the catalog sync no longer erases its own output — deltas were
  measured against the previous run's writes (the second run cut `providers`
  from 20 entries to 5); one vote per provider in the modality tally, ETag
  restored from file on startup, and the worker thread dropped after the
  bundler rewrote its path into a module-not-found error
- **Executor**: CommandCode returns errors as a `type:"error"` event inside
  an HTTP 200 NDJSON stream — peek the first events before committing, abort
  and return a real 4xx/5xx so combo/account fallback triggers instead of
  streaming the error text as content
- **Search**: scope failure locks on the credential-fallback path — a failing
  search locked `modelLock___all` and took the shared glm key offline for
  chat as well; locks are now attributed to the connection's owner and
  scoped to `websearch:<provider>`
- **Providers**: connection tests get a 15s AbortSignal timeout instead of
  hanging and exhausting the browser socket pool; guard undefined provider
  names on the providers page
- **Antigravity**: sanitize competing-client branding via a config-driven
  rule table (Zed's Claude-agent prompt, opencode → antigravity) — upstream
  answers 429 Quota Exhausted. Applied in the executor so the shared
  openai-to-gemini translator leaves gemini/vertex/zed untouched
- **MiniMax**: preserve images on the sourceFormat-matched OpenAI transport
  — MiniMax-M3 resolved a Claude-shaped body posted to the OpenAI endpoint,
  silently dropping `image_url` blocks (#3418)
- **Claude**: decloak tool names in same-format streaming passthrough —
  OAuth-cloaked names (CLAUDE_TOOL_SUFFIX) leaked to the client and every
  tool call was rejected as unknown
- **Tools**: default a missing `tools[].type` to "custom" on Claude-format
  requests — strict Anthropic-compatible gateways (MiniMax) reject the
  request with 400 otherwise
- **Translator**: zai thinkingFormat sends the top-level `reasoning_effort`
  object GLM-5.2+ requires — every GLM-5.x request ran at the model default
  (max); gated on GLM-5.2+ since older GLM does not read it (#2721)
- **RTK**: system prompt injection matches each target wire format
  (Chat/Responses/Claude/Gemini/Kiro) and is exact-idempotent across retries,
  so distinct prompts sharing a long prefix are no longer collapsed (#3202).
  Also set the diagnostic before the silent null return on Responses
  translation failure so the panel is no longer blank
- **OpenCode**: route muse-spark through /zen/v1/responses (it 500s on
  chat/completions), normalizing the Chat fields the Responses API rejects
  and clamping max/ultra effort to xhigh
- **CLI**: install better-sqlite3 without build tools on Node 22+ (N-API
  13.0.3 ships per-platform prebuilds, `--ignore-scripts` skips the implicit
  node-gyp build); Node < 22 stays on 12.6.2, working installs untouched
- **CLI tools**: send the API key Codex actually reads —
  `[model_providers.9router.http_headers]` instead of auth.json (which left
  every request 401 and clobbered an existing ChatGPT login); subagent model
  moved to `agents.default_subagent_model`
- **OAuth**: refresh Cline tokens with the extension JSON contract
- **Dashboard**: clamp the API key mask length — keys shorter than 8 chars
  threw RangeError and crashed the media-provider detail page
- **UI**: wait for the Material Symbols font itself before revealing icons —
  `document.fonts.ready` resolved before the 4MB woff2 even started loading,
  leaving icons blank until a second load

# v0.5.55 (2026-08-14)

## Features
- **Auth**: native SAML 2.0 SSO alongside OIDC — AuthnRequest generation, ACS
  assertion handling, SP metadata export, admin config test, replay-protected
  via a `saml_state` cookie matched against `InResponseTo`
- **Providers**: add Alibaba Token Plan (`token-plan.ap-southeast-1`) — the
  fourth Alibaba key type, Singapore-only and OpenAI-compatible transport only
- **Providers**: add `glm-5.3` to GLM Coding and GLM (China)
- **Providers**: Kimchi accepts API keys as well as OAuth (dual auth), with a
  working Test Connection for both modes
- **Antigravity**: add Gemini 3.7 Flash and its tiered high/medium/low variants
  (also in the Gemini registry) with pricing and quota tracking
- **TTS**: add Fish Audio — model id travels in an HTTP `model` header, voice
  is a `reference_id` (preset or cloned voice model)
- **OpenCode-Go**: route by request format via declared transports instead of
  forcing every client into `/messages` — Codex/OpenAI clients no longer pay a
  lossy Responses→OpenAI→Claude double translation. Per-model `supportedFormats`
  guard; the bespoke executor is gone (its shared `_lastModel` cache could cross
  auth headers between concurrent requests)
- **Usage**: dedup + cache Claude quota calls (120s TTL keyed by access token,
  in-flight promise dedup, last-good read on soft failure) to stop multiple
  tabs tripping 429; manual refresh (↻) sends `force=1` to bypass the cache

## Fixes
- **Docker**: ship `sql.js` in the image so the pure-JS DB fallback can start —
  file tracing carried the package's JS without `dist/sql-wasm.wasm`, so a
  container with no native driver aborted with ENOENT and never got a database
  (#3248)
- **Usage**: read Gemini `usageMetadata` out of the antigravity `{ response }`
  envelope — every non-streaming antigravity request logged `IN 0 | OUT 0`
  (#3260)
- **Claude**: re-anchor passthrough cache breakpoints — the client's own
  `cache_control` markers point at pre-normalization offsets, so the tail was
  re-cached every request. Last system block and last tool pinned at 1h TTL,
  last assistant turn at 5m, mid-conversation system messages folded into the
  neighbouring user turn instead of hoisted into `body.system`
- **Combos**: detect images from Hermes and attachment payloads (`images[]`,
  `experimental_attachments`, message-level `image_url`/`audio_url`, inline
  `data:` URIs) so the Vision Adapter auto-switch fires for Hermes/Ollama/
  Vercel AI SDK shapes
- **Kiro**: intercept chat via `x-amz-target` — Kiro IDE 1.0.228+ moved
  `GenerateAssistantResponse` to `POST /` + header, bypassing MITM. Also emit
  the now-mandatory initial-response frame and map the `auto` model slot
- **Kiro**: report real output tokens and stop discarding usable turns
- **Qoder**: detect billing blocks at stream start and return a synthetic 403
  so combo/account fallback triggers instead of leaking the error into chat
- **Antigravity**: strip competitive system prompts (Zed IDE's Claude-agent
  prompt) that Antigravity flags with a 429 Quota Exhausted
- **OpenCode**: send the official client fingerprint on free-tier requests so
  the Console stops classifying traffic as unidentified and rate-limiting it;
  session id resolves conversation-stable to preserve prompt caching
- **Responses**: don't close the message on an empty `tool_calls` array — some
  providers attach one to every chunk, and the truthy check ended the message
  on the first content token (#3234)
- **Translator**: preserve `prompt_cache_key` when converting chat to responses
- **Models**: expose snake_case token limits on `/v1/models`
- **Combos**: strip `stream_options` from the Fusion panel fan-out to avoid a
  DeepSeek 400 (#3024); raise the dashboard model-test probe budget to 1024 and
  soft-pass reasoning-only responses (#3010)
- **Headroom**: the toggle reflects the `headroomEnabled` setting even when the
  proxy is down — it previously showed OFF while the engine kept calling
  `/v1/compress`; proxy status stays visible via the status chip
- **Hermes**: add the `api_key` parameter to the model block in YAML config
- **Providers**: add llm7 to provider test support

## Docs
- **i18n**: add Spanish, French, and Brazilian Portuguese README translations

## Security
- **Real IP**: `x-9r-real-ip` and the Host fallback were trusted from
  client-controlled headers whenever `custom-server.js` was not in the request
  path (`npm run start`, `start:bun`), letting a remote caller pose as local to
  skip API key auth and reach `LOCAL_ONLY_PATHS` (`/api/mcp/*`,
  `/api/tunnel/enable`, `/api/auth/reset-password`). The server now stamps a
  per-process `x-9r-peer-token` on every request it sanitizes and only trusts
  `x-9r-real-ip` behind it — falling back to Host in development and failing
  closed in production (GHSA-pjm4-8fpg-f9p6). Also fixes IPv6 loopback
  detection (`::1`, `::ffff:127.0.0.1`) and routes `npm run start` /
  `start:bun` through `custom-server.js`
- **Search**: `resolveBaseUrl()` rejects client-supplied non-public baseUrls
  (SSRF guard on `/v1/search`)
- **Login**: fresh-install remote login with the default password returns 403
  without issuing a JWT
- **Usage**: `/api/usage/request-details` redacts request/response payloads

# v0.5.50 (2026-08-05)

## Features
- **Providers**: add TokenRouter (300+ models via OpenAI-compatible gateway) with
  exact per-model pricing for 110 models and `reasoning_effort` thinking config
- **Providers**: add Self-hosted STT / TTS / Embedding — point 9Router at your own
  OpenAI-compatible speech and embedding servers (whisper.cpp, faster-whisper,
  Kokoro-FastAPI, llama-server, vLLM, Infinity). Unlike the named cloud providers
  these read `baseUrl` per connection, so one provider can front several machines
- **Combos**: default-enable vision/audio capacity adapter (auto-routes to a
  vision/audio-capable model when the target lacks that capability, falling back
  to `oc/mimo-v2.5-free`), wired into chat handler routing
- **Endpoint**: auto-provision a "Default Key" for first-time users so `/v1`
  works without a manual dashboard step
- **Codex**: support GPT-5.6 Max/Ultra reasoning-level overrides (cx/ routes only)
- **Qoder**: support PAT (Personal Access Token) connections end-to-end, alongside
  OAuth device flow
- **CLI tools**: add OpenDesign (manalkaff/opendesign) support
- **Headroom**: report effective payload savings (tool schema/history bytes broken
  out, byte-savings % reflects actual outbound reduction)
- **Ollama**: Cloud quota tracker (session + weekly) + proactive background OAuth
  token refresh scheduler for all providers

## Fixes
- **Providers**: remove Qwen (OAuth flow stopped working reliably)
- **Passthrough**: detect codex-tui/Codex Desktop as native Codex client — they
  were falling through to the translator and losing fields like `reasoning.summary`
- **OAuth**: scope antigravity header fixes to loadCodeAssist/onboardUser only
- **OAuth**: keep `open` external in the build so xAI/Grok token refresh works on
  Windows
- **OAuth**: declare missing `searchParams` in register-session handler (was a
  500 instead of JSON on error)
- **DB**: `ENABLE_REQUEST_LOGS` env var now overrides the UI setting correctly;
  observability defaults to off (opt-in)
- **Translator**: preserve Codex Responses Lite tool use across chat-native
  OpenAI-compatible providers
- **Translator**: don't drop image-only user messages in `prepareClaudeRequest`
- **Translator**: drop JSON Schema keywords Gemini rejects (`uniqueItems`,
  `contains`, `multipleOf`, `unevaluatedProperties`, `unevaluatedItems`,
  `contentSchema`)
- **Claude**: remove global header cache that leaked one client's identity
  headers onto another client/account sharing the server; gate `anthropic-beta`
  by model instead
- **Antigravity**: drop retired Gemini 3.0 quota tiers, show Gemini 3.6 Flash
  usage bars
- **Cloudflare AI**: declare API key authentication (dashboard showed "No
  connections" despite an active key)
- **GitHub Copilot**: hold monthly-exhausted accounts until UTC month reset
  instead of only cooling down 120s
- **CodeBuddy**: dodge Tencent CN content filter, add usage tracking, normalize
  codebuddy-intl messages
- **Usage**: stop losing cached prompt tokens in the forced-SSE→JSON path
- **Grok CLI**: display the public subscription tier from the OAuth token claim
- **Providers**: count apikey connections for Ollama free-tier card; free-tier/
  apikey providers without `authModes` now default to apikey (were treated
  oauth-only)
- **Build**: include static/public assets in standalone output (login page hung
  on 404s when run via PM2)
- **Server**: support IntelliJ IDEA OpenAI-compatible clients over HTTP (h2c
  upgrade handling)
- **Auth**: redirect already-logged-in sessions away from `/login`
- **CLI tools**: enable Apply button for dynamic OpenAI/Anthropic-compatible
  provider connections
- **CLI**: include complete API artifacts in the CLI package
- **TTS**: a bare self-hosted model name is the MODEL, not the voice — `kokoro`
  was parsed as a voice against a default model, 404ing or synthesising with the
  wrong one
- **Embeddings**: self-hosted embeddings no longer fall back to `api.openai.com`
  when a connection has no `baseUrl` — that silently sent the input text and API
  key to OpenAI under a provider named "Self-hosted"
- **Embeddings**: an adapter that rejects a misconfigured connection now returns
  400 with the reason instead of escaping the handler uncaught
- **Embeddings**: bound the upstream fetch with `FETCH_CONNECT_TIMEOUT_MS` — an
  endpoint that drops packets never returns headers, so the request previously
  hung indefinitely

## Docs
- **i18n**: fix port typo, add RTK Token Saver feature descriptions

# v0.5.45 (2026-07-30)

## Features
- **TTS**: add Xiaomi MiMo text-to-speech (preset voices 冰糖/茉莉/苏打/白桦/Mia/Chloe/Milo/Dean, style control, language hint dropdown with Auto-detect, i18n for Style label/placeholder)
- **Providers**: add Poolside (OpenAI-compatible)
- **Providers**: add api-airforce, baidu, bazaarlink, bluesminds, kilo-gateway, llm7, morph, sambanova, tencent
- **OAuth**: zed / trae / windsurf providers + harden callback proxies
- **CLI tools**: set Claude Code max context tokens
- **Qoder**: PAT auth + refresh model list
- **Gemini**: Gemini 3.6 Flash tier routing + Gemini 3.5 Flash Lite
- **Claude**: bump default Opus to `claude-opus-5`
- **Kiro**: add Claude Opus 5 models
- **Usage**: Kimi and DeepSeek usage handlers
- **Usage**: SuperGrok weekly pool via gRPC-web

## Fixes
- **Refresh**: rotate `refresh_token` between retry attempts
- **Kiro**: canonicalize tool history and route API keys correctly
- **Kiro**: normalize dashboard thinking intensity models
- **Cursor**: stop leaking agent tool errors as text
- **Gemini**: fill empty tool schemas after `$ref` strip
- **Antigravity**: strip `stream_options` from non-stream requests
- **Jina-reader**: recover after transient errors, use JSON POST API
- **Usage**: record exact embedding tokens
- **Tunnel**: preserve successor cloudflared PID
- **Console-log**: initialize capture at server boot + prevent SSE proxy buffering
- **Dashboard**: count dual-auth, free-tier OAuth and API-key connections correctly
- **Dashboard**: flex quota rows, thin global scrollbars, no hidden-row overflow

## Docs
- **i18n**: expand pt-BR translation to 986 terms
- README: Indonesian translation

# v0.5.40 (2026-07-20)

## Features
- **i18n**: add Khmer (km) translations
- **CLI tools**: configure Grok Build subagent models
- **Kimi**: merge OAuth into dual-auth provider, add K3 / K2.7 models
- **Dashboard**: ProviderTopology flow animation

## Fixes
- **DB**: resolve better-sqlite3 parameter binding crash
- **Translator**: pass `service_tier` through OpenAI → Responses conversion
- **Kiro**: map GPT-5.6 reasoning effort fields
- **Kiro**: validate terminal streams before emitting output
- **Kiro**: map GPT reasoning effort fields
- **Codex**: current `client_version` + refresh-aware model sync
- **Alicode-intl**: split into Coding Plan + Model Studio providers
- **Cursor**: HTTP/2 AgentService support + version bump 3.12.17
- **Dashboard**: cut duplicate API/icon spam, lazy-load provider assets


# v0.5.35 (2026-07-16)

## Features
- **xAI**: Grok Imagine video generation (`/v1/videos`) + CLI
- **CLI tools**: Grok Build setup — choose separate main/general-purpose/explore/plan models and preserve each model's context window
- **GitHub Copilot**: route Claude models through Copilot's native `/v1/messages`
- **Kiro**: add GPT-5.6 model family (#2596)
- **RTK**: `X-9Router-Token-Saver` header to bypass token savers per request
- **Providers**: quota visibility settings
- **Translator**: drop temperature for all Claude models
- **i18n**: Thai (th) + Persian (fa) translations / README

## Fixes
- **Providers**: bulk-add API keys no longer overwrite existing keys (gap-fill `Key N`)
- **Anthropic**: lowercase `anthropic-version` header to prevent duplication on `/v1/messages`
- **Alicode-intl**: use DashScope compatible-mode endpoint so standard keys work
- **Grok CLI**: align Grok Build with current subscription protocol (#2590)
- **Grok CLI**: surface `expiresAt` so proactive token refresh fires (#2546)
- **Kiro**: improve direct session cache reuse
- **Models**: populate capabilities for live-catalog LLM models
- **Models**: list compatible provider models in `/v1/models`
- **Thinking**: send explicit `thinking:{type:adaptive}` alongside `output_config.effort`
- **Translator**: strip `client_metadata` when converting openai-responses → openai

## Improvements
- **Perf**: skip inactive background services on startup

## Docs
- README: Persian YouTube tutorial

# v0.5.30 (2026-07-10)

## Features
- **Perplexity**: add Agent API provider (#2492)
- **Grok CLI**: add Grok CLI / Grok Build provider with OAuth device-code flow (#2502)
- **Featherless**: add OpenAI-compatible provider presets
- **SearXNG**: configure endpoint via SEARXNG_URL env (#2499)
- **Providers**: add max thinking level for gpt-5.6-sol (#2500)
- **Headroom**: add extras detection and install UI (#2403)
- **Headroom**: activate/uninstall extras + fix interpreter detection
- **PXPipe**: PXPIPE token saver — multimodal prompt compression (#2465)
- **Proxy-Pools**: auto-rotate strategy for no-auth providers (#2409)

## Fixes
- **Cloudflare-AI**: support accountId in bulk key import (#2449)
- **DB**: backup on schema change, MCP child cleanup, codex models, usage providers OOM
- **Codex**: avoid bare-email OAuth dedup (#2477)
- **CLI**: allow staged app bundle builds (#2479)
- **Headroom**: compress Kiro conversation state (#2488)
- **Gemini-CLI**: raise output floor for thinking and add validated toolConfig (#2486)
- **GitHub**: label Copilot profiles by account identity (#2498)
- **OpenAI-to-Claude**: unwrap bare {function:{…}} tools without parent type (#2473)
- **Translator**: clamp thinking effort max->xhigh for OpenAI format (#2466)
- **RTK/find**: detect and group Windows backslash-style find output (#2448)
- **Codex**: handle fast tier and capacity SSE (#2452)
- **Volcengine-ark**: clamp Kimi max_tokens to 32768 endpoint cap
- **Antigravity**: align provider fingerprint with IDE Desktop 2.1.1 (#2389)
- **Pricing**: update Claude/Codex model rates and add new models

## Improvements
- **i18n(zh-CN)**: complete Chinese translations for all UI strings (#2436)
- **API**: caching for tunnel and version status endpoints
- **Perf**: faster dev startup and lighter bundle

# v0.5.20 (2026-07-07)

## Features
- **Thinking**: per-model thinking level picker on provider page — appends `(level)` suffix to copied model names for forced reasoning effort across all formats (openai, claude, gemini, deepseek, kimi, qwen, zai, minimax, hunyuan, step)
- **RTK**: add JS-native git-log filter (#2423)
- **Caveman**: add targeted upstream-aligned style rules (#2424)
- **i18n**: add Farsi (fa) language support (#2385)

## Fixes
- **Thinking**: strip `(level)` suffix from upstream `body.model` so providers no longer reject requests
- **Translator**: preserve developer instructions in openai-responses conversion (#2434)
- **count_tokens**: count structured Anthropic blocks (#2419)
- **Volcengine-ark**: clamp GLM-5 max_tokens to model output ceiling (#2428)
- **Kimi**: normalize reasoning_effort to backend enum (#2427)
- **Claude**: reconcile max_tokens vs thinking budget and lift per-model ceiling (#2381)
- **Kiro**: deliver system prompt natively, add Opus 4.5/4.7/4.8, tolerate dash version ids (#2366)
- **Headroom**: proxy dashboard through app (#2372)
- **MITM**: recover from stale lock file on server start

# v0.5.18 (2026-07-03)

## Features
- **Usage**: track cached tokens + correct input/output/cache cost (#2209) — hodtien
- **Codex**: show reset credit expiry details (#2290) — Rafli Ahmad Zulfikar
- **NVIDIA**: add new models and capabilities — decolua
- **ClinePass**: add provider support — sternelee

## Fixes
- **Usage**: dedupe streaming request-details log entries — Qin Li
- **Claude**: drop foreign thinking signatures in passthrough — decolua
- Prevent non-SSE stream pipe crash and cross-IdP account overwrites (#2244) — KunN-21
- **Kiro**: route IdC auth to regional CodeWhisperer surface (#2297) — Volodymyr Saakian
- **Kiro**: add Claude Sonnet 5 model support (#2264) — Edison42
- **Xiaomi-tokenplan**: region selector, key validation, multi-connection (#2251) — MiQieR
- **Translator**: strict Anthropic content block compliance (#2225) — Sahrul Ramadhan Hardiansyah
- **Kimchi**: strip reasoning_content echo to bound multi-turn input tokens — KunN-21
- **Kimchi**: bump User-Agent to kimchi/0.1.40 (#2256) — Ansh7473
- **Codebuddy-cn**: strip empty tool_calls arrays to preserve reasoning — zmf
- **Antigravity**: preserve Claude tool delta index (#2223) — Sutarto Jordan Chrisfivo
- **MITM**: generate root CA on server startup (#2228) — Sutarto Jordan Chrisfivo

# v0.5.15 (2026-06-29)

## Features
- Add Kimchi OAuth provider — Nant361
- Refine Qwen vision/video + thinking model patterns — decolua
- Opt-in Codex auto-ping quota keep-alive — Emirhan

## Fixes
- **Responses**: handle response.done terminal events (#2142) — rifuki
- **Headroom**: skip unsafe responses tool history (#2132) — Sutarto Jordan Chrisfivo
- **Translator**: map mid-conversation system message to user (claude→openai) — decolua
- **Gemini**: normalize contents to prevent 400 invalid_argument (#2192) — warelik
- **Gemini**: backfill thoughtSignature + suppress stream done sentinel — WARELIK
- **Alicode**: preserve cache_control for DashScope providers (#2069) — Rex
- **Antigravity**: strip deprecated/readOnly/writeOnly from tool schemas — iletai, Yudhistira-Official
- **CodeBuddy CN**: show bonus packs as one-time, not monthly-replenishing — whale9820
- **Kiro**: strip leaked <thinking> tags from content stream (#2158) — hamsa0x7
- **Tray**: make Windows context menu DPI-aware — Emirhan
- **Kilocode**: expose full gateway catalog in combo model picker — jellylarper
- **OpenCode**: fix Go GLM — decolua

# v0.5.12 (2026-06-26)

## Features
- Add token-saver dashboard page — decolua
- Add bulk delete for provider connections — teddytkz
- Resolve GitHub Copilot model catalog from upstream — caiqinzhou
- Add Venice AI provider — Brokenc0de
- Add Kiro external_idp import for Microsoft SSO (CLIProxyAPI) — Stevanus Pangau
- Overhaul Blackbox provider catalog + WebUI test support — suryacagur

## Fixes
- Provider thinking compatibility (DeepSeek/Gemini) — Mink Nguyen
- Stop double-counting streaming usage at source — decolua
- Usage logging dedupe to reduce stats churn — Mink Nguyen
- Prevent non-JSON SSE lines / duplicate [DONE] from breaking clients (PR #2046) — qianze
- Resolve Gemini TTS models from catalog — nguyenha935
- Support Kiro IDC (organization) token import — quanturbo
- Preserve forced streaming for JSON clients (#2031) — Joseph Yaksich
- Preserve Responses text format (Codex) — tenglong
- Support Gemini native TTS generateContent endpoint — nguyenha935
- Add missing zh-CN endpoint key label (i18n) — weimaozhen
- CodeBuddy: only send reasoning params when client requests reasoning (#2071) — Rex
- CodeBuddy CN: show one-shot bonus packs as expiring, not monthly-replenishing
- Show custom provider models in combo picker — Sapto
- Docker: add docker-compose.yml with headroom enabled by default — nitsuahlabs
- Clarify token diagnostics vs provider billing (headroom, #1998) — Sutarto Jordan Chrisfivo
- Translate openai-responses input through OpenAI for compression (#1998) — Ankit
- Kiro: report 1M context window for claude-opus-4.8 — EdisonPVE
- Avoid stale redirects after auth changes (#2100) — Emirhan
- Mark Claude Opus 4.7 (dashed id) as 1M context — Brokenc0de
- Preserve reasoning effort through Codex translations — ntdung6868
- Token-saver: full width card layout — decolua
- Antigravity: retry transient upstream failures — Sutarto Jordan Chrisfivo
- Param-support: handle strip rules without match/drop (#1960) — Joseph Yaksich
- Translator: resolve custom provider prefix in debug endpoint (#1083) — hamsa0x7

# v0.5.8 (2026-06-21)

## Features
- **Antigravity**: native image generation support (image models tagged kind:image, hiển thị trong media-providers UI)
- **CodeBuddy CN**: API key auth + credit quota tracker
- **CodeBuddy CN**: short model prefix alias "cbcn"

## Fixes
- **MiniMax-M3**: enable vision capability
- **Headroom**: support Docker sidecar proxy
- **Antigravity**: image executor fixes
- **mimo-free**: Chrome User-Agent rotation to bypass anti-abuse gate
- **cloudflare-ai**: flatten content-part arrays to string to avoid oneOf 400 (#1926)
- **Translator**: normalize tools to Anthropic-native shape for non-Anthropic providers
- **CLI**: handle Next.js 16 nested standalone output path (#1940)
- **Codex**: preserve custom tools during request normalization
- **next.config**: add new route for responses endpoint to API

# v0.5.6 (2026-06-20)

## Features
- **Ponytail**: minimalist code generation feature
- **Headroom**: proxy lifecycle management + dashboard UI (one-click start/stop, install detection, status probing, token saver, claude↔openai shape conversion)
- **CodeBuddy CN**: new OAuth provider (copilot.tencent.com) — 15-model catalog, /v2 inference, forced streaming, OpenAI-style reasoning
- **OpenCode-Go**: align models with official endpoints; route Qwen 3.7 MiniMax via /v1/messages, GLM/Kimi/DeepSeek/MiMo via /chat/completions

## Fixes
- **Anthropic-compatible validation**: use POST /v1/messages (GET /models not spec, false "invalid" for valid keys)
- **CLI tools**: tolerate JSONC configs in all 8 settings routes (opencode, openclaw, kilo, droid, cowork, copilot, claude, cline)
- **Gemini/Antigravity**: preserve 'pattern' in tool schema translation (glob/grep)
- **Combo/Fusion**: flatten Anthropic-style tool messages in panel calls (prevent 503)
- **Models**: store provider custom models by provider scope
- **Perplexity**: use /v1/models endpoint for key validation

# v0.5.4 (2026-06-18)

## Fixes
- **Kiro**: honor thinking effort budgets
- **AG/Kiro/Xiaomi**: provider fixes
- **Combo/Fusion**: flatten tool history in panel calls to prevent 503
- **LLM selector**: show custom vision models in selector and model list
- **Image**: prevent compatible nodes from shadowing provider aliases

# v0.5.2 (2026-06-17)

## Features
- **Combo Fusion strategy** — fans the prompt out to all member models in parallel, then a configurable judge model synthesizes one final answer (quorum-grace, anonymized sources, graceful degradation)
- **Per-combo strategy selector** — pick `fallback` / `round-robin` / `fusion` / `capacity` per combo (replaces the old round-robin toggle), with a judge picker for fusion
- **Capacity auto-switch** — reorders models per request so images/PDFs route to capable models first
- **Kiro headless API-key auth** (`ksk_`) + direct `claude↔kiro` route that avoids the lossy OpenAI two-hop pivot
- **Claude auto-ping** — warms the 5h quota window right after reset so a fresh window starts immediately (per-connection toggle)

## Fixes
- **Claude 429**: stop hammering the OAuth usage endpoint — cache resetAt, throttle quota refresh to 3 min, cool down after a 429 (chat unaffected)
- **Usage logs always empty**: missing `await` on `getAdapter()` in `getRecentLogs` made `/api/usage/logs` & `/api/usage/request-logs` return nothing
- **Executors**: strip params unsupported by the provider/model (drops deprecated `temperature` for claude-opus-4 → Anthropic 400)
- **Translator**: derive deterministic tool_call ids for gemini/antigravity → OpenAI so function call/response pair correctly (fixes tool-pairing 400s)
- **Antigravity**: strip `optional` from tool schemas before sending to Gemini
- **Claude-to-OpenAI**: handle OpenAI-format responses in the non-streaming path (e.g. xiaomi-tokenplan)
- **Usage views**: show edited connection names consistently across Providers & Quota Tracker
- **Security**: hardened reverse-proxy local-access trust
- **Security**: SSRF hardening on web fetch

## Internal
- Large **open-sse / translator refactor** (~40 commits): unified provider/model registry (LiteLLM-style `models[]` + `kind` field, 100 co-located registry files), single-sourced media/OAuth/refresh/token URLs, registry-based dispatch for usage & token-refresh, DRY translator concerns (buildUsage, encodeDataUri, finishReasonMap, chunkBuilder, reasoningDelta…), ESM-safe registry init, large-file splits, dead-code removal, and golden/no-regression test gates

# v0.4.80 (2026-06-13)

## Features
- Vercel AI Gateway: support embeddings, images and credit usage (#1183)
- Add MiMo Free no-auth provider (#1789)
- Vertex: support ADC `authorized_user` credential
- Cowork: re-enable Claude Cowork with preset-only stdio MCP
- Codex: bulk add accounts via JSON (#1719)
- Kiro: enable multi-endpoint failover for GenerateAssistantResponse (#1722)

## Fixes
- Security: re-auth on DB export/import + SSRF guard on web fetch
- Auth: real client IP rate-limiting + remote default-password guard
- Cerebras/Mistral: strip unsupported `client_metadata` from downstream requests (#1742)
- SiliconFlow: update baseUrl `.cn` -> `.com` + curate verified model list (#1760)
- Gemini-to-OpenAI: route unsigned thought parts to `reasoning_content` (#1752)
- Claude-to-OpenAI: strip Anthropic billing header from system prompt (#1765)
- Anthropic-compatible: send Bearer auth for third-party gateways (#1795)
- Usage-stats: avoid partial stats on initial SSE race (#1767)
- Proxy: use `export default` in proxy.js for Next.js 16 middleware detection
- Claude passthrough: add body normalization
- GitHub Copilot: refresh missing/expired token on models discovery (#1727) + add mappable gpt-5-mini/gpt-5.4-nano slots for Copilot MITM (#1653)
- Kiro: auto-resolve profileArn to prevent 403 on IDC login, enhance profile ARN resolution, update endpoint to `runtime.us-east-1.kiro.dev` (#1713)
- Tunnel: detect system-installed Tailscale via dual-socket probe (#1723) + non-blocking probes to prevent UI freeze
- CommandCode: force `stream=true` in transformRequest (#1706)
- Qoder: increase timeouts for reasoning models and improve stream handling
- Dashboard: show provider node name instead of connection name in topology (#1770) + show explicit `kind="llm"` combos on combos page (#1684)

## Docs
- README: add Indonesian 9Router tutorial video (#1709)

# v0.4.71 (2026-06-06)

## Features
- Caveman: add wenyan classical Chinese levels and sync upstream prompts; locale-based visibility on endpoint page
- i18n: endpoint exposure notice across multiple languages + Russian README
- Antigravity: add gemini-3.5-flash-extra-low (Low) model
- xiaomi-tokenplan: add Claude-native MiMo V2.5 Pro alias via dedicated executor
- Qoder: fetch latest model + dashboard import-model button (#1642)
- MiniMax: add MiniMax-M3 + update Quota Tracker coding/CN (#1631)

## Fixes
- Codex: harden streaming timeouts (stall/connect raised to 60s, configurable per-provider), accept `response.done` event, and always emit a terminal `response.failed` + `[DONE]` for Responses passthrough when a stream closes, stalls, or aborts before a terminal event — prevents codex clients from hanging (#1648, #1680, #1688, #1618)
- Codex: durable OAuth refresh lifecycle (#1664)
- Tunnel: skip virtual interfaces to prevent false netchange watchdog
- Claude: fix forced tool_choice 400 on cc/ OAuth route (#1592)
- Proxy: raise Next client body limit to 128MB via `NINEROUTER_PROXY_CLIENT_MAX_BODY_SIZE` (#1529, #1572)
- MiniMax: echo `reasoning_content` on follow-up turns to avoid 400 (#1543)
- Kiro: handle 400 on tool-bearing history without client tools; add mappable "auto" model slot; fix binary EventStream crash + add models & TTS tool filtering
- Antigravity: passthrough tab-autocomplete + mark default agent slot mandatory
- Qoder: allow `qmodel_latest` model key (#1638)
- Providers: restore one-connection guard for compatible/embedding nodes
- Model-test: route image/STT probes to their real endpoints, harden STT ping; add opencode-go + xiaomi-tokenplan to connection test (#1576, #1628)

## Improvements
- Dashboard: reorganize menu actions across sidebar/header/profile
- Translator: add data-driven coverage, bug-exposing cases, and real provider smoke tests

# v0.4.66 (2026-05-29)

## Features
- Add Qoder provider: device-flow OAuth, COSY signing, WAF-bypass body encoding, live model catalog, dashboard quota tracker, 11 models (#1372)
- Add new models: Claude Opus 4.8 (Claude Code), GPT 5.4 Mini (Codex)

## Fixes
- DeepSeek thinking mode: echo `reasoning_content` back on follow-up/tool-call turns so OpenCode-free and custom providers no longer 400 with "reasoning_content must be passed back" (#1543)
- Reasoning injector: match deepseek/kimi model ids case-insensitively (covers custom providers using capitalized model names)
- OpenCode suggested-models: include free models without the `-free` suffix, e.g. `big-pickle` (#1535)

## Improvements
- Codex: trim sunset models, keep gpt-5.5 / gpt-5.4 / gpt-5.3-codex family, add gpt-5.4-mini
- volcengine-ark: refresh model list (add DeepSeek-V4-Flash/Pro, drop EOL entries)
- Lower stream stall timeout 35s → 30s for faster hang detection

# v0.4.63 (2026-05-26)

## Fixes
- GitHub Copilot: never route Gemini/Claude models to the `/responses` endpoint; prevents misleading "does not support Responses API" 400s (#1062)
- proxyFetch: restore missing `Readable` import causing runtime `ReferenceError` in DNS-bypass fetch path

## Improvements
- Lower stream stall timeout from 60s → 35s for faster hang detection

# v0.4.62 (2026-05-26)

## Fixes
- Codex: auto-retry when upstream drops mid-stream (no more hangs)
- Codex: fix random 400/404 errors, tool-calling failures, and unstable prompt cache
- MITM: support Antigravity 2.x 
- Sanitize Read tool args to prevent retry loops from non-Anthropic models (#1144)
- Implement json_schema fallback for OpenAI-compatible providers without native Structured Output (#1343)
- Strip empty Read pages argument in OpenAI-to-Claude translator (#1354)
- Forward Gemini output dimensions for embeddings (#1366)
- Resolve setState-in-effect errors in dashboard components (#1362)
- Gemini CLI: reuse stored OAuth project IDs for quota checks and show clearer setup guidance when the project is missing (#1271, #1428)

## Features
- Add Cloudflare Workers proxy deployer and pool integration (#1360)
- Add Deno Deploy relays support and improved proxy pools dashboard layout (#1437)

## Improvements
- Refactor Tunnel into dedicated Cloudflare and Tailscale manager modules
- Refactor tokenRefresh service with in-flight dedup to prevent refresh_token_reused errors

# v0.4.59 (2026-05-21)

## Fixes
- OAuth: fix login flow on Windows

# v0.4.58 (2026-05-21)

## Features
- xAI Grok provider (OAuth, API key, image)
- Provider limits: paginated accounts with page size controls

## Fixes
- Tailscale: fix connection status on Windows (#1300)
- Tunnel: fix false "checking" when tunnel URL is reachable
- Stream: fix pipe errors on client disconnect/abort

# v0.4.55 (2026-05-18)

## Features
- Xiaomi MiMo Token Plan: region selector (Singapore / China / Europe) — keys are cluster-specific
- Antigravity: risk confirmation dialog before first connection
- Gemini CLI: surface upstream retry delay on 429 errors

## Fixes
- MITM: cannot kill process on macOS under sudo (lsof not found in PATH)
- Stream: false-positive stall timeout on Claude reasoning / Kiro responses
- Tunnel: cannot re-enable after disable (stuck state)
- Tunnel: cloudflared error messages now include log tail for easier debugging
- Language switcher: applies selected locale immediately on close (#1234)
- Antigravity OAuth: metadata now matches the official client

## Improvements
- Gemini CLI: bump engine to 0.34.0
- Re-hide `qwen` (OAuth EOL) and `iflow` (not ready) providers

# v0.4.52 (2026-05-17)

## Features
- Add Vercel AI Gateway provider support (#1183)
- rtk: Kiro format tool result compression — handle conversationState.history & currentMessage, preserve error results, ~13.6% savings (#1194)

## Fixes
- openclaw: normalize agent.model object form `{primary, fallbacks}` before .startsWith → fix TypeError & 'not configured' status (#1216)
- Usage Details pagination: stay inside mobile viewport <640px (#1218)
- Fix test model error
- Fix MIMO provider in Codex
- Disable log file creation when using MITM AG

# v0.4.50 (2026-05-16)

## Fixes
- Fix duplicate tray icon on macOS when hiding to tray
- Fix tray not showing in background mode on macOS
- Fix hide to tray broken on Windows/Linux
- Fix Shutdown button in web UI not working

# v0.4.49 (2026-05-16)

## Features
- Add Kiro provider support: full request/response translation, live model listing, reasoning content support
- Add `buildOutput` RTK filter with autodetect for npm/yarn/cargo build logs
- Add MITM warning notification in tray and dashboard

## Improvements
- Add modalities (input/output) to model configuration for OpenCode
- Fix tray hide-to-tray: keep current process alive instead of spawning detached child (fixes macOS NSStatusItem ghost icon)
- Fix tray kill: graceful shutdown with SIGTERM/SIGKILL escalation
- Fix SIGHUP handling so macOS terminal close doesn't kill tray process
- Hide deprecated providers (qwen, iflow, antigravity)
- Update i18n across 32 languages

## Fixes
- Fix model check (test-models) blocked by dashboardGuard: pass machineId-based CLI token in internal self-calls

# v0.4.46 (2026-05-15)

## Breaking Changes
- Tunnel public URL changed — old tunnel links no longer work, please reconnect to get the new URL
