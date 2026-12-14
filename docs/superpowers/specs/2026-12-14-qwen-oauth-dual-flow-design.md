# Qwen provider: fix OAuth 405 and support both qwen.ai login flows

Date: 2026-12-14
Status: proposed (awaiting approval)

## Intent

`/login qwen-ai` in pi fails with HTTP 405. Restore login, and support both
qwen.ai account types: the free tier (1,000 requests/day) and the paid
Qwen Subscription (Plus/Pro), matching qwen-code v0.30.0's current flow.

## Root cause (verified live)

The Aliyun WAF in front of qwen.ai returns a 405 HTML page when a request
has no `User-Agent` or a blocked one (e.g. `curl/*`). With any other UA
(`node`, `Bun/*`, `QwenCode/*`, browser) both device-code endpoints return
200. The provider's OAuth requests set no UA (`index.ts`:
`startDeviceFlow`, `pollForToken`, `refreshQwenToken`). Plain Node fetch
passes because undici sends `node` by default; the failing pi session
evidently sent a blocked/absent UA. An explicit UA removes the dependency
on runtime defaults.

## Goals

- Login works for free accounts (existing legacy device flow, kept).
- Login works for paid Plus/Pro accounts via qwen-code v0.30.0's
  subscription device flow.
- Token refresh works for both; existing stored free-tier credentials
  keep working unchanged.
- Every OAuth HTTP request carries an explicit `User-Agent`.

## Non-goals

- Dashscope API-key path (`DASHSCOPE_API_KEY`) — untouched.
- Purchase/paywall polling UI (qwen-code polls for plan activation; pi
  login fails with a pointer instead — see calls below).
- Subscription `/models/scenes` thinking-strength catalogs; only `/models`.
- Cross-session credential file locking (pi owns credential storage).

## Approaches considered

1. **Minimal UA fix only** — keeps free tier, ~5 lines, but no paid-plan
   support. Rejected by user: wants both.
2. **Port subscription flow only** — literal parity with current
   qwen-code, but drops free-tier users (subscription inference requires
   Plus/Pro; `AuthDialog.tsx isPaidPlan`). Rejected by user: wants both.
3. **Support both** (chosen by user). Two structures were possible:
   two provider entries (`qwen-ai` + `qwen-subscription`), or one entry
   that asks at login. Chosen: **one entry with a login-time select** —
   pi 1.10's compat callbacks implement `onSelect` (verified in
   `interactive-mode.js` / `provider-composer.js`), and it keeps a single
   provider identity and model list.

## Design

### Login (`loginQwen`)

1. If `callbacks.onSelect` exists, ask: "How do you want to sign in to
   qwen.ai?" with options `free` ("Free tier — 1,000 requests/day") and
   `subscription` ("Qwen Subscription — paid Plus/Pro plan").
   - Returns `undefined` (user cancelled) → abort login.
   - `onSelect` absent (older pi) → default to `free`.
2. Run the chosen flow. Store a `flow: "free" | "subscription"` marker in
   the returned credentials (pi persists extra fields;
   `OAuthCredentials` has an index signature). Credentials without a
   marker (already stored) are treated as `free`.

### User-Agent (user decision)

Use the same UA the qwen-code agent uses:
`QwenCode/0.30.0 (${process.platform}; ${process.arch})` — the format
from qwen-code `provider/default.ts:108` and
`subscription-session.ts:549`, version pinned to the reference checkout
(v0.30.0). Applied to every OAuth request (both flows), the model-catalog
fetch, and the provider's inference headers (replacing the current
`pi-qwen-provider` value in `QWEN_PROVIDER_CONFIG.headers`).

### Free flow (existing, fixed)

Unchanged except: add the qwen-code UA above to the device/code,
token-poll, and refresh requests. Endpoints, PKCE, client_id
`f0304373b74a44d2b584a3fb70ca9e56`, scope, `portal.qwen.ai/v1` base and
`resource_url`/`enterpriseUrl` handling stay as they are.

### Subscription flow (ported from qwen-code v0.30.0)

Source: `packages/core/src/qwen/subscription-oauth-client.ts`,
`oauth-config.ts`, `subscription-session.ts`,
`subscription-content-generator.ts` in `/home/lsk/src/red55/tmp/qwen-code`.

- Device code: `POST https://auth.qwen.ai/api/oauth/device/code`, form
  `client_id=qwen-code-cli`, `scope=model:invoke profile:read`. No PKCE.
  UA header, 30 s timeout. Response: `device_code`, `user_code`,
  `verification_uri`, `verification_uri_complete`, `expires_in`,
  `interval` (seconds).
- Auth URL shown via `callbacks.onAuth`: built like qwen-code's
  `getQwenSubscriptionAuthorizationUrl` —
  `https://chat.qwen.ai/authorize?user_code=<code>&client=cli&entry=qwen_code&paywallScene=cli`.
- Token poll: `POST https://auth.qwen.ai/api/oauth/token`, form
  `grant_type=urn:ietf:params:oauth:grant-type:device_code`, `client_id`,
  `device_code`. Honor server `interval`; `400 authorization_pending` →
  keep polling; `400 slow_down` → interval += 5 s; `429`/`5xx` → backoff
  `max(interval, delay*2, Retry-After)`; other errors → fail. Deadline =
  `expires_in`; abort signal honored.
- Plan gate: `GET https://auth.qwen.ai/api/oauth/userinfo` (Bearer).
  `member_type` must be `plus` or `pro` (case-insensitive); otherwise
  login fails: "No active Qwen Subscription (plan: <type>). Choose the
  free tier, or activate a plan at
  https://chat.qwen.ai/?memberPlan=qwen_code".
- Credentials: `access`, `refresh`, `expires` (expires_in minus 5-min
  buffer, as today), `flow: "subscription"`, `plan: <member_type>`.
- Refresh: `POST .../api/oauth/token`, form `grant_type=refresh_token`,
  `client_id=qwen-code-cli`, `refresh_token`. UA header. `400/401` →
  error telling the user to `/login qwen-ai` again.
- API base: `https://api.qwen.ai/compatible-mode/v1` (fixed; no
  `resource_url` in this flow).

### Models and base URL (`modifyModels`, `session_start`)

- `flow === "subscription"`: baseUrl =
  `https://api.qwen.ai/compatible-mode/v1`. Fetch
  `GET <base>/models` (Bearer + UA) after login and on session_start;
  map `data[]` → `ProviderModelConfig`: `id`, `name` = `display_name`,
  `contextWindow` = `context_window_tokens`, `input` = text (+ image if
  `input_modalities` includes image), `reasoning` = `thinking_strength`
  present, cost zeros, `maxTokens` fallback as today. On fetch failure
  keep the static default list (existing `getDefaultModels`).
- `flow === "free"` / unmarked: current behavior unchanged.
- Welcome message: mention plan for subscription, free tier otherwise.

### Housekeeping

- Version 1.0.4 → 1.1.0; README: login choice, subscription requirement,
  both flows documented.
- Single-file structure kept (`index.ts`), matching repo convention.

## Calls made by the builder (correctable)

- One provider entry + `onSelect`, not two entries (pi 1.10 supports it;
  older pi falls back to free flow).
- Gate subscription login on `member_type` plus/pro instead of qwen-code's
  purchase-polling UI — pi's login dialog has no equivalent surface.
- Static default model list as the subscription fallback catalog.
- Store `plan` alongside `flow` for the welcome message (non-secret).

## Verification

- New `node --test` suite (Node 24 runs the TS directly; type-only
  imports are erased, no deps needed) with stubbed `fetch` and a stub
  `pi`/callbacks: select dispatch + fallback, qwen-code-format UA on
  every OAuth request, poll error/backoff handling, plan gate, refresh
  dispatch by marker, legacy credentials without marker, model mapping.
- Live smoke: device/code POST to both endpoints returns 200 (already
  verified during analysis; re-run after implementation).
- Manual end-to-end: user runs `/login qwen-ai` for each account type
  (browser approval required; cannot be automated here).

## Risks

- The exact UA seen by the WAF in the user's failing pi session was not
  reproduced (plain Node fetch passes). Explicit UA is the deterministic
  fix based on measured WAF behavior; if 405 persists, capture the
  failing request headers next.
- Free-tier inference quota is server-side policy; device endpoint
  liveness does not guarantee the quota still exists. End-to-end login
  check will show it.