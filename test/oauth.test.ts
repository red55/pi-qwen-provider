import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
		// Last match wins so routes registered after a stub can override it.
		const r = routes.findLast((x) => x.match(url, body));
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

function stubSubscriptionLogin(opts: { interval?: number; memberType?: string; tokenResponses?: Array<() => Response> } = {}): void {
	const success = () => json(200, {
		access_token: "sub-access-1", refresh_token: "sub-refresh-1",
		token_type: "Bearer", expires_in: 3600, scope: "model:invoke profile:read",
	});
	const tokenResponses = [...(opts.tokenResponses ?? [success])];
	route((u) => u === "https://auth.qwen.ai/api/oauth/device/code", () =>
		json(200, {
			device_code: "sub-device-1", user_code: "ABCD-1234",
			verification_uri: "https://auth.qwen.ai/authorize",
			verification_uri_complete: "https://chat.qwen.ai/authorize?user_code=ABCD-1234&client=cli&entry=qwen_code&paywallScene=cli",
			expires_in: 900, interval: opts.interval ?? 0.05,
		}));
	route((u) => u === "https://auth.qwen.ai/api/oauth/token", () => {
		const respond = tokenResponses.length > 1 ? tokenResponses.shift()! : tokenResponses[0];
		return respond();
	});
	route((u) => u === "https://auth.qwen.ai/api/oauth/userinfo", () =>
		json(200, {
			member_type: opts.memberType ?? "plus",
			sub: "sub-user-1", name: "Test User", email: "t***t@example.com",
		}));
	route((u) => u === "https://api.qwen.ai/compatible-mode/v1/models", () =>
		json(200, {
			data: [{
				id: "qwen3-max", display_name: "Qwen3 Max", context_window_tokens: 262144,
				input_modalities: ["text"], thinking_strength: [{ level: "high", budget_tokens: 8192 }],
			}],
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

function subscriptionLogin(callbacks: any) {
	const p = loadProvider().then(({ config }) => config.oauth.login(callbacks));
	// Attach an eager handler so a rejection raised during a fake-timer tick
	// (before assert.rejects subscribes) is not flagged as an unhandledRejection
	// by node:test. `p` itself still rejects; assert.rejects / await observe it.
	p.catch(() => {});
	return p;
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

test("429 backs off honoring an HTTP-date Retry-After", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [
		() => json(429, { error: "rate_limited" }, { "Retry-After": new Date(Date.now() + 30000).toUTCString() }), subSuccess,
	] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);  // t=5s: poll 1 -> 429; Retry-After date is 30s ahead -> delay 30s
	await timers.tick(25000); // t=30s: still waiting
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 1);
	await timers.tick(5000);  // t=35s: poll 2 succeeds
	assert.equal((await p).access, "sub-access-1");
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 2);
});

test("non-JSON 5xx backs off instead of aborting login", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [
		() => new Response("<html><body>503 Service Unavailable</body></html>", { status: 503 }), subSuccess,
	] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);  // t=5s: poll 1 -> 503 HTML; delay = max(5s, 10s, 0) = 10s
	await timers.tick(5000);  // t=10s: still waiting
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 1);
	await timers.tick(5000);  // t=15s: poll 2 succeeds
	assert.equal((await p).access, "sub-access-1");
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 2);
});

test("fetch rejection backs off and recovers", async (t) => {
	const timers = useFakeTimers(t);
	stubSubscriptionLogin({ interval: 5, tokenResponses: [
		() => Promise.reject(new TypeError("fetch failed")), subSuccess,
	] });
	const { callbacks } = loginCallbacks({ onSelect: async () => "subscription" });
	const p = subscriptionLogin(callbacks);
	await timers.flush();
	await timers.tick(5000);  // t=5s: poll 1 rejects; delay = max(5s, 10s, 0) = 10s
	await timers.tick(5000);  // t=10s: still waiting
	assert.equal(captured.filter((r) => r.url === "https://auth.qwen.ai/api/oauth/token").length, 1);
	await timers.tick(5000);  // t=15s: poll 2 succeeds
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

// pi 1.10 removed modelRegistry.authStorage; credentials live in <agent-dir>/auth.json.
async function withAgentDir(authJson: unknown | null, fn: () => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "pi-qwen-auth-"));
	if (authJson !== null) writeFileSync(join(dir, "auth.json"), JSON.stringify(authJson));
	const prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		await fn();
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("session_start reads auth.json when authStorage is absent (pi 1.10)", async () => {
	await withAgentDir({ "qwen-ai": { type: "oauth", access: "sub-access-1", refresh: "r", expires: Date.now() + 3600_000, flow: "subscription", plan: "plus" } }, async () => {
		stubSubscriptionLogin();
		const { handlers } = await loadProvider();
		let reregistered: any;
		const ctx = {
			modelRegistry: { registerProvider: (_id: string, cfg: any) => { reregistered = cfg; } },
		};
		await handlers["session_start"]({}, ctx);
		assert.equal(reregistered?.baseUrl, "https://api.qwen.ai/compatible-mode/v1");
	});
});

test("welcome reads the plan from auth.json when authStorage is absent (pi 1.10)", async () => {
	await withAgentDir({ "qwen-ai": { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3600_000, flow: "subscription", plan: "pro" } }, async () => {
		const { handlers } = await loadProvider();
		const ctx = { model: { provider: "qwen-ai" }, modelRegistry: {} };
		const result = await handlers["before_agent_start"]({}, ctx);
		assert.match(result.message.content, /Qwen Subscription: pro/);
	});
});

test("session_start without authStorage or auth.json is a silent no-op", async () => {
	await withAgentDir(null, async () => {
		const { handlers } = await loadProvider();
		let reregistered: any;
		const ctx = {
			modelRegistry: { registerProvider: (_id: string, cfg: any) => { reregistered = cfg; } },
		};
		await handlers["session_start"]({}, ctx);
		assert.equal(reregistered, undefined);
	});
});
