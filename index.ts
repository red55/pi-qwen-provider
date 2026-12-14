/**
 * Qwen Provider Extension for Pi
 *
 * Provides access to Qwen AI models via OAuth authentication with qwen.ai.
 * Free tier: 1,000 requests/day through qwen.ai OAuth.
 *
 * Usage:
 *   pi install git:github.com/red55/pi-qwen-provider
 *   # Then /login qwen-ai, or set DASHSCOPE_API_KEY=... for API key auth
 *
 * Features:
 *   - OAuth device code flow with qwen.ai
 *   - Automatic token refresh
 *   - Dynamic model list
 *   - Fallback to API key (Dashscope)
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@mariozechner/pi-ai";
import type { ExtensionAPI, ProviderModelConfig } from "@mariozechner/pi-coding-agent";

// =============================================================================
// Constants
// =============================================================================

// OAuth endpoints (same as qwen-cli example)
const QWEN_DEVICE_CODE_ENDPOINT = "https://chat.qwen.ai/api/v1/oauth2/device/code";
const QWEN_TOKEN_ENDPOINT = "https://chat.qwen.ai/api/v1/oauth2/token";
const QWEN_CLIENT_ID = "f0304373b74a44d2b584a3fb70ca9e56";
const QWEN_SCOPE = "openid profile email model.completion";
const QWEN_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

// Subscription (paid) OAuth — qwen-code v0.30.0 device flow
const QWEN_SUBSCRIPTION_AUTH_BASE = "https://auth.qwen.ai/api/oauth";
const QWEN_SUBSCRIPTION_CLIENT_ID = "qwen-code-cli";
const QWEN_SUBSCRIPTION_SCOPE = "model:invoke profile:read";
const QWEN_SUBSCRIPTION_API_BASE = "https://api.qwen.ai/compatible-mode/v1";

// User-Agent matching qwen-code (qwen.ai WAF blocks requests without one)
const QWEN_USER_AGENT = `QwenCode/0.30.0 (${process.platform}; ${process.arch})`;

// API endpoints
const QWEN_DEFAULT_BASE_URL = "https://portal.qwen.ai/v1";
const QWEN_MODELS_ENDPOINT = "https://portal.qwen.ai/v1/models";

// Timing
const QWEN_POLL_INTERVAL_MS = 2000;
const MODELS_FETCH_TIMEOUT_MS = 10_000;

// =============================================================================
// PKCE Helpers (for secure OAuth)
// =============================================================================

async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
	const array = new Uint8Array(32);
	crypto.getRandomValues(array);
	const verifier = btoa(String.fromCharCode(...array))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

	const encoder = new TextEncoder();
	const data = encoder.encode(verifier);
	const hash = await crypto.subtle.digest("SHA-256", data);
	const challenge = btoa(String.fromCharCode(...new Uint8Array(hash)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");

	return { verifier, challenge };
}

// =============================================================================
// OAuth Types
// =============================================================================

interface DeviceCodeResponse {
	device_code: string;
	user_code: string;
	verification_uri: string;
	verification_uri_complete?: string;
	expires_in: number;
	interval?: number;
}

interface TokenResponse {
	access_token: string;
	refresh_token?: string;
	token_type: string;
	expires_in: number;
	resource_url?: string;
	scope?: string;
}

// pi supplies onSelect at runtime (login flow-selection compat callback); the
// imported OAuthLoginCallbacks type may not declare it, so widen locally.
type QwenLoginCallbacks = OAuthLoginCallbacks & {
	onSelect?: (prompt: {
		message: string;
		options: { id: string; label: string }[];
	}) => Promise<string | undefined>;
};

// =============================================================================
// OAuth Implementation
// =============================================================================

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Login cancelled"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(new Error("Login cancelled"));
		};
		const timeout = setTimeout(() => {
			// Remove the abort listener on normal resolve so a long-lived signal
			// does not accumulate one listener per poll iteration.
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function startDeviceFlow(): Promise<{ deviceCode: DeviceCodeResponse; verifier: string }> {
	const { verifier, challenge } = await generatePKCE();

	const body = new URLSearchParams({
		client_id: QWEN_CLIENT_ID,
		scope: QWEN_SCOPE,
		code_challenge: challenge,
		code_challenge_method: "S256",
	});

	const headers: Record<string, string> = {
		"Content-Type": "application/x-www-form-urlencoded",
		Accept: "application/json",
		"User-Agent": QWEN_USER_AGENT,
	};
	const requestId = globalThis.crypto?.randomUUID?.();
	if (requestId) headers["x-request-id"] = requestId;

	const response = await fetch(QWEN_DEVICE_CODE_ENDPOINT, {
		method: "POST",
		headers,
		body: body.toString(),
	});

	if (!response.ok) {
		const text = await response.text();
		throw new Error(`Device code request failed: ${response.status} ${text}`);
	}

	const data = (await response.json()) as DeviceCodeResponse;

	if (!data.device_code || !data.user_code || !data.verification_uri) {
		throw new Error("Invalid device code response: missing required fields");
	}

	return { deviceCode: data, verifier };
}

async function pollForToken(
	deviceCode: string,
	verifier: string,
	intervalSeconds: number | undefined,
	expiresIn: number,
	signal?: AbortSignal,
): Promise<TokenResponse> {
	const deadline = Date.now() + expiresIn * 1000;
	const resolvedIntervalSeconds =
		typeof intervalSeconds === "number" && Number.isFinite(intervalSeconds) && intervalSeconds > 0
			? intervalSeconds
			: QWEN_POLL_INTERVAL_MS / 1000;
	let intervalMs = Math.max(1000, Math.floor(resolvedIntervalSeconds * 1000));

	const handleTokenError = async (error: string, description?: string): Promise<boolean> => {
		switch (error) {
			case "authorization_pending":
				await abortableSleep(intervalMs, signal);
				return true;
			case "slow_down":
				intervalMs = Math.min(intervalMs + 5000, 10000);
				await abortableSleep(intervalMs, signal);
				return true;
			case "expired_token":
				throw new Error("Device code expired. Please restart authentication.");
			case "access_denied":
				throw new Error("Authorization denied by user.");
			default:
				throw new Error(`Token request failed: ${error} - ${description || ""}`);
		}
	};

	while (Date.now() < deadline) {
		if (signal?.aborted) {
			throw new Error("Login cancelled");
		}

		const body = new URLSearchParams({
			grant_type: QWEN_GRANT_TYPE,
			client_id: QWEN_CLIENT_ID,
			device_code: deviceCode,
			code_verifier: verifier,
		});

		const response = await fetch(QWEN_TOKEN_ENDPOINT, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
				"User-Agent": QWEN_USER_AGENT,
			},
			body: body.toString(),
		});

		const responseText = await response.text();
		let data: (TokenResponse & { error?: string; error_description?: string }) | null = null;
		if (responseText) {
			try {
				data = JSON.parse(responseText) as TokenResponse & { error?: string; error_description?: string };
			} catch {
				data = null;
			}
		}

		const error = data?.error;
		const errorDescription = data?.error_description;

		if (!response.ok) {
			if (error && (await handleTokenError(error, errorDescription))) {
				continue;
			}
			throw new Error(`Token request failed: ${response.status} ${response.statusText}. Response: ${responseText}`);
		}

		if (data?.access_token) {
			return data;
		}

		if (error && (await handleTokenError(error, errorDescription))) {
			continue;
		}

		throw new Error("Token request failed: missing access token in response");
	}

	throw new Error("Authentication timed out. Please try again.");
}

async function loginQwen(callbacks: QwenLoginCallbacks): Promise<OAuthCredentials> {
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

async function loginQwenFree(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const { deviceCode, verifier } = await startDeviceFlow();

	// Show verification URL and user code to user
	const authUrl = deviceCode.verification_uri_complete || deviceCode.verification_uri;
	const instructions = deviceCode.verification_uri_complete
		? undefined // Code is already embedded in the URL
		: `Enter code: ${deviceCode.user_code}`;
	callbacks.onAuth({ url: authUrl, instructions });

	// Poll for token
	const tokenResponse = await pollForToken(
		deviceCode.device_code,
		verifier,
		deviceCode.interval,
		deviceCode.expires_in,
		callbacks.signal,
	);

	// Calculate expiry with 5-minute buffer
	const expiresAt = Date.now() + tokenResponse.expires_in * 1000 - 5 * 60 * 1000;

	return {
		refresh: tokenResponse.refresh_token || "",
		access: tokenResponse.access_token,
		expires: expiresAt,
		enterpriseUrl: tokenResponse.resource_url,
		flow: "free",
	};
}

// =============================================================================
// Subscription (paid) OAuth — qwen-code v0.30.0 device flow
// =============================================================================

async function startSubscriptionDeviceFlow(signal?: AbortSignal): Promise<DeviceCodeResponse> {
	const body = new URLSearchParams({
		client_id: QWEN_SUBSCRIPTION_CLIENT_ID,
		scope: QWEN_SUBSCRIPTION_SCOPE,
	});

	const response = await fetch(`${QWEN_SUBSCRIPTION_AUTH_BASE}/device/code`, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
			"User-Agent": QWEN_USER_AGENT,
		},
		body: body.toString(),
		signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
	});

	if (!response.ok) {
		const text = await response.text();
		throw new Error(`Device code request failed: ${response.status} ${text}`);
	}

	const data = (await response.json()) as DeviceCodeResponse;

	if (
		!data.device_code ||
		!data.user_code ||
		!data.verification_uri_complete ||
		!Number.isFinite(data.expires_in) ||
		data.expires_in <= 0
	) {
		throw new Error("Invalid device code response: missing required fields");
	}

	return data;
}

// Port of qwen-code subscription-oauth-client retryAfterMs: Retry-After may be
// delta-seconds or an HTTP-date. Non-finite -> undefined; clamp to >= 0.
function retryAfterMs(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
	return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

async function pollSubscriptionToken(
	deviceCode: string,
	intervalSeconds: number | undefined,
	expiresAt: number,
	signal?: AbortSignal,
): Promise<TokenResponse> {
	// qwen-code pollForToken semantics: wait BEFORE each poll. `delay` starts at
	// the server interval; authorization_pending keeps it, slow_down adds 5s,
	// and 429/5xx/network errors back off (honoring Retry-After).
	let intervalMs =
		typeof intervalSeconds === "number" && Number.isFinite(intervalSeconds) && intervalSeconds > 0
			? intervalSeconds * 1000
			: 5000;
	let delay = intervalMs;

	while (Date.now() < expiresAt) {
		if (signal?.aborted) {
			throw new Error("Login cancelled");
		}

		await abortableSleep(Math.min(delay, expiresAt - Date.now()), signal);

		const body = new URLSearchParams({
			grant_type: QWEN_GRANT_TYPE,
			client_id: QWEN_SUBSCRIPTION_CLIENT_ID,
			device_code: deviceCode,
		});

		let response: Response;
		try {
			response = await fetch(`${QWEN_SUBSCRIPTION_AUTH_BASE}/token`, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Accept: "application/json",
					"User-Agent": QWEN_USER_AGENT,
				},
				body: body.toString(),
				signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
			});
		} catch (error) {
			// Network/timeout failure: back off like 429/5xx, unless the caller
			// aborted (then surface the cancellation).
			if (signal?.aborted) throw error;
			delay = Math.max(intervalMs, delay * 2, 0);
			continue;
		}

		// Route 429/5xx on status BEFORE touching the body: transient proxy/CDN
		// errors and WAF block pages are often non-JSON HTML, and Retry-After
		// comes from headers. Back off rather than aborting login (qwen-code
		// tolerates unparseable bodies and routes on status).
		if (response.status === 429 || response.status >= 500) {
			delay = Math.max(intervalMs, delay * 2, retryAfterMs(response.headers.get("Retry-After")) ?? 0);
			continue;
		}

		const responseText = await response.text();
		let data: TokenResponse & { error?: string; error_description?: string };
		try {
			data = JSON.parse(responseText) as TokenResponse & { error?: string; error_description?: string };
		} catch {
			throw new Error("Token request failed: invalid JSON response");
		}

		if (response.ok && data.access_token) {
			return data;
		}

		const error = data.error;
		if (response.status === 400 && error === "authorization_pending") {
			delay = intervalMs;
			continue;
		}
		if (response.status === 400 && error === "slow_down") {
			intervalMs += 5000;
			delay = intervalMs;
			continue;
		}
		if (error === "expired_token") {
			throw new Error("Device code expired. Please restart authentication.");
		}
		if (error === "access_denied") {
			throw new Error("Authorization denied by user.");
		}
		if (error) {
			throw new Error(`Token request failed: ${error} - ${data.error_description || ""}`);
		}
		throw new Error(`Token request failed: ${response.status} ${response.statusText}. Response: ${responseText}`);
	}

	throw new Error("Device code expired. Please restart authentication.");
}

async function getSubscriptionUserInfo(
	accessToken: string,
	signal?: AbortSignal,
): Promise<{ member_type?: string }> {
	const response = await fetch(`${QWEN_SUBSCRIPTION_AUTH_BASE}/userinfo`, {
		headers: {
			Accept: "application/json",
			"User-Agent": QWEN_USER_AGENT,
			Authorization: `Bearer ${accessToken}`,
		},
		signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
	});

	if (!response.ok) {
		const text = await response.text();
		throw new Error(`Userinfo request failed: ${response.status} ${text}`);
	}

	return (await response.json()) as { member_type?: string };
}

async function loginQwenSubscription(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const deviceCode = await startSubscriptionDeviceFlow(callbacks.signal);

	const authUrl = `https://chat.qwen.ai/authorize?user_code=${encodeURIComponent(deviceCode.user_code)}&client=cli&entry=qwen_code&paywallScene=cli`;
	callbacks.onAuth({ url: authUrl, instructions: `Enter code: ${deviceCode.user_code}` });

	const expiresAt = Date.now() + deviceCode.expires_in * 1000;
	const tokenResponse = await pollSubscriptionToken(
		deviceCode.device_code,
		deviceCode.interval,
		expiresAt,
		callbacks.signal,
	);

	const userInfo = await getSubscriptionUserInfo(tokenResponse.access_token, callbacks.signal);

	// Subscription inference requires a paid Plus/Pro plan (case-insensitive).
	const plan = (userInfo.member_type ?? "").toLowerCase();
	if (plan !== "plus" && plan !== "pro") {
		throw new Error(`No active Qwen Subscription (plan: ${userInfo.member_type ?? "unknown"}). Choose the free tier, or activate a plan at https://chat.qwen.ai/?memberPlan=qwen_code`);
	}

	return {
		refresh: tokenResponse.refresh_token || "",
		access: tokenResponse.access_token,
		expires: Date.now() + tokenResponse.expires_in * 1000 - 5 * 60 * 1000,
		flow: "subscription",
		plan: userInfo.member_type,
	};
}

async function refreshQwenToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	return credentials.flow === "subscription"
		? refreshSubscriptionToken(credentials)
		: refreshFreeToken(credentials);
}

async function refreshFreeToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: credentials.refresh,
		client_id: QWEN_CLIENT_ID,
	});

	const response = await fetch(QWEN_TOKEN_ENDPOINT, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
			"User-Agent": QWEN_USER_AGENT,
		},
		body: body.toString(),
	});

	if (!response.ok) {
		const text = await response.text();
		throw new Error(`Token refresh failed: ${response.status} ${text}`);
	}

	const data = (await response.json()) as TokenResponse;

	if (!data.access_token) {
		throw new Error("Token refresh failed: no access token in response");
	}

	const expiresAt = Date.now() + data.expires_in * 1000 - 5 * 60 * 1000;

	return {
		refresh: data.refresh_token || credentials.refresh,
		access: data.access_token,
		expires: expiresAt,
		enterpriseUrl: data.resource_url ?? credentials.enterpriseUrl,
	};
}

async function refreshSubscriptionToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	const body = new URLSearchParams({
		grant_type: "refresh_token",
		client_id: QWEN_SUBSCRIPTION_CLIENT_ID,
		refresh_token: credentials.refresh,
	});

	const response = await fetch(`${QWEN_SUBSCRIPTION_AUTH_BASE}/token`, {
		method: "POST",
		headers: {
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
			"User-Agent": QWEN_USER_AGENT,
		},
		body: body.toString(),
		signal: AbortSignal.timeout(30_000),
	});

	if (!response.ok) {
		const text = await response.text();
		if (response.status === 400 || response.status === 401) {
			throw new Error("Qwen Subscription login expired. Please /login qwen-ai again.");
		}
		throw new Error(`Token refresh failed: ${response.status} ${text}`);
	}

	const data = (await response.json()) as TokenResponse;

	if (!data.access_token) {
		throw new Error("Token refresh failed: no access token in response");
	}

	return {
		refresh: data.refresh_token || credentials.refresh,
		access: data.access_token,
		expires: Date.now() + data.expires_in * 1000 - 5 * 60 * 1000,
		flow: "subscription",
		plan: credentials.plan,
	};
}

function getQwenBaseUrl(resourceUrl?: string): string {
	if (!resourceUrl) {
		return QWEN_DEFAULT_BASE_URL;
	}

	let url = resourceUrl.startsWith("http") ? resourceUrl : `https://${resourceUrl}`;
	if (!url.endsWith("/v1")) {
		url = `${url}/v1`;
	}
	return url;
}

// pi <= 1.9 exposed modelRegistry.authStorage; pi 1.10 removed it and stores
// credentials in <agent-dir>/auth.json (PI_CODING_AGENT_DIR overrides the dir).
function getStoredQwenCredential(ctx: any): any {
	const legacy = ctx?.modelRegistry?.authStorage?.get?.("qwen-ai");
	if (legacy) return legacy;
	try {
		const envDir = process.env.PI_CODING_AGENT_DIR;
		const agentDir = envDir
			? envDir.replace(/^~(?=\/|$)/, homedir())
			: join(homedir(), ".pi", "agent");
		const store = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));
		return store?.["qwen-ai"];
	} catch {
		return undefined;
	}
}

// =============================================================================
// Dynamic Model Fetching
// =============================================================================

interface DashscopeModel {
	model_id: string;
	name: string;
	owner: string;
	context_window?: number;
	max_output_tokens?: number;
	capabilities?: string[];
}

interface DashscopeModelsResponse {
	request_id: string;
	code: string;
	message: string;
	data: {
		models: DashscopeModel[];
	};
}

function parsePrice(price: string | null | undefined): number {
	if (!price) return 0;
	const parsed = parseFloat(price);
	if (isNaN(parsed)) return 0;
	return parsed * 1_000_000;
}

function mapDashscopeModel(m: DashscopeModel): ProviderModelConfig {
	const contextWindow = m.context_window || 100000;
	const maxTokens = m.max_output_tokens || Math.ceil(contextWindow * 0.2);
	
	// Determine if model supports vision
	const capabilities = m.capabilities || [];
	const supportsVision = capabilities.some(c => 
		c.toLowerCase().includes("vision") || c.toLowerCase().includes("image")
	);
	
	// Determine if model supports reasoning (extended thinking)
	const supportsReasoning = capabilities.some(c =>
		c.toLowerCase().includes("reasoning") || c.toLowerCase().includes("thinking")
	);

	return {
		id: m.model_id,
		name: m.name || m.model_id,
		reasoning: supportsReasoning,
		input: supportsVision ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, // Free via OAuth
		contextWindow: contextWindow,
		maxTokens: maxTokens,
		compat: {
			supportsDeveloperRole: false,
			thinkingFormat: "qwen",
		},
	};
}

async function fetchQwenModels(_token?: string): Promise<ProviderModelConfig[]> {
	// Note: qwen.ai doesn't expose a public models endpoint
	// Using default models instead
	return getDefaultModels();
}

// Subscription (paid) model catalog — api.qwen.ai compatible-mode /models
interface SubscriptionModel {
	id: string;
	display_name?: string;
	thinking_strength?: unknown[];
	input_modalities?: string[];
	context_window_tokens?: number;
}

function mapSubscriptionModel(m: SubscriptionModel): ProviderModelConfig {
	const contextWindow = m.context_window_tokens || 100000;
	const reasoning = Array.isArray(m.thinking_strength) && m.thinking_strength.length > 0;

	return {
		id: m.id,
		name: m.display_name || m.id,
		reasoning: reasoning,
		input: ["text", ...(m.input_modalities?.includes("image") ? ["image"] : [])],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, // Included in subscription
		contextWindow: contextWindow,
		maxTokens: Math.ceil(contextWindow * 0.2),
		compat: {
			supportsDeveloperRole: false,
			...(reasoning ? { thinkingFormat: "qwen" } : {}),
		},
	};
}

async function fetchSubscriptionModels(token: string): Promise<ProviderModelConfig[]> {
	const response = await fetch(`${QWEN_SUBSCRIPTION_API_BASE}/models`, {
		headers: {
			Accept: "application/json",
			"User-Agent": QWEN_USER_AGENT,
			Authorization: `Bearer ${token}`,
		},
		signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
	});

	if (!response.ok) {
		const text = await response.text();
		throw new Error(`Subscription models request failed: ${response.status} ${text}`);
	}

	const data = (await response.json()) as { data?: SubscriptionModel[] };
	if (!data || !Array.isArray(data.data)) {
		throw new Error("Invalid subscription models response: missing data array");
	}

	return data.data
		.filter((m) => m && typeof m.id === "string" && m.id.length > 0)
		.map(mapSubscriptionModel);
}

// Default models fallback
function getDefaultModels(): ProviderModelConfig[] {
	return [
		{
			id: "qwen3-coder-plus",
			name: "Qwen3 Coder Plus",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 65536,
			compat: { supportsDeveloperRole: false },
		},
		{
			id: "qwen3-coder-flash",
			name: "Qwen3 Coder Flash",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 65536,
			compat: { supportsDeveloperRole: false },
		},
		{
			id: "qwen3-32b",
			name: "Qwen3 32B",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131072,
			maxTokens: 32768,
			compat: { supportsDeveloperRole: false, thinkingFormat: "qwen" },
		},
		{
			id: "qwen2.5-vl-32b-instruct",
			name: "Qwen2.5 VL 32B (Vision)",
			reasoning: false,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 32768,
			maxTokens: 8192,
			compat: { supportsDeveloperRole: false },
		},
		{
			id: "qwen3-8b",
			name: "Qwen3 8B",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131072,
			maxTokens: 8192,
			compat: { supportsDeveloperRole: false },
		},
		{
			id: "qwen-plus",
			name: "Qwen Plus",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1000000,
			maxTokens: 65536,
			compat: { supportsDeveloperRole: false },
		},
	];
}

// =============================================================================
// Provider Config
// =============================================================================

const QWEN_PROVIDER_CONFIG = {
	baseUrl: QWEN_DEFAULT_BASE_URL,
	apiKey: "DASHSCOPE_API_KEY",
	api: "openai-completions" as const,
	headers: {
		"User-Agent": QWEN_USER_AGENT,
	},
};

// Merge a model catalog over the registered qwen-ai template entry, keeping
// non-qwen models untouched and pointing qwen models at the OAuth base URL.
function mergeCatalogOverTemplate(models: any[], catalog: ProviderModelConfig[], baseUrl: string): any[] {
	const template = models.find((m: any) => m.provider === "qwen-ai");
	if (!template) return models;
	const nonQwen = models.filter((m: any) => m.provider !== "qwen-ai");
	const fullModels = catalog.map((m) => ({
		...template,
		id: m.id,
		name: m.name,
		reasoning: m.reasoning,
		input: m.input,
		cost: m.cost,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		compat: m.compat,
		baseUrl: baseUrl, // Use OAuth-specific base URL!
	}));
	return [...nonQwen, ...fullModels];
}

// =============================================================================
// Extension Entry Point
// =============================================================================

export default async function (pi: ExtensionAPI) {
	// Fetch default models at load time so the provider is immediately usable.
	const defaultModels = getDefaultModels();

	// Full model list cached after login (free flow).
	let cachedAllModels: ProviderModelConfig[] = [];
	// Live subscription catalog cached after login / session_start.
	let cachedSubscriptionModels: ProviderModelConfig[] = [];

	function makeOAuthConfig() {
		return {
			name: "Qwen AI (OAuth)",
			login: async (callbacks: OAuthLoginCallbacks) => {
				const cred = await loginQwen(callbacks);
				// Cache the flow's model catalog after successful login
				if ((cred as any).flow === "subscription") {
					cachedSubscriptionModels = await fetchSubscriptionModels(cred.access).catch(() => []);
				} else {
					cachedAllModels = await fetchQwenModels(cred.access).catch(() => []);
				}
				return cred;
			},
			refreshToken: refreshQwenToken,
			getApiKey: (cred: OAuthCredentials) => cred.access,
			modifyModels: (models: any[], cred: OAuthCredentials) => {
				// Subscription: fixed api.qwen.ai base; live catalog when cached,
				// static defaults otherwise.
				if ((cred as any).flow === "subscription") {
					const catalog = cachedSubscriptionModels.length > 0 ? cachedSubscriptionModels : getDefaultModels();
					return mergeCatalogOverTemplate(models, catalog, QWEN_SUBSCRIPTION_API_BASE);
				}

				// Update baseUrl based on OAuth credentials (important!)
				const baseUrl = getQwenBaseUrl(cred.enterpriseUrl as string | undefined);

				// If we have cached models, use them with updated baseUrl
				if (cachedAllModels.length > 0) {
					return mergeCatalogOverTemplate(models, cachedAllModels, baseUrl);
				}

				// Update default models with OAuth baseUrl
				return models.map((m: any) =>
					m.provider === "qwen-ai" ? { ...m, baseUrl } : m
				);
			},
		};
	}

	// Register provider with default models
	pi.registerProvider("qwen-ai", {
		...QWEN_PROVIDER_CONFIG,
		models: defaultModels,
		oauth: makeOAuthConfig(),
	});

	// After session starts, pre-fetch all models if already logged in
	pi.on("session_start", async (_event, ctx) => {
		const cred = getStoredQwenCredential(ctx);
		if (cred?.type !== "oauth") return;

		if ((cred as any).flow === "subscription") {
			cachedSubscriptionModels = await fetchSubscriptionModels(cred.access).catch(() => []);
			// Always re-register on the subscription base, even if the live
			// catalog fetch failed (modifyModels falls back to defaults).
			ctx.modelRegistry.registerProvider("qwen-ai", {
				...QWEN_PROVIDER_CONFIG,
				baseUrl: QWEN_SUBSCRIPTION_API_BASE,
				models: defaultModels,
				oauth: makeOAuthConfig(),
			});
			return;
		}

		// Get the correct baseUrl from OAuth credentials
		const enterpriseUrl = (cred as any).enterpriseUrl;
		const baseUrl = getQwenBaseUrl(enterpriseUrl);

		cachedAllModels = await fetchQwenModels(cred.access).catch(() => []);
		if (cachedAllModels.length > 0) {
			// Re-register to trigger modifyModels with the cached data
			ctx.modelRegistry.registerProvider("qwen-ai", {
				...QWEN_PROVIDER_CONFIG,
				baseUrl: baseUrl, // Use OAuth-specific base URL!
				models: defaultModels,
				oauth: makeOAuthConfig(),
			});
		}
	});

	// Print welcome message on first use
	let welcomeShown = false;

	pi.on("before_agent_start", async (_event, ctx) => {
		if (welcomeShown) return;
		if (ctx.model?.provider !== "qwen-ai") return;

		welcomeShown = true;

		const cred = getStoredQwenCredential(ctx);

		if (cred?.type === "oauth" && (cred as any).flow === "subscription") {
			return {
				message: {
					customType: "qwen-welcome",
					content: `Connected to Qwen AI via OAuth (Qwen Subscription: ${(cred as any).plan ?? "active"}).`,
					display: "inline",
				},
			};
		}

		const authMethod = cred?.type === "oauth" ? "OAuth (qwen.ai)" : "API Key (Dashscope)";

		return {
			message: {
				customType: "qwen-welcome",
				content: `Connected to Qwen AI via ${authMethod}. Free tier: 1,000 requests/day via qwen.ai OAuth.`,
				display: "inline",
			},
		};
	});
}
