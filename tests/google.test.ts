import { describe, expect, it } from "vitest";
import {
	DRIVE_FILE_SCOPE,
	GOOGLE_DEVICE_CODE_URL,
	GOOGLE_DEVICE_PAGE,
	GOOGLE_REVOKE_URL,
	GOOGLE_TOKEN_URL,
	GoogleOAuth,
	type DeviceCode,
	type OAuthClient,
} from "../src/auth/google";
import { TokenProvider } from "../src/auth/TokenProvider";
import { OAUTH_CLIENT_REASON, SCOPE_REASON, SyncError } from "../src/net/errors";
import type { HttpClient, HttpRequest, HttpResponse } from "../src/net/http";
import { Logger } from "../src/util/logger";

// ------------------------------------------------------------------ fake HTTP

type Step = HttpResponse | Error | ((request: HttpRequest) => HttpResponse | Promise<HttpResponse>);

/** Replays a script of canned responses (or thrown errors) and records every request. */
class ScriptedHttp implements HttpClient {
	readonly requests: HttpRequest[] = [];
	private readonly script: Step[] = [];

	push(...steps: Step[]): this {
		this.script.push(...steps);
		return this;
	}

	request(request: HttpRequest): Promise<HttpResponse> {
		this.requests.push(request);
		const step = this.script.shift();
		if (step === undefined) {
			return Promise.reject(new Error(`Unscripted request: ${request.method ?? "GET"} ${request.url}`));
		}
		if (step instanceof Error) return Promise.reject(step);
		if (typeof step === "function") return Promise.resolve(step(request));
		return Promise.resolve(step);
	}
}

const encoder = new TextEncoder();

function respond(status: number, body: unknown = {}): HttpResponse {
	const text = typeof body === "string" ? body : JSON.stringify(body);
	const bytes = encoder.encode(text);
	const buffer = new ArrayBuffer(bytes.byteLength);
	new Uint8Array(buffer).set(bytes);
	return { status, headers: {}, arrayBuffer: buffer, text: () => text };
}

function oauthError(status: number, error: string, description = ""): HttpResponse {
	return respond(status, { error, ...(description ? { error_description: description } : {}) });
}

function at<T>(list: readonly T[], index: number): T {
	const item = list[index];
	if (item === undefined) throw new Error(`No item at index ${index} (length ${list.length})`);
	return item;
}

function form(request: HttpRequest): Record<string, string> {
	expect(request.contentType).toBe("application/x-www-form-urlencoded");
	expect(typeof request.body).toBe("string");
	return Object.fromEntries(new URLSearchParams(request.body as string));
}

async function caught(promise: Promise<unknown>): Promise<SyncError> {
	const error = await promise.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(SyncError);
	return error as SyncError;
}

// ------------------------------------------------------------------ setup

const START = Date.parse("2026-06-01T10:00:00.000Z");
const CLIENT: OAuthClient = { id: "client-123.apps.googleusercontent.com", secret: "GOCSPX-secret" };
const REFRESH = "1//refresh-token-value";
const ACCESS = "ya29.access-token-value";

interface Setup {
	oauth: GoogleOAuth;
	http: ScriptedHttp;
	logger: Logger;
	clock: { now: number };
	/** Every sleep, in ms; each also advances the clock. */
	sleeps: number[];
}

function setup(client: OAuthClient = CLIENT): Setup {
	const http = new ScriptedHttp();
	const logger = new Logger("test");
	const clock = { now: START };
	const sleeps: number[] = [];
	const oauth = new GoogleOAuth({
		http,
		client,
		logger,
		now: () => clock.now,
		sleep: (ms) => {
			sleeps.push(ms);
			clock.now += ms;
			return Promise.resolve();
		},
	});
	return { oauth, http, logger, clock, sleeps };
}

function code(overrides: Partial<DeviceCode> = {}): DeviceCode {
	return {
		deviceCode: "device-code-1",
		userCode: "ABCD-EFGH",
		verificationUrl: GOOGLE_DEVICE_PAGE,
		expiresAt: START + 1800_000,
		intervalMs: 5000,
		...overrides,
	};
}

const pending = (): HttpResponse => oauthError(428, "authorization_pending", "Precondition Required");
const granted = (extra: Record<string, unknown> = {}): HttpResponse =>
	respond(200, {
		access_token: ACCESS,
		refresh_token: REFRESH,
		expires_in: 3599,
		scope: DRIVE_FILE_SCOPE,
		token_type: "Bearer",
		...extra,
	});

const never = (): boolean => false;

// ------------------------------------------------------------------ tests

describe("GoogleOAuth configuration", () => {
	it.each([
		["no id", { id: "", secret: "s" }],
		["no secret", { id: "id", secret: "" }],
		["nothing", { id: "", secret: "" }],
	])("is not configured with %s, and every call fails with config before any request", async (_label, client) => {
		const { oauth, http } = setup(client);
		expect(oauth.configured).toBe(false);
		// The OAuth-client reason tells the UI this is a build problem, not a missing Drive folder (K6).
		const missing = { kind: "config", reason: OAUTH_CLIENT_REASON, details: { client: "missing" } };
		await expect(oauth.startDeviceSignIn()).rejects.toMatchObject(missing);
		await expect(oauth.waitForDeviceSignIn(code(), never)).rejects.toMatchObject(missing);
		await expect(oauth.refresher(REFRESH)).rejects.toMatchObject(missing);
		expect(http.requests).toHaveLength(0);
	});

	it("is configured with an id and a secret", () => {
		expect(setup().oauth.configured).toBe(true);
	});
});

describe("GoogleOAuth.startDeviceSignIn", () => {
	it("asks for a code for the drive.file scope and parses the answer", async () => {
		const { oauth, http } = setup();
		http.push(
			respond(200, {
				device_code: "dev-1",
				user_code: "WXYZ-1234",
				verification_url: "https://www.google.com/device",
				expires_in: 1800,
				interval: 5,
			}),
		);

		const result = await oauth.startDeviceSignIn();

		expect(result).toEqual({
			deviceCode: "dev-1",
			userCode: "WXYZ-1234",
			verificationUrl: "https://www.google.com/device",
			expiresAt: START + 1800_000,
			intervalMs: 5000,
		});
		const request = at(http.requests, 0);
		expect(request.url).toBe(GOOGLE_DEVICE_CODE_URL);
		expect(request.method).toBe("POST");
		expect(form(request)).toEqual({ client_id: CLIENT.id, scope: DRIVE_FILE_SCOPE });
		expect(request.timeoutMs).toBeGreaterThan(0);
	});

	it("accepts the RFC 8628 field name verification_uri", async () => {
		const { oauth, http } = setup();
		http.push(respond(200, { device_code: "d", user_code: "u", verification_uri: "https://example.com/activate" }));
		expect((await oauth.startDeviceSignIn()).verificationUrl).toBe("https://example.com/activate");
	});

	it.each([
		["missing", {}],
		["not https", { verification_url: "http://www.google.com/device" }],
		["a javascript: URL", { verification_url: "javascript:alert(1)" }],
		["not a string", { verification_url: 42 }],
	])("falls back to google.com/device when the page is %s", async (_label, extra) => {
		const { oauth, http } = setup();
		http.push(respond(200, { device_code: "d", user_code: "u", ...extra }));
		expect((await oauth.startDeviceSignIn()).verificationUrl).toBe(GOOGLE_DEVICE_PAGE);
	});

	it("reads expires_in and interval given as numeric strings", async () => {
		const { oauth, http } = setup();
		http.push(respond(200, { device_code: "d", user_code: "u", expires_in: "600", interval: "8" }));
		const result = await oauth.startDeviceSignIn();
		expect(result.expiresAt).toBe(START + 600_000);
		expect(result.intervalMs).toBe(8000);
	});

	it.each([
		["missing", {}],
		["zero", { expires_in: 0, interval: 0 }],
		["negative", { expires_in: -5, interval: -1 }],
		["garbage", { expires_in: "soon", interval: null }],
	])("uses 30 min and 5 s when expires_in and interval are %s", async (_label, extra) => {
		const { oauth, http } = setup();
		http.push(respond(200, { device_code: "d", user_code: "u", ...extra }));
		const result = await oauth.startDeviceSignIn();
		expect(result.expiresAt).toBe(START + 1800_000);
		expect(result.intervalMs).toBe(5000);
	});

	it.each([
		["no device_code", { user_code: "u" }],
		["no user_code", { device_code: "d" }],
		["empty codes", { device_code: "", user_code: "" }],
		["numbers", { device_code: 1, user_code: 2 }],
	])("rejects an answer with %s as a server error", async (_label, body) => {
		const { oauth, http } = setup();
		http.push(respond(200, body));
		await expect(oauth.startDeviceSignIn()).rejects.toMatchObject({ kind: "server" });
	});

	it.each([["null"], ["[]"], ["<html>oops</html>"], [""]])("treats a 200 body of %j as no code (server), not a crash", async (body) => {
		const { oauth, http } = setup();
		http.push(respond(200, body));
		await expect(oauth.startDeviceSignIn()).rejects.toMatchObject({ kind: "server" });
	});

	it.each([
		[401, "invalid_client", "config"],
		[401, "deleted_client", "config"],
		[400, "unauthorized_client", "config"],
		[400, "invalid_scope", "config"],
		[403, "disabled_client", "config"],
		[400, "invalid_request", "auth"],
		[500, "internal_failure", "server"],
		[503, "", "server"],
		[408, "", "server"],
		[429, "rate_limit_exceeded", "rate-limit"],
	])("classifies HTTP %i %s as %s", async (status, error, kind) => {
		const { oauth, http } = setup();
		http.push(error ? oauthError(status, error, "described") : respond(status, "<html>error</html>"));
		const thrown = await caught(oauth.startDeviceSignIn());
		expect(thrown.kind).toBe(kind);
		expect(thrown.status).toBe(status);
		if (error) {
			// A client problem gets the one reason the UI keys on; Google's code moves to details.
			if (kind === "config") {
				expect(thrown.reason).toBe(OAUTH_CLIENT_REASON);
				expect(thrown.details).toEqual({ client: "rejected", oauthError: error });
			} else {
				expect(thrown.reason).toBe(error);
				expect(thrown.details).toBeUndefined();
			}
			expect(thrown.message).toContain(error);
			expect(thrown.message).toContain("described");
		}
	});

	it("names an OAuth error without a description only once", async () => {
		const { oauth, http } = setup();
		http.push(oauthError(400, "invalid_request"));
		const thrown = await caught(oauth.startDeviceSignIn());
		expect(thrown.message).toBe("Could not start sign-in: HTTP 400 invalid_request");
	});

	it("passes a network failure through", async () => {
		const { oauth, http } = setup();
		http.push(new SyncError("network", "offline"));
		await expect(oauth.startDeviceSignIn()).rejects.toMatchObject({ kind: "network" });
	});
});

describe("GoogleOAuth.waitForDeviceSignIn", () => {
	it("waits one interval, then polls the token endpoint with the device code", async () => {
		const { oauth, http, sleeps } = setup();
		http.push(granted());

		const result = await oauth.waitForDeviceSignIn(code(), never);

		expect(result).toEqual({
			status: "granted",
			refreshToken: REFRESH,
			token: { accessToken: ACCESS, expiresAt: START + 5000 + 3599_000 },
		});
		expect(sleeps).toEqual([5000]);
		const request = at(http.requests, 0);
		expect(request.url).toBe(GOOGLE_TOKEN_URL);
		expect(request.method).toBe("POST");
		expect(form(request)).toEqual({
			client_id: CLIENT.id,
			client_secret: CLIENT.secret,
			device_code: "device-code-1",
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
		});
	});

	it("registers both tokens for log redaction", async () => {
		const { oauth, http, logger } = setup();
		http.push(granted());
		await oauth.waitForDeviceSignIn(code(), never);
		expect(logger.redact(`${REFRESH} ${ACCESS}`)).toBe("[redacted] [redacted]");
	});

	it("keeps polling at the same interval while authorization is pending", async () => {
		const { oauth, http, sleeps } = setup();
		http.push(pending(), pending(), pending(), granted());
		await expect(oauth.waitForDeviceSignIn(code(), never)).resolves.toMatchObject({ status: "granted" });
		expect(sleeps).toEqual([5000, 5000, 5000, 5000]);
		expect(http.requests).toHaveLength(4);
	});

	it("slow_down adds 5 s to this and every later interval", async () => {
		const { oauth, http, sleeps } = setup();
		http.push(pending(), oauthError(428, "slow_down"), pending(), oauthError(403, "slow_down"), pending(), granted());
		await oauth.waitForDeviceSignIn(code(), never);
		expect(sleeps).toEqual([5000, 5000, 10_000, 10_000, 15_000, 15_000]);
	});

	it("treats HTTP 429 like slow_down", async () => {
		const { oauth, http, sleeps } = setup();
		http.push(respond(429, "Too Many Requests"), granted());
		await oauth.waitForDeviceSignIn(code(), never);
		expect(sleeps).toEqual([5000, 10_000]);
	});

	it.each([[500], [502], [503], [408]])("keeps polling through HTTP %i", async (status) => {
		const { oauth, http, sleeps } = setup();
		http.push(respond(status, "<html>busy</html>"), granted());
		await expect(oauth.waitForDeviceSignIn(code(), never)).resolves.toMatchObject({ status: "granted" });
		expect(sleeps).toEqual([5000, 5000]);
	});

	it("keeps polling through network failures and timeouts", async () => {
		const { oauth, http } = setup();
		http.push(new SyncError("network", "offline"), new SyncError("timeout", "slow"), pending(), granted());
		await expect(oauth.waitForDeviceSignIn(code(), never)).resolves.toMatchObject({ status: "granted" });
		expect(http.requests).toHaveLength(4);
	});

	it("stops with an expired error once the code expires while offline", async () => {
		const { oauth, http, clock } = setup();
		for (let i = 0; i < 10; i++) http.push(new SyncError("network", "offline"));
		const error = await caught(oauth.waitForDeviceSignIn(code({ expiresAt: START + 20_000 }), never));
		expect(error.kind).toBe("auth");
		expect(error.reason).toBe("expired_token");
		// Polled at 5, 10, 15 and 20 s; then the code was past its expiry.
		expect(http.requests).toHaveLength(4);
		expect(clock.now).toBe(START + 20_000);
	});

	it("does not poll at all for a code that already expired", async () => {
		const { oauth, http } = setup();
		const error = await caught(oauth.waitForDeviceSignIn(code({ expiresAt: START }), never));
		expect(error.reason).toBe("expired_token");
		expect(http.requests).toHaveLength(0);
	});

	it("rethrows an error that is not a connection problem instead of polling on", async () => {
		const { oauth, http } = setup();
		http.push(new TypeError("bug"), granted());
		await expect(oauth.waitForDeviceSignIn(code(), never)).rejects.toBeInstanceOf(TypeError);
		expect(http.requests).toHaveLength(1);
	});

	it("access_denied is an auth error", async () => {
		const { oauth, http } = setup();
		http.push(pending(), oauthError(403, "access_denied", "Forbidden"));
		const error = await caught(oauth.waitForDeviceSignIn(code(), never));
		expect(error.kind).toBe("auth");
		expect(error.reason).toBe("access_denied");
		expect(error.message).toBe("Access to Google Drive was not allowed.");
	});

	it("expired_token ends the wait with an expired error", async () => {
		const { oauth, http } = setup();
		http.push(pending(), oauthError(400, "expired_token"));
		const error = await caught(oauth.waitForDeviceSignIn(code(), never));
		expect(error.kind).toBe("auth");
		expect(error.reason).toBe("expired_token");
		expect(http.requests).toHaveLength(2);
	});

	it.each([
		["invalid_client", "config", OAUTH_CLIENT_REASON],
		["unauthorized_client", "config", OAUTH_CLIENT_REASON],
		["invalid_grant", "auth", "invalid_grant"],
		["invalid_request", "auth", "invalid_request"],
	])("%s ends the wait as %s", async (error, kind, reason) => {
		const { oauth, http } = setup();
		http.push(oauthError(400, error));
		await expect(oauth.waitForDeviceSignIn(code(), never)).rejects.toMatchObject({ kind, reason });
	});

	// adv-auth#7: a device code can be exchanged once; Google answers a second poll with invalid_grant.
	it("explains invalid_grant as a used or expired code, not as a raw HTTP 400", async () => {
		const { oauth, http } = setup();
		http.push(pending(), oauthError(400, "invalid_grant", "Bad Request"));
		const error = await caught(oauth.waitForDeviceSignIn(code(), never));
		expect(error).toMatchObject({ kind: "auth", reason: "invalid_grant", status: 400 });
		expect(error.message).toBe("The code was already used or expired. Start sign-in again.");
	});

	it("after a poll timed out (its reply may have collected the tokens), invalid_grant gets the same clear message", async () => {
		const { oauth, http } = setup();
		http.push(pending(), new SyncError("timeout", "POST oauth2.googleapis.com timed out"), oauthError(400, "invalid_grant"));
		const error = await caught(oauth.waitForDeviceSignIn(code(), never));
		expect(error.message).toBe("The code was already used or expired. Start sign-in again.");
		expect(error.message).not.toContain("HTTP");
		expect(http.requests).toHaveLength(3);
	});

	it("does not claim the code expired unconfirmed when a reply was lost on the way", async () => {
		const lost = setup();
		lost.http.push(new SyncError("network", "connection reset"), oauthError(400, "expired_token"));
		const afterLoss = await caught(lost.oauth.waitForDeviceSignIn(code(), never));
		expect(afterLoss).toMatchObject({ kind: "auth", reason: "expired_token" });
		expect(afterLoss.message).toBe("The code was already used or expired. Start sign-in again.");

		const clean = setup();
		clean.http.push(pending(), oauthError(400, "expired_token"));
		const plain = await caught(clean.oauth.waitForDeviceSignIn(code(), never));
		expect(plain.message).toBe("The code expired before it was confirmed. Start again.");
	});

	it("returns cancelled without polling when cancelled during the wait", async () => {
		const { oauth, http } = setup();
		await expect(oauth.waitForDeviceSignIn(code(), () => true)).resolves.toEqual({ status: "cancelled" });
		expect(http.requests).toHaveLength(0);
	});

	it("returns cancelled after a few polls once the flag flips", async () => {
		const { oauth, http } = setup();
		let cancelled = false;
		http.push(pending(), (_request) => {
			cancelled = true;
			return pending();
		});
		await expect(oauth.waitForDeviceSignIn(code(), () => cancelled)).resolves.toEqual({ status: "cancelled" });
		expect(http.requests).toHaveLength(2);
	});

	it("revokes a grant that arrives just after cancelling", async () => {
		const { oauth, http } = setup();
		let cancelled = false;
		http.push(() => {
			cancelled = true;
			return granted();
		}, respond(200, {}));
		await expect(oauth.waitForDeviceSignIn(code(), () => cancelled)).resolves.toEqual({ status: "cancelled" });
		await Promise.resolve();
		const revoke = at(http.requests, 1);
		expect(revoke.url).toBe(GOOGLE_REVOKE_URL);
		expect(form(revoke)).toEqual({ token: REFRESH });
	});

	it("rejects a grant without Drive access and revokes it", async () => {
		const { oauth, http } = setup();
		http.push(granted({ scope: "openid https://www.googleapis.com/auth/userinfo.email" }), respond(200, {}));
		const error = await caught(oauth.waitForDeviceSignIn(code(), never));
		expect(error.kind).toBe("auth");
		expect(error.reason).toBe(SCOPE_REASON);
		await Promise.resolve();
		expect(at(http.requests, 1).url).toBe(GOOGLE_REVOKE_URL);
		expect(form(at(http.requests, 1))).toEqual({ token: REFRESH });
	});

	it("accepts drive.file among other scopes, and a grant that lists no scope", async () => {
		const first = setup();
		first.http.push(granted({ scope: `openid ${DRIVE_FILE_SCOPE}  https://www.googleapis.com/auth/userinfo.email` }));
		await expect(first.oauth.waitForDeviceSignIn(code(), never)).resolves.toMatchObject({ status: "granted" });

		const second = setup();
		second.http.push(granted({ scope: undefined }));
		await expect(second.oauth.waitForDeviceSignIn(code(), never)).resolves.toMatchObject({ status: "granted" });
	});

	it("does not accept a scope that only resembles drive.file", async () => {
		const { oauth, http } = setup();
		http.push(granted({ scope: `${DRIVE_FILE_SCOPE}.readonly` }), respond(200, {}));
		await expect(oauth.waitForDeviceSignIn(code(), never)).rejects.toMatchObject({ reason: SCOPE_REASON });
	});

	it.each([
		["no refresh token", { refresh_token: undefined }],
		["an empty refresh token", { refresh_token: "" }],
		["no access token", { access_token: undefined }],
		["an empty access token", { access_token: "" }],
	])("treats a grant with %s as a server error", async (_label, extra) => {
		const { oauth, http } = setup();
		http.push(granted(extra));
		await expect(oauth.waitForDeviceSignIn(code(), never)).rejects.toMatchObject({ kind: "server" });
	});

	it("uses 50 minutes when the grant has no usable expires_in", async () => {
		const { oauth, http } = setup();
		http.push(granted({ expires_in: "never" }));
		const result = await oauth.waitForDeviceSignIn(code(), never);
		expect(result.status === "granted" ? result.token.expiresAt : 0).toBe(START + 5000 + 3000_000);
	});
});

describe("GoogleOAuth.refresher", () => {
	it("posts the refresh grant as a form and returns the token with its expiry", async () => {
		const { oauth, http } = setup();
		http.push(respond(200, { access_token: ACCESS, expires_in: 3599, token_type: "Bearer" }));

		await expect(oauth.refresher(REFRESH)).resolves.toEqual({ accessToken: ACCESS, expiresAt: START + 3599_000 });

		const request = at(http.requests, 0);
		expect(request.url).toBe(GOOGLE_TOKEN_URL);
		expect(request.method).toBe("POST");
		expect(form(request)).toEqual({
			client_id: CLIENT.id,
			client_secret: CLIENT.secret,
			refresh_token: REFRESH,
			grant_type: "refresh_token",
		});
	});

	it("form-encodes values with special characters", async () => {
		const { oauth, http } = setup({ id: "id&x=1", secret: "s+e/c=r t" });
		http.push(respond(200, { access_token: ACCESS }));
		await oauth.refresher("1//a+b/c=");
		expect(form(at(http.requests, 0))).toMatchObject({ client_id: "id&x=1", client_secret: "s+e/c=r t", refresh_token: "1//a+b/c=" });
	});

	it("uses 50 minutes when expires_in is missing", async () => {
		const { oauth, http } = setup();
		http.push(respond(200, { access_token: ACCESS }));
		await expect(oauth.refresher(REFRESH)).resolves.toEqual({ accessToken: ACCESS, expiresAt: START + 3000_000 });
	});

	it.each([
		[400, "invalid_grant", "auth"],
		[401, "unauthorized_client", "auth"],
		[400, "invalid_request", "auth"],
		[401, "invalid_client", "config"],
		[401, "deleted_client", "config"],
		[403, "disabled_client", "config"],
		[500, "internal_failure", "server"],
		[503, "", "server"],
		[408, "", "server"],
		[429, "", "rate-limit"],
	])("classifies HTTP %i %s as %s", async (status, error, kind) => {
		const { oauth, http } = setup();
		http.push(error ? oauthError(status, error, "Token has been expired or revoked.") : respond(status, "<html/>"));
		const thrown = await caught(oauth.refresher(REFRESH));
		expect(thrown.kind).toBe(kind);
		expect(thrown.status).toBe(status);
		if (error) expect(thrown.reason).toBe(kind === "config" ? OAUTH_CLIENT_REASON : error);
		if (kind === "config") expect(thrown.details).toEqual({ client: "rejected", oauthError: error });
	});

	it.each([["restricted_client"], ["invalid_scope"]])("a refresh refused with %s is an OAuth-client problem (adv-auth#3)", async (error) => {
		const { oauth, http } = setup();
		http.push(oauthError(400, error));
		await expect(oauth.refresher(REFRESH)).rejects.toMatchObject({
			kind: "config",
			reason: OAUTH_CLIENT_REASON,
			details: { oauthError: error },
		});
	});

	it.each([["{}"], ['{"access_token":""}'], ['{"access_token":5}'], ["null"], ["not json"]])(
		"a 200 without an access token (%s) is a server error",
		async (body) => {
			const { oauth, http } = setup();
			http.push(respond(200, body));
			await expect(oauth.refresher(REFRESH)).rejects.toMatchObject({ kind: "server" });
		},
	);

	it("passes network failures through", async () => {
		const { oauth, http } = setup();
		http.push(new SyncError("timeout", "slow"));
		await expect(oauth.refresher(REFRESH)).rejects.toMatchObject({ kind: "timeout" });
	});

	it("works as the refresher of a TokenProvider", async () => {
		const { oauth, http, logger } = setup();
		http.push(respond(200, { access_token: ACCESS, expires_in: 3599 }));
		const tokens = new TokenProvider({ getRefreshToken: () => REFRESH, refresh: oauth.refresher, logger, now: () => START });
		await expect(tokens.getToken()).resolves.toBe(ACCESS);
		await expect(tokens.getToken()).resolves.toBe(ACCESS);
		expect(http.requests).toHaveLength(1);
	});
});

describe("GoogleOAuth.revoke", () => {
	it("posts the token to the revoke endpoint and reports success", async () => {
		const { oauth, http } = setup();
		http.push(respond(200, {}));
		await expect(oauth.revoke(REFRESH)).resolves.toBe(true);
		const request = at(http.requests, 0);
		expect(request.url).toBe(GOOGLE_REVOKE_URL);
		expect(request.method).toBe("POST");
		expect(form(request)).toEqual({ token: REFRESH });
	});

	it("counts a token Google no longer knows as revoked", async () => {
		const { oauth, http } = setup();
		http.push(oauthError(400, "invalid_token"));
		await expect(oauth.revoke(REFRESH)).resolves.toBe(true);
	});

	it("never throws, and reports false when the revocation is not confirmed", async () => {
		const { oauth, http } = setup();
		http.push(
			respond(503, "<html/>"),
			oauthError(400, "invalid_request"),
			new SyncError("network", "offline"),
			new TypeError("bug"),
		);
		await expect(oauth.revoke(REFRESH)).resolves.toBe(false);
		await expect(oauth.revoke(REFRESH)).resolves.toBe(false);
		await expect(oauth.revoke(REFRESH)).resolves.toBe(false);
		await expect(oauth.revoke(REFRESH)).resolves.toBe(false);
		expect(http.requests).toHaveLength(4);
	});

	it("does nothing without a token", async () => {
		const { oauth, http } = setup();
		await expect(oauth.revoke("")).resolves.toBe(true);
		expect(http.requests).toHaveLength(0);
	});

	it("works even when the build has no client", async () => {
		const { oauth, http } = setup({ id: "", secret: "" });
		http.push(respond(200, {}));
		await oauth.revoke(REFRESH);
		expect(http.requests).toHaveLength(1);
	});
});
