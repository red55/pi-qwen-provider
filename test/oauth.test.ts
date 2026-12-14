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