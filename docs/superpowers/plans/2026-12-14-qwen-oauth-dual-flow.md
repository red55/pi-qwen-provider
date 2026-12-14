# Qwen OAuth Dual-Flow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the `/login qwen-ai` HTTP 405 (qwen.ai WAF blocks requests without a proper User-Agent) and support both qwen.ai login flows: the legacy free tier and qwen-code v0.30.0's paid subscription device flow.

**Architecture:** Single-file pi provider extension (`index.ts`). One provider entry (`qwen-ai`) asks free-vs-subscription at login via pi's `onSelect` compat callback; the chosen flow is stored as a `flow` marker in the OAuth credentials, and refresh / base-URL / model-catalog logic dispatches on it. Credentials without a marker (stored before this change) are treated as free.

**Tech Stack:** TypeScript run directly by Node 24 native type stripping (no build step, no runtime deps; `import type` is erased). Tests: `node --test` with stubbed `globalThis.fetch` and `node:test` mock timers. Reference source: qwen-code v0.30.0 checkout at `/home/lsk/src/red55/tmp/qwen-code`.

**Spec:** `docs/superpowers/specs/2026-12-14-qwen-oauth-dual-flow-design.md`

## Global Constraints

- Node `>=20` engines floor stays; tests run on Node 24 via `node --test "test/**/*.test.ts"` (verified: directory args do NOT discover `.ts` tests on this Node; glob form and cwd discovery do). No new dependencies, no build step, no lockfile.
- Single-file provider: all product code in `index.ts`; tests in `test/oauth.test.ts`.
- User-Agent on EVERY OAuth request (both flows), the model-catalog fetch, and provider inference headers: `` `QwenCode/0.30.0 (${process.platform}; ${process.arch})` `` (exact format, version pinned to the reference checkout).
- Free flow unchanged except UA + `flow: "free"` marker: endpoint `https://chat.qwen.ai/api/v1/oauth2/device/code` / `.../token`, client_id `f0304373b74a44d2b584a3fb70ca9e56`, scope `openid profile email model.completion`, PKCE S256, `portal.qwen.ai/v1` default base, `resource_url` → `enterpriseUrl` handling.
- Subscription flow: auth base `https://auth.qwen.ai/api/oauth`, client_id `qwen-code-cli`, scope `model:invoke profile:read`, NO PKCE; API base `https://api.qwen.ai/compatible-mode/v1` (fixed).
- Subscription plan gate: `member_type` must be `plus` or `pro`, case-insensitive.
- Credential extra fields: `flow: "free" | "subscription"`, `plan` (subscription only, the raw `member_type`). Unmarked stored credentials = free.
- Expires buffer: `Date.now() + expires_in * 1000 - 5 * 60 * 1000` (both flows, as today).
- Dashscope API-key path (`DASHSCOPE_API_KEY`) untouched.
- Version `1.0.4` → `1.1.0`.
- Work on branch `2026-12-14-qwen-oauth-dual-flow` (created from `main`); commit after each task; do NOT push or merge.
- Test copy rules: exact error-message substrings asserted in tests are the user-visible copy — implement them verbatim.

## Review Focus

Failure modes the spec implies that are easy to ship broken; each is pinned by a test in the owning task:

1. **WAF 405 HTML body** on device/code (non-JSON error page) → login throws a readable error containing the status, never a JSON-parse crash. (Task 2 test)
2. **Non-JSON 200 from the token endpoint** (WAF interstitial) → poll throws a readable error instead of crashing or looping forever. (Task 3 test)
3. **`userinfo` 200 with missing/empty `member_type`** → plan gate rejects with the plan-gate message, no crash. (Task 3 test)
4. **Server `interval` missing / 0 / negative** → poll falls back to 5 s, never a tight loop. (Task 3 test)
5. **Refresh response without a rotated `refresh_token`** → previous refresh token preserved. (Task 4 test)

---

### Task 1: Test harness + User-Agent fix

**Files:**
- Create: `test/oauth.test.ts`
- Modify: `index.ts` (constants block; `startDeviceFlow`, `pollForToken`, `refreshQwenToken` headers; `QWEN_PROVIDER_CONFIG.headers`)

**Interfaces:**
- Consumes: existing `index.ts` default export `async (pi: ExtensionAPI) => void`; registered config shape `{ baseUrl, apiKey, api, headers, models, oauth: { name, login, refreshToken, getApiKey, modifyModels } }`.
- Produces (test helpers later tasks reuse, all in `test/oauth.test.ts`):
  - `captured: CapturedRequest[]` where `CapturedRequest = { url: string; method: string; headers: Record<string, string> /* lowercased keys */; body: URLSearchParams }`
  - `route(match: (url: string, body: URLSearchParams) => boolean, respond: (req: CapturedRequest) => Response | Promise<Response>): void`
  - `json(status: number, data: unknown, headers?: Record<string, string>): Response`
  - `loadProvider(): Promise<{ config: any; handlers: Record<string, (...args: any[]) => any> }>` — calls the default export with a stub pi capturing `registerProvider` config and `on(event, fn)` handlers
  - `loginCallbacks(overrides?: Record<string, unknown>): { authInfos: any[]; callbacks: any }` — callbacks has `onAuth` (records into `authInfos`), `signal: undefined`, plus overrides
  - `stubFreeLogin(): void` — routes legacy device/code + token (success on first poll)
  - `UA_PATTERN = /^QwenCode\/0\.30\.0 \(.+; .+\)$/`
  - `useFakeTimers(t): { flush(): Promise<void>; tick(ms: number): Promise<void> }` — `t.mock.timers.enable({ apis: ["setTimeout", "Date"] })`; `tick` = sync `t.mock.timers.tick(ms)` then `await new Promise(r => setImmediate(r))` (verified pattern on this Node; `tickAsync` does NOT exist)
- Produces (product): `const QWEN_USER_AGENT = \`QwenCode/0.30.0 (${process.platform}; ${process.arch})\`` in `index.ts`.

- [ ] **Step 1: Write the failing tests** — create `test/oauth.test.ts` with the harness below and three tests.

Harness (write verbatim; later tasks append tests and extend `stubSubscriptionLogin` in Task 2):

```ts
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import extension from "../index.ts";

interface CapturedRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: URLSearchParams;
}
type Route = {
	match: (url: string, body: URLSearchParams) => boolean;
	respond: (req: CapturedRequest) => Response | Promise<Response>;
};

let captured: CapturedRequest[] = [];
let routes: Route[] = [];
const realFetch = globalThis.fetch;

function json(status: number, data: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "Content-Type": "application/json", ...headers },
	});
}
function route(match: Route["match"], respond: Route["respond"]): void {
	routes.push({ match, respond });
}

beforeEach(() => {
	captured = [];
	routes = [];
	globalThis.fetch = (async (input: any, init: any = {}) => {
		const url = String(input);
		const body = new URLSearchParams(typeof init.body === "string" ? init.body : "");
		const headers: Record<string, string> = {};
		for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
		const req: CapturedRequest = { url, method: init.method ?? "GET", headers, body };
		captured.push(req);
		const r = routes.find((x) => x.match(url, body));
		if (!r) return new Response("no route", { status: 599 });
		return r.respond(req);
	}) as typeof fetch;
});
afterEach(() => {
	globalThis.fetch = realFetch;
});

async function loadProvider() {
	let config: any;
	const handlers: Record<string, (...args: any[]) => any> = {};
	const pi = {
		registerProvider: (_id: string, cfg: any) => { config = cfg; },
		on: (event: string, fn: (...args: any[]) => any) => { handlers[event] = fn; },
	};
	await extension(pi as any);
	return { config, handlers };
}

function loginCallbacks(overrides: Record<string, unknown> = {}) {
	const authInfos: any[] = [];
	return {
		authInfos,
		callbacks: {
			onAuth: (info: any) => { authInfos.push(info); },
			signal: undefined,
			...overrides,
		} as any,
	};
}

function stubFreeLogin(): void {
	route((u) => u === "https://chat.qwen.ai/api/v1/oauth2/device/code", () =>
		json(200, {
			device_code: "free-device-1", user_code: "FREE1234",
			verification_uri: "https://chat.qwen.ai/authorize",
			verification_uri_complete: "https://chat.qwen.ai/authorize?user_code=FREE1234&client=qwen-code",
			expires_in: 900,
		}));
	route((u, b) => u === "https://chat.qwen.ai/api/v1/oauth2/token" && b.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code", () =>
		json(200, {
			access_token: "free-access-1", refresh_token: "free-refresh-1",
			token_type: "Bearer", expires_in: 3600, resource_url: "https://portal.qwen.ai/v1",
		}));
}

const UA_PATTERN = /^QwenCode\/0\.30\.0 \(.+; .+\)$/;

function useFakeTimers(t: any) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const flush = () => new Promise<void>((r) => setImmediate(r));
	return {
		flush,
		async tick(ms: number) { t.mock.timers.tick(ms); await flush(); },
	};
}
```

Tests:

```ts
test("free login sends qwen-code User-Agent on device/code and token requests", async () => {
	stubFreeLogin();
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks();
	const cred = await config.oauth.login(callbacks);
	assert.equal(cred.access, "free-access-1");
	const oauthReqs = captured.filter((r) => r.url.startsWith("https://chat.qwen.ai/api/v1/oauth2/"));
	assert.ok(oauthReqs.length >= 2);
	for (const r of oauthReqs) assert.match(r.headers["user-agent"], UA_PATTERN);
});

test("free refresh sends qwen-code User-Agent", async () => {
	route((u, b) => u === "https://chat.qwen.ai/api/v1/oauth2/token" && b.get("grant_type") === "refresh_token", () =>
		json(200, { access_token: "free-access-2", refresh_token: "free-refresh-2", token_type: "Bearer", expires_in: 3600 }));
	const { config } = await loadProvider();
	const cred = await config.oauth.refreshToken({ access: "old", refresh: "free-refresh-1", expires: 0 });
	assert.equal(cred.access, "free-access-2");
	assert.match(captured.at(-1)!.headers["user-agent"], UA_PATTERN);
});

test("provider inference headers use qwen-code User-Agent", async () => {
	const { config } = await loadProvider();
	assert.match(config.headers["User-Agent"], UA_PATTERN);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test "test/**/*.test.ts"`
Expected: 3 FAIL — `user-agent` header undefined / `pi-qwen-provider` does not match `UA_PATTERN`.

- [ ] **Step 3: Implement the UA fix in `index.ts`**

Add to the constants block:

```ts
const QWEN_USER_AGENT = `QwenCode/0.30.0 (${process.platform}; ${process.arch})`;
```

Add `"User-Agent": QWEN_USER_AGENT` to the request headers in `startDeviceFlow`, `pollForToken`, and `refreshQwenToken` (all three fetch calls). In `QWEN_PROVIDER_CONFIG.headers`, replace `"pi-qwen-provider"` with `QWEN_USER_AGENT`. Nothing else changes.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test "test/**/*.test.ts"`
Expected: 3 PASS.

- [ ] **Step 5: Commit**

```bash
git add test/oauth.test.ts index.ts
git commit -m "Fix OAuth 405: send qwen-code User-Agent on all OAuth requests; add test harness"
```

---

### Task 2: Login flow selection + subscription login (happy path)

**Files:**
- Modify: `index.ts` (constants; `loginQwen` becomes dispatcher; old body renamed `loginQwenFree`; new `loginQwenSubscription`, `startSubscriptionDeviceFlow`, `pollSubscriptionToken`, `getSubscriptionUserInfo`)
- Test: `test/oauth.test.ts` (append; add `stubSubscriptionLogin` helper)

**Interfaces:**
- Consumes: Task 1 harness (`route`, `json`, `loadProvider`, `loginCallbacks`, `stubFreeLogin`, `UA_PATTERN`, `captured`); existing `abortableSleep(ms, signal?)`.
- Produces:
  - Constants: `QWEN_SUBSCRIPTION_AUTH_BASE = "https://auth.qwen.ai/api/oauth"`, `QWEN_SUBSCRIPTION_CLIENT_ID = "qwen-code-cli"`, `QWEN_SUBSCRIPTION_SCOPE = "model:invoke profile:read"`, `QWEN_SUBSCRIPTION_API_BASE = "https://api.qwen.ai/compatible-mode/v1"`.
  - `loginQwen(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials>` — dispatcher (same export-internal name as today).
  - `loginQwenFree(callbacks): Promise<OAuthCredentials>` — today's `loginQwen` body, returns credentials with `flow: "free"` added.
  - `loginQwenSubscription(callbacks): Promise<OAuthCredentials>` — returns `{ refresh, access, expires, flow: "subscription", plan: <member_type> }`.
  - `pollSubscriptionToken(deviceCode: string, intervalSeconds: number | undefined, expiresAt: number, signal?: AbortSignal): Promise<TokenResponse>` — Task 2 implements wait-then-POST and success return only; Task 3 adds error handling. Reuse `TokenResponse` interface; extend it with optional `scope?: string`.
  - `getSubscriptionUserInfo(accessToken: string, signal?: AbortSignal): Promise<{ member_type: string }>` — GET `${QWEN_SUBSCRIPTION_AUTH_BASE}/userinfo`, Bearer + UA.
  - Test helper `stubSubscriptionLogin(opts?: { interval?: number; memberType?: string; tokenResponses?: Array<() => Response> }): void` — routes device/code (device_code `sub-device-1`, user_code `ABCD-1234`, expires_in 900, interval `opts.interval ?? 0.05`), token (shifts through `tokenResponses` and REPEATS the last entry once exhausted; default `[success]` where success = access `sub-access-1`, refresh `sub-refresh-1`, Bearer, expires_in 3600, scope), userinfo (`member_type: opts.memberType ?? "plus"`, sub/name/email fields), and `GET https://api.qwen.ai/compatible-mode/v1/models` → `{ data: [{ id: "qwen3-max", display_name: "Qwen3 Max", context_window_tokens: 262144, input_modalities: ["text"], thinking_strength: [{ level: "high", budget_tokens: 8192 }] }] }`.

- [ ] **Step 1: Write the failing tests** — append to `test/oauth.test.ts`:

```ts
test("login asks free vs subscription and runs the subscription flow", async () => {
	stubSubscriptionLogin();
	const { config } = await loadProvider();
	let selectPrompt: any;
	const { callbacks, authInfos } = loginCallbacks({
		onSelect: async (p: any) => { selectPrompt = p; return "subscription"; },
	});
	const cred = await config.oauth.login(callbacks);
	assert.equal(selectPrompt.message, "How do you want to sign in to qwen.ai?");
	assert.deepEqual(selectPrompt.options.map((o: any) => o.id), ["free", "subscription"]);
	assert.equal(cred.flow, "subscription");
	assert.equal(cred.plan, "plus");
	assert.equal(cred.access, "sub-access-1");
	assert.equal(cred.refresh, "sub-refresh-1");
	assert.ok(cred.expires <= Date.now() + 3600 * 1000 - 5 * 60 * 1000 + 1000);
	const deviceReq = captured.find((r) => r.url === "https://auth.qwen.ai/api/oauth/device/code")!;
	assert.equal(deviceReq.body.get("client_id"), "qwen-code-cli");
	assert.equal(deviceReq.body.get("scope"), "model:invoke profile:read");
	assert.equal(deviceReq.body.get("code_challenge"), null);
	assert.match(deviceReq.headers["user-agent"], UA_PATTERN);
	assert.equal(authInfos[0].url,
		"https://chat.qwen.ai/authorize?user_code=ABCD-1234&client=cli&entry=qwen_code&paywallScene=cli");
	const tokenReq = captured.find((r) => r.url === "https://auth.qwen.ai/api/oauth/token")!;
	assert.equal(tokenReq.body.get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
	assert.equal(tokenReq.body.get("device_code"), "sub-device-1");
	assert.equal(tokenReq.body.get("code_verifier"), null);
	const userinfoReq = captured.find((r) => r.url === "https://auth.qwen.ai/api/oauth/userinfo")!;
	assert.equal(userinfoReq.headers["authorization"], "Bearer sub-access-1");
	assert.match(userinfoReq.headers["user-agent"], UA_PATTERN);
});

test("login without onSelect defaults to the free flow and marks credentials", async () => {
	stubFreeLogin();
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks();
	const cred = await config.oauth.login(callbacks);
	assert.equal(cred.flow, "free");
	assert.ok(captured.some((r) => r.url === "https://chat.qwen.ai/api/v1/oauth2/device/code"));
	assert.ok(!captured.some((r) => r.url.startsWith("https://auth.qwen.ai")));
});

test("selecting free runs the legacy flow", async () => {
	stubFreeLogin();
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks({ onSelect: async () => "free" });
	const cred = await config.oauth.login(callbacks);
	assert.equal(cred.flow, "free");
	assert.equal(cred.access, "free-access-1");
});

test("cancelled select aborts login before any request", async () => {
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks({ onSelect: async () => undefined });
	await assert.rejects(config.oauth.login(callbacks), /Login cancelled/);
	assert.equal(captured.length, 0);
});

test("select rejection propagates as login failure", async () => {
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks({ onSelect: async () => { throw new Error("User cancelled"); } });
	await assert.rejects(config.oauth.login(callbacks), /User cancelled/);
});

test("subscription device/code WAF 405 HTML fails with readable error", async () => {
	route((u) => u === "https://auth.qwen.ai/api/oauth/device/code", () =>
		new Response("<html><title>405</title></html>", { status: 405 }));
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	await assert.rejects(config.oauth.login(callbacks), /405/);
});
```

Add the `stubSubscriptionLogin` helper as specified in Interfaces (token route shifts through a copy of `tokenResponses`; once exhausted, repeats the LAST entry; default is a single success response).

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test "test/**/*.test.ts"`
Expected: new tests FAIL (no `onSelect` handling, no `auth.qwen.ai` requests, no `flow` marker); Task 1 tests still PASS.

- [ ] **Step 3: Implement selection + subscription happy path in `index.ts`**

- Add the four subscription constants (exact values in Interfaces).
- `loginQwen` dispatcher:

```ts
async function loginQwen(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	let choice = "free";
	if (typeof callbacks.onSelect === "function") {
		const selected = await callbacks.onSelect({
			message: "How do you want to sign in to qwen.ai?",
			options: [
				{ id: "free", label: "Free tier — 1,000 requests/day" },
				{ id: "subscription", label: "Qwen Subscription — paid Plus/Pro plan" },
			],
		});
		if (selected === undefined) throw new Error("Login cancelled");
		choice = selected;
	}
	return choice === "subscription" ? loginQwenSubscription(callbacks) : loginQwenFree(callbacks);
}
```

(Note: `OAuthLoginCallbacks` type imported from `@mariozechner/pi-ai` may not declare `onSelect`; access it via a local structural type or `(callbacks as any).onSelect` — pi 1.10 provides it at runtime. Prefer widening the local type over `any` casts where clean.)

- Rename today's `loginQwen` body to `loginQwenFree`; add `flow: "free"` to its returned credentials object.
- `startSubscriptionDeviceFlow(signal?)`: POST `${QWEN_SUBSCRIPTION_AUTH_BASE}/device/code`, `URLSearchParams` body `{ client_id: QWEN_SUBSCRIPTION_CLIENT_ID, scope: QWEN_SUBSCRIPTION_SCOPE }`, headers Content-Type/Accept/User-Agent; timeout via `AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])])`. On `!ok`: read text, throw `Device code request failed: ${status} ${text}` (same shape as free flow). Validate `device_code`, `user_code`, `verification_uri_complete`, positive finite `expires_in`; throw `Invalid device code response: missing required fields` otherwise.
- `loginQwenSubscription`: start device flow; compute `authUrl = \`https://chat.qwen.ai/authorize?user_code=${encodeURIComponent(deviceCode.user_code)}&client=cli&entry=qwen_code&paywallScene=cli\``; `callbacks.onAuth({ url: authUrl, instructions: \`Enter code: ${deviceCode.user_code}\` })`; `expiresAt = Date.now() + expires_in * 1000`; `pollSubscriptionToken(...)`; `getSubscriptionUserInfo(access)`; return `{ refresh: refresh_token || "", access, expires: Date.now() + expires_in * 1000 - 5 * 60 * 1000, flow: "subscription", plan: member_type }`.
- `pollSubscriptionToken` (happy path only for now): resolve interval — `Number.isFinite(intervalSeconds) && intervalSeconds > 0 ? intervalSeconds * 1000 : 5000`, NO minimum clamp (qwen-code honors small server intervals); loop while `Date.now() < expiresAt`: check abort (`Login cancelled`), `await abortableSleep(Math.min(intervalMs, expiresAt - Date.now()), signal)`, POST `${QWEN_SUBSCRIPTION_AUTH_BASE}/token` with `{ grant_type: QWEN_GRANT_TYPE, client_id: QWEN_SUBSCRIPTION_CLIENT_ID, device_code }` + UA headers; parse JSON; if `access_token` present return it. (Task 3 replaces the loop internals with full error handling.)
- `getSubscriptionUserInfo`: GET userinfo, headers Accept + UA + `Authorization: Bearer ${accessToken}`; `!ok` → throw `Userinfo request failed: ${status} ${text}`; return parsed JSON.
- In the registered `oauth.login` wrapper: after subscription login, cache models via `fetchSubscriptionModels(cred.access).catch(() => [])` — that function arrives in Task 5; for now keep the existing `fetchQwenModels` call for both flows (Task 5 rewires it).

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test "test/**/*.test.ts"`
Expected: all PASS (happy-path subscription test uses stub `interval: 0.05` → ~50 ms real wait).

- [ ] **Step 5: Commit**

```bash
git add index.ts test/oauth.test.ts
git commit -m "Add login-time flow selection and qwen-code subscription device flow (happy path)"
```

---

### Task 3: Subscription polling robustness + plan gate

**Files:**
- Modify: `index.ts` (`pollSubscriptionToken` error handling; `retryAfterMs` helper; plan gate in `loginQwenSubscription`)
- Test: `test/oauth.test.ts` (append)

**Interfaces:**
- Consumes: Task 2 `stubSubscriptionLogin({ interval, memberType, tokenResponses })`, `useFakeTimers`, `loginCallbacks`, `loadProvider`.
- Produces: `retryAfterMs(value: string | null): number | undefined` — seconds → ms, or HTTP-date → `Date.parse(value) - Date.now()`; non-finite → undefined; clamp ≥ 0 (port of qwen-code `subscription-oauth-client.ts retryAfterMs`).

Poll semantics (port of qwen-code `pollForToken`): `delay` starts at `intervalMs`; before each poll wait `min(delay, remaining)`; on `400 authorization_pending` → `delay = intervalMs`; on `400 slow_down` → `intervalMs += 5000; delay = intervalMs`; on `429` or `status >= 500` or network/timeout fetch errors → `delay = Math.max(intervalMs, delay * 2, retryAfterMs(header) ?? 0)`; any other error → throw. Deadline passed → throw `Device code expired. Please restart authentication.` Abort → `Login cancelled`.

- [ ] **Step 1: Write the failing tests** — append:

```ts
function subscriptionLogin(callbacks: any) {
	return loadProvider().then(({ config }) => config.oauth.login(callbacks));
}

const pending = () => json(400, { error: "authorization_pending" });
const subSuccess = () => json(200, { access_token: "sub-access-1", refresh_token: "sub-refresh-1", token_type: "Bearer", expires_in: 3600, scope: "model:invoke profile:read" });

test("poll waits out authorization_pending at the server interval", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [pending, pending, subSuccess] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);
	await timers.tick(5000);
	await timers.tick(5000);
	const cred = await p;
	assert.equal(cred.access, "sub-access-1");
	const polls = captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token");
	assert.equal(polls.length, 3);
});

test("slow_down increases the interval by 5s", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [
		() => json(400, { error: "slow_down" }), subSuccess,
	] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);  // first poll -> slow_down, interval becomes 10s
	await timers.tick(5000);  // t=10s: not enough
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 1);
	await timers.tick(5000);  // t=15s: second poll succeeds
	assert.equal((await p).access, "sub-access-1");
});

test("429 backs off honoring Retry-After", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [
		() => json(429, { error: "rate_limited" }, { "Retry-After": "30" }), subSuccess,
	] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);  // t=5s: poll 1 -> 429; delay = max(5s, 10s, 30s) = 30s
	await timers.tick(25000); // t=30s: still waiting
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 1);
	await timers.tick(5000);  // t=35s: poll 2 succeeds
	assert.equal((await p).access, "sub-access-1");
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 2);
});

test("expired_token fails with a clear message", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [() => json(400, { error: "expired_token" })] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);
	await assert.rejects(p, /expired/i);
});

test("access_denied fails with a clear message", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [() => json(400, { error: "access_denied" })] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);
	await assert.rejects(p, /denied/i);
});

test("deadline expiry fails even while pending", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [pending] }); // repeats pending forever
	route((u) => u === "https://auth.qwen.ai/api/oauth/device/code", () =>
		json(200, { device_code: "d", user_code: "U-1", verification_uri: "https://chat.qwen.ai/device", verification_uri_complete: "https://chat.qwen.ai/device?user_code=U-1", expires_in: 12, interval: 5 }));
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	for (let i = 0; i < 4; i++) await timers.tick(5000);
	await assert.rejects(p, /expired/i);
});

test("non-JSON token response fails with readable error", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [() => new Response("<html>405</html>", { status: 200 })] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);
	await assert.rejects(p, /invalid|token/i);
});

test("missing or zero server interval falls back to 5s", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 0 });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(1000);
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 0);
	await timers.tick(4000);
	assert.equal((await p).access, "sub-access-1");
});

test("free member_type is rejected with the plan-gate message", async () => {
	stubSubscriptionLogin({ memberType: "free" });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	await assert.rejects(subscriptionLogin(callbacks),
		/No active Qwen Subscription \(plan: free\)\. Choose the free tier, or activate a plan at https:\/\/chat\.qwen\.ai\/\?memberPlan=qwen_code/);
});

test("missing member_type is rejected by the plan gate", async () => {
	stubSubscriptionLogin();
	route((u) => u === "https://auth.qwen.ai/api/oauth/userinfo", () => json(200, { sub: "u1", name: "T", email: "t@e.com" }));
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	await assert.rejects(subscriptionLogin(callbacks), /No active Qwen Subscription/);
});

test("PRO member_type passes the gate case-insensitively", async () => {
	stubSubscriptionLogin({ memberType: "PRO" });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const cred = await subscriptionLogin(callbacks);
	assert.equal(cred.plan, "PRO");
});

test("abort signal cancels polling", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [pending] });
	const controller = new AbortController();
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription", signal: controller.signal });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	controller.abort();
	await assert.rejects(p, /cancelled/i);
});
```

Note on route precedence: `route()` finds the FIRST match; later `route()` calls for the same URL must take precedence. Change `routes.find` to search from the end (`[...routes].reverse().find(...)` or `findLast`) in the harness so overrides win. Make this harness change in this step (it keeps Task 1/2 tests green — they never register duplicate matches).

Note on the 429 test arithmetic: first poll at t=5000; backoff delay 30000 → second poll at t=35000; ticks 5000+25000+5000 reach exactly 35000.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test "test/**/*.test.ts"`
Expected: new tests FAIL (pending loop not implemented, no gate, no backoff); earlier tasks PASS.

- [ ] **Step 3: Implement in `index.ts`**

- Add `retryAfterMs` helper (signature in Interfaces).
- Replace `pollSubscriptionToken` loop internals with the full semantics from Interfaces: parse response text → JSON (catch → throw `Token request failed: invalid JSON response`); `!ok` branches: `400 authorization_pending` → `delay = intervalMs`, continue; `400 slow_down` → `intervalMs += 5000; delay = intervalMs`, continue; `429` / `>= 500` → `delay = Math.max(intervalMs, delay * 2, retryAfterMs(response.headers.get("Retry-After")) ?? 0)`, continue; `expired_token` → throw `Device code expired. Please restart authentication.`; `access_denied` → throw `Authorization denied by user.`; other → throw `Token request failed: ${error} - ${description}` (or status/text when no OAuth error). Wrap the fetch itself: network/timeout rejection → same backoff branch (`delay = Math.max(intervalMs, delay * 2, 0)`), but rethrow if `signal?.aborted`. Deadline check each iteration; after loop throw `Device code expired. Please restart authentication.` Check `signal?.aborted` → `Login cancelled` before each wait.
- Plan gate in `loginQwenSubscription` after userinfo: `const plan = (info.member_type ?? "").toLowerCase(); if (plan !== "plus" && plan !== "pro") throw new Error(\`No active Qwen Subscription (plan: ${info.member_type ?? "unknown"}). Choose the free tier, or activate a plan at https://chat.qwen.ai/?memberPlan=qwen_code\`);`

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test "test/**/*.test.ts"`
Expected: all PASS, suite completes in a few seconds (fake timers).

- [ ] **Step 5: Commit**

```bash
git add index.ts test/oauth.test.ts
git commit -m "Subscription polling: pending/slow_down/backoff/expiry/abort handling and Plus/Pro plan gate"
```

---

### Task 4: Token refresh dispatch by flow marker

**Files:**
- Modify: `index.ts` (`refreshQwenToken` becomes dispatcher; new `refreshSubscriptionToken`; old body renamed `refreshFreeToken`)
- Test: `test/oauth.test.ts` (append)

**Interfaces:**
- Consumes: Task 2 constants; existing free refresh logic.
- Produces: `refreshQwenToken(credentials: OAuthCredentials): Promise<OAuthCredentials>` — `credentials.flow === "subscription"` → `refreshSubscriptionToken`, else existing free refresh (unmarked = free). `refreshSubscriptionToken` returns `{ refresh: data.refresh_token || credentials.refresh, access: data.access_token, expires, flow: "subscription", plan: credentials.plan }` (`plan` is not part of the token response; preserve the stored value verbatim).

- [ ] **Step 1: Write the failing tests** — append:

```ts
test("subscription refresh hits auth.qwen.ai with qwen-code-cli client and UA", async () => {
	route((u, b) => u === "https://auth.qwen.ai/api/oauth/token" && b.get("grant_type") === "refresh_token", () =>
		json(200, { access_token: "sub-access-2", refresh_token: "sub-refresh-2", token_type: "Bearer", expires_in: 3600, scope: "model:invoke profile:read" }));
	const { config } = await loadProvider();
	const cred = await config.oauth.refreshToken({ access: "old", refresh: "sub-refresh-1", expires: 0, flow: "subscription", plan: "plus" });
	assert.equal(cred.access, "sub-access-2");
	assert.equal(cred.refresh, "sub-refresh-2");
	assert.equal(cred.flow, "subscription");
	assert.equal(cred.plan, "plus");
	const req = captured.at(-1)!;
	assert.equal(req.body.get("client_id"), "qwen-code-cli");
	assert.equal(req.body.get("refresh_token"), "sub-refresh-1");
	assert.match(req.headers["user-agent"], UA_PATTERN);
	assert.ok(!captured.some((r) => r.url.startsWith("https://chat.qwen.ai")));
});

test("unmarked stored credentials refresh via the legacy endpoint", async () => {
	route((u, b) => u === "https://chat.qwen.ai/api/v1/oauth2/token" && b.get("grant_type") === "refresh_token", () =>
		json(200, { access_token: "free-access-2", token_type: "Bearer", expires_in: 3600 }));
	const { config } = await loadProvider();
	const cred = await config.oauth.refreshToken({ access: "old", refresh: "free-refresh-1", expires: 0 });
	assert.equal(cred.access, "free-access-2");
	assert.equal(cred.refresh, "free-refresh-1"); // no rotated token -> preserved
	assert.ok(captured.at(-1)!.url.startsWith("https://chat.qwen.ai"));
});

test("subscription refresh without rotated token preserves the old one", async () => {
	route((u, b) => u === "https://auth.qwen.ai/api/oauth/token" && b.get("grant_type") === "refresh_token", () =>
		json(200, { access_token: "sub-access-2", token_type: "Bearer", expires_in: 3600, scope: "s" }));
	const { config } = await loadProvider();
	const cred = await config.oauth.refreshToken({ access: "old", refresh: "sub-refresh-1", expires: 0, flow: "subscription", plan: "pro" });
	assert.equal(cred.refresh, "sub-refresh-1");
});

test("subscription refresh 400/401 tells the user to login again", async () => {
	const statuses = [400, 401];
	route((u, b) => u === "https://auth.qwen.ai/api/oauth/token" && b.get("grant_type") === "refresh_token", () =>
		json(statuses.shift() ?? 401, { error: "invalid_grant" }));
	for (const _ of [400, 401]) {
		const { config } = await loadProvider();
		await assert.rejects(
			config.oauth.refreshToken({ access: "old", refresh: "r", expires: 0, flow: "subscription" }),
			/Qwen Subscription login expired\. Please \/login qwen-ai again\./);
	}
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test "test/**/*.test.ts"`
Expected: subscription refresh tests FAIL (dispatcher absent; legacy endpoint hit instead).

- [ ] **Step 3: Implement in `index.ts`**

Rename existing `refreshQwenToken` body → `refreshFreeToken` (unchanged logic, UA already added in Task 1). New dispatcher:

```ts
async function refreshQwenToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	return credentials.flow === "subscription"
		? refreshSubscriptionToken(credentials)
		: refreshFreeToken(credentials);
}
```

`refreshSubscriptionToken`: POST `${QWEN_SUBSCRIPTION_AUTH_BASE}/token`, form `{ grant_type: "refresh_token", client_id: QWEN_SUBSCRIPTION_CLIENT_ID, refresh_token: credentials.refresh }`, UA headers, 30 s timeout (`AbortSignal.timeout(30_000)`). `!ok`: status 400/401 → throw `Qwen Subscription login expired. Please /login qwen-ai again.`; other → throw `Token refresh failed: ${status} ${text}`. Success: validate `access_token`; return `{ refresh: data.refresh_token || credentials.refresh, access: data.access_token, expires: Date.now() + data.expires_in * 1000 - 5 * 60 * 1000, flow: "subscription", plan: credentials.plan }`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test "test/**/*.test.ts"`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add index.ts test/oauth.test.ts
git commit -m "Dispatch token refresh on flow marker; subscription refresh via auth.qwen.ai"
```

---

### Task 5: Subscription model catalog, base URL, session_start, welcome

**Files:**
- Modify: `index.ts` (`fetchSubscriptionModels`, `mapSubscriptionModel`; `oauth.login` wrapper caching; `modifyModels`; `session_start` handler; welcome message)
- Test: `test/oauth.test.ts` (append)

**Interfaces:**
- Consumes: `QWEN_SUBSCRIPTION_API_BASE`; `ProviderModelConfig` shape already used by `getDefaultModels`; `captured`/`route`/`json`/`loadProvider`/`stubSubscriptionLogin`.
- Produces:
  - `fetchSubscriptionModels(token: string): Promise<ProviderModelConfig[]>` — GET `${QWEN_SUBSCRIPTION_API_BASE}/models`, headers Accept + UA + Bearer, 10 s timeout; parse `{ data: [...] }`; skip entries without a non-empty string `id`; map via `mapSubscriptionModel`; throw on `!ok` / invalid shape (callers `.catch(() => [])`).
  - `mapSubscriptionModel(m): ProviderModelConfig` — `{ id, name: m.display_name || m.id, reasoning: Array.isArray(m.thinking_strength) && m.thinking_strength.length > 0, input: ["text", ...(m.input_modalities?.includes("image") ? ["image"] : [])], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: m.context_window_tokens || 100000, maxTokens: Math.ceil(contextWindow * 0.2), compat: { supportsDeveloperRole: false, ...(reasoning ? { thinkingFormat: "qwen" } : {}) } }`.
  - `modifyModels(models, cred)`: `cred.flow === "subscription"` → baseUrl `QWEN_SUBSCRIPTION_API_BASE`, use cached subscription catalog when non-empty (same template-merge pattern as the free path), else defaults with that base. Free/unmarked → existing behavior untouched.
  - `session_start`: marker-aware — subscription cred → fetch `fetchSubscriptionModels`, re-register with `QWEN_SUBSCRIPTION_API_BASE`; free cred → existing logic.
  - Welcome: subscription → `Connected to Qwen AI via OAuth (Qwen Subscription: ${cred.plan ?? "active"}).` ; free → existing copy.

- [ ] **Step 1: Write the failing tests** — append:

```ts
test("subscription login caches the live model catalog and modifyModels uses the subscription base", async () => {
	stubSubscriptionLogin();
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const cred = await config.oauth.login(callbacks);
	const modelsReq = captured.find((r) => r.url === "https://api.qwen.ai/compatible-mode/v1/models")!;
	assert.equal(modelsReq.headers["authorization"], "Bearer sub-access-1");
	assert.match(modelsReq.headers["user-agent"], UA_PATTERN);
	const template = { id: "tpl", name: "tpl", provider: "qwen-ai", baseUrl: "https://portal.qwen.ai/v1" };
	const other = { id: "x", provider: "other" };
	const out = config.oauth.modifyModels([template, other], cred);
	assert.ok(out.some((m: any) => m.provider === "other"));
	const qwenModels = out.filter((m: any) => m.provider === "qwen-ai");
	assert.equal(qwenModels.length, 1);
	assert.equal(qwenModels[0].id, "qwen3-max");
	assert.equal(qwenModels[0].name, "Qwen3 Max");
	assert.equal(qwenModels[0].baseUrl, "https://api.qwen.ai/compatible-mode/v1");
	assert.equal(qwenModels[0].contextWindow, 262144);
	assert.equal(qwenModels[0].reasoning, true);
	assert.deepEqual(qwenModels[0].input, ["text"]);
});

test("model mapping: image modality, no thinking_strength, missing fields", async () => {
	stubSubscriptionLogin();
	// Registered after the stub so last-match-wins serves this catalog instead.
	route((u) => u === "https://api.qwen.ai/compatible-mode/v1/models", () =>
		json(200, { data: [
			{ id: "vl", input_modalities: ["text", "image"] },
			{ id: "plain" },
			{ display_name: "no id, skipped" },
		] }));
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const cred = await config.oauth.login(callbacks);
	const out = config.oauth.modifyModels([{ id: "tpl", provider: "qwen-ai" }], cred);
	const byId = Object.fromEntries(out.filter((m: any) => m.provider === "qwen-ai").map((m: any) => [m.id, m]));
	assert.deepEqual(byId["vl"].input, ["text", "image"]);
	assert.equal(byId["vl"].reasoning, false);
	assert.equal(byId["plain"].contextWindow, 100000);
	assert.equal(byId["plain"].name, "plain");
	assert.ok(!byId["no id, skipped"]);
});

test("models fetch failure falls back to the default list on the subscription base", async () => {
	stubSubscriptionLogin();
	route((u) => u === "https://api.qwen.ai/compatible-mode/v1/models", () => new Response("boom", { status: 500 }));
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const cred = await config.oauth.login(callbacks);
	const out = config.oauth.modifyModels([{ id: "tpl", provider: "qwen-ai" }], cred);
	const qwen = out.filter((m: any) => m.provider === "qwen-ai");
	assert.ok(qwen.length > 1); // static defaults
	assert.ok(qwen.every((m: any) => m.baseUrl === "https://api.qwen.ai/compatible-mode/v1"));
});

test("free credentials keep the portal base and existing model behavior", async () => {
	stubFreeLogin();
	const { config } = await loadProvider();
	const { callbacks } = loginCallbacks();
	const cred = await config.oauth.login(callbacks);
	const out = config.oauth.modifyModels([{ id: "tpl", provider: "qwen-ai", baseUrl: "x" }], cred);
	assert.ok(out.every((m: any) => m.provider !== "qwen-ai" || m.baseUrl === "https://portal.qwen.ai/v1"));
});

test("session_start re-registers with the subscription base for subscription credentials", async () => {
	stubSubscriptionLogin();
	const { config, handlers } = await loadProvider();
	let reregistered: any;
	const ctx = {
		modelRegistry: {
			authStorage: { get: () => ({ type: "oauth", access: "sub-access-1", refresh: "r", expires: Date.now() + 3600_000, flow: "subscription", plan: "plus" }) },
			registerProvider: (_id: string, cfg: any) => { reregistered = cfg; },
		},
	};
	await handlers["session_start"]({}, ctx);
	assert.equal(reregistered.baseUrl, "https://api.qwen.ai/compatible-mode/v1");
});

test("welcome message names the subscription plan", async () => {
	const { handlers } = await loadProvider();
	const ctx = {
		model: { provider: "qwen-ai" },
		modelRegistry: { authStorage: { get: () => ({ type: "oauth", flow: "subscription", plan: "plus" }) } },
	};
	const result = await handlers["before_agent_start"]({}, ctx);
	assert.match(result.message.content, /Qwen Subscription: plus/);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test "test/**/*.test.ts"`
Expected: new tests FAIL (no catalog fetch, wrong base, welcome copy).

- [ ] **Step 3: Implement in `index.ts`**

Add `fetchSubscriptionModels` + `mapSubscriptionModel` per Interfaces. Keep a second cache `cachedSubscriptionModels: ProviderModelConfig[]` alongside the existing `cachedAllModels` (free). In `oauth.login`: after `loginQwen`, branch on `cred.flow` to fill the right cache (`fetchSubscriptionModels` vs existing `fetchQwenModels`), both `.catch(() => [])`. `modifyModels`: subscription branch per Interfaces (template = `models.find(m => m.provider === "qwen-ai")`; merge cached catalog entries over the template with `baseUrl: QWEN_SUBSCRIPTION_API_BASE`; no cache → map defaults with that base). `session_start`: read marker; subscription → `fetchSubscriptionModels` + re-register with subscription base; free → existing code path. Welcome: branch copy per Interfaces.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test "test/**/*.test.ts"`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add index.ts test/oauth.test.ts
git commit -m "Subscription model catalog, api.qwen.ai base URL, session_start and welcome plan display"
```

---

### Task 6: Housekeeping + full verification

**Files:**
- Modify: `package.json` (version, scripts.test)
- Modify: `README.md` (login choice, subscription requirement)
- Modify: spec status line (`Status: approved`)

**Interfaces:**
- Consumes: everything above.
- Produces: shippable 1.1.0 package.

- [ ] **Step 1: Update `package.json`**

`"version": "1.1.0"`; add `"scripts": { "test": "node --test \"test/**/*.test.ts\"" }`. No other changes (no deps, no lockfile).

- [ ] **Step 2: Update `README.md`**

In the OAuth login section document: `/login qwen-ai` now asks how to sign in — **Free tier** (1,000 requests/day, qwen.ai account) or **Qwen Subscription** (requires an active paid Plus/Pro plan; models served from `api.qwen.ai`). Note that older pi versions without the selection prompt default to the free tier. Keep the Dashscope API-key section unchanged. Update the Features list to mention both flows.

- [ ] **Step 3: Mark the spec approved**

In `docs/superpowers/specs/2026-12-14-qwen-oauth-dual-flow-design.md` change `Status: proposed (awaiting approval)` → `Status: approved (2026-12-14)`.

- [ ] **Step 4: Full test suite**

Run: `npm test`
Expected: all tests PASS, no failures, suite finishes in seconds.

- [ ] **Step 5: Live smoke probe (both device/code endpoints, no credentials involved)**

```bash
node --input-type=module -e '
const ua = `QwenCode/0.30.0 (${process.platform}; ${process.arch})`;
const probes = [
	["https://chat.qwen.ai/api/v1/oauth2/device/code", "client_id=f0304373b74a44d2b584a3fb70ca9e56&scope=openid%20profile%20email%20model.completion&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256"],
	["https://auth.qwen.ai/api/oauth/device/code", "client_id=qwen-code-cli&scope=model%3Ainvoke%20profile%3Aread"],
];
for (const [url, body] of probes) {
	const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": ua }, body });
	console.log(url, "->", r.status);
	if (r.status !== 200) process.exitCode = 1;
}'
```

Expected: both `-> 200`. (Device codes issued here expire unused; harmless.)

- [ ] **Step 6: Commit**

```bash
git add package.json README.md docs/superpowers/specs/2026-12-14-qwen-oauth-dual-flow-design.md
git commit -m "Release 1.1.0: dual-flow qwen.ai OAuth; document login choice and subscription requirement"
```

- [ ] **Step 7: Report for manual end-to-end check**

Report to the user: implementation complete, suite green, smoke 200s; ask them to run `/login qwen-ai` in pi once per account type (free and paid) — browser approval cannot be automated here. Do NOT push.
