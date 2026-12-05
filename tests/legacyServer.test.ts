import { describe, expect, it } from "vitest";
import { LEGACY_REFRESH_URL, legacyServerRefresher } from "../src/auth/legacyServer";
import { TokenProvider, type Refresher } from "../src/auth/TokenProvider";
import { SyncError } from "../src/net/errors";
import type { HttpClient, HttpRequest, HttpResponse } from "../src/net/http";
import { Logger } from "../src/util/logger";

// ------------------------------------------------------------------ fake HTTP

type Step = HttpResponse | Error;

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
		if (step === undefined) return Promise.reject(new Error(`Unscripted request: ${request.url}`));
		if (step instanceof Error) return Promise.reject(step);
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

function at<T>(list: readonly T[], index: number): T {
	const item = list[index];
	if (item === undefined) throw new Error(`No item at index ${index} (length ${list.length})`);
	return item;
}

const NOW = Date.parse("2026-06-01T10:00:00.000Z");
const URL_ = "https://old-server.example.com/auth/obsidian/refresh-token";
const REFRESH = "1//legacy-refresh-token";

function setup(): { http: ScriptedHttp; refresh: Refresher } {
	const http = new ScriptedHttp();
	return { http, refresh: legacyServerRefresher(http, URL_, () => NOW) };
}

async function expiresAtFor(body: Record<string, unknown>): Promise<number | undefined> {
	const { http, refresh } = setup();
	http.push(respond(200, { access_token: "ya29.x", ...body }));
	return (await refresh(REFRESH)).expiresAt;
}

// ------------------------------------------------------------------ tests

describe("legacyServerRefresher request", () => {
	it("POSTs JSON with the token as refreshToken and refresh_token", async () => {
		const { http, refresh } = setup();
		http.push(respond(200, { access_token: "ya29.x", expires_in: 3599 }));

		await refresh(REFRESH);

		const request = at(http.requests, 0);
		expect(request.url).toBe(URL_);
		expect(request.method).toBe("POST");
		expect(request.contentType).toBe("application/json");
		expect(JSON.parse(request.body as string)).toEqual({ refreshToken: REFRESH, refresh_token: REFRESH });
		expect(request.timeoutMs).toBe(30_000);
	});

	it("points at the old plugin's server by default", () => {
		expect(LEGACY_REFRESH_URL).toMatch(/^https:\/\/.+\/refresh-token$/);
	});

	it("returns the access token", async () => {
		const { http, refresh } = setup();
		http.push(respond(200, { access_token: "ya29.legacy", expires_in: 3599 }));
		await expect(refresh(REFRESH)).resolves.toEqual({ accessToken: "ya29.legacy", expiresAt: NOW + 3599_000 });
	});
});

describe("legacyServerRefresher expiry", () => {
	it("reads expires_in in seconds, as a number or a numeric string", async () => {
		expect(await expiresAtFor({ expires_in: 3599 })).toBe(NOW + 3599_000);
		expect(await expiresAtFor({ expires_in: "3600" })).toBe(NOW + 3600_000);
	});

	it("prefers expires_in over expiry_date", async () => {
		expect(await expiresAtFor({ expires_in: 600, expiry_date: NOW + 3_600_000 })).toBe(NOW + 600_000);
	});

	it("reads expiry_date as epoch ms, number or numeric string", async () => {
		expect(await expiresAtFor({ expiry_date: NOW + 3_000_000 })).toBe(NOW + 3_000_000);
		expect(await expiresAtFor({ expiry_date: String(NOW + 3_000_000) })).toBe(NOW + 3_000_000);
	});

	it("reads a small epoch as seconds", async () => {
		const seconds = Math.floor((NOW + 3_000_000) / 1000);
		expect(await expiresAtFor({ expiry_date: seconds })).toBe(seconds * 1000);
		expect(await expiresAtFor({ expiry_date: String(seconds) })).toBe(seconds * 1000);
	});

	it("reads expiry_date as an ISO date", async () => {
		const iso = new Date(NOW + 3_000_000).toISOString();
		expect(await expiresAtFor({ expiry_date: iso })).toBe(NOW + 3_000_000);
	});

	it.each([
		["nothing", {}],
		["garbage strings", { expires_in: "soon", expiry_date: "tomorrow-ish" }],
		["blank strings", { expires_in: " ", expiry_date: "" }],
		["wrong types", { expires_in: true, expiry_date: { at: 1 } }],
		["null", { expires_in: null, expiry_date: null }],
	])("leaves the expiry out for %s", async (_label, body) => {
		const { http, refresh } = setup();
		http.push(respond(200, { access_token: "ya29.x", ...body }));
		const result = await refresh(REFRESH);
		expect(result).toEqual({ accessToken: "ya29.x" });
		expect("expiresAt" in result).toBe(false);
	});

	it("feeds TokenProvider, which uses 50 minutes without an expiry", async () => {
		const http = new ScriptedHttp();
		http.push(respond(200, { access_token: "ya29.a" }), respond(200, { access_token: "ya29.b" }));
		let now = NOW;
		const tokens = new TokenProvider({
			getRefreshToken: () => REFRESH,
			refresh: legacyServerRefresher(http, URL_, () => now),
			logger: new Logger("test"),
			now: () => now,
		});
		expect(await tokens.getToken()).toBe("ya29.a");
		now = NOW + 45 * 60_000 - 1;
		expect(await tokens.getToken()).toBe("ya29.a");
		now = NOW + 45 * 60_000;
		expect(await tokens.getToken()).toBe("ya29.b");
	});
});

// adv-auth#5: an "auth" error makes Synx delete the stored old-plugin token, which may be the
// only copy left. Only an answer that definitely refuses the token may be "auth".
describe("legacyServerRefresher errors", () => {
	it.each([["{}"], ["[]"], ['{"access_token":""}'], ['{"access_token":42}'], ['{"token":"ya29.x"}']])(
		"a 200 object without a usable access token (%s) is a server error: the token is kept",
		async (body) => {
			const { http, refresh } = setup();
			http.push(respond(200, body));
			await expect(refresh(REFRESH)).rejects.toMatchObject({ kind: "server" });
		},
	);

	it.each([
		["an OAuth error", { error: "invalid_grant", error_description: "Token has been expired or revoked." }, "invalid_grant"],
		["a wrapped library error", { response: { data: { error: "invalid_grant" } }, code: 400 }, undefined],
	])("a 200 that carries Google's refusal (%s) is auth", async (_label, body, reason) => {
		const { http, refresh } = setup();
		http.push(respond(200, body));
		const error = await refresh(REFRESH).catch((thrown: unknown) => thrown);
		expect(error).toMatchObject({ kind: "auth" });
		expect((error as SyncError).reason).toBe(reason);
	});

	it.each([["not json"], ["<html>ok</html>"], ["null"], ["5"], ['"ya29.x"']])("an unreadable 200 body (%s) is a server error", async (body) => {
		const { http, refresh } = setup();
		http.push(respond(200, body));
		await expect(refresh(REFRESH)).rejects.toMatchObject({ kind: "server" });
	});

	it.each([
		[500, "server"],
		[502, "server"],
		[503, "server"],
		[408, "server"],
		[429, "rate-limit"],
		// A 401 is HTTP's own "these credentials are refused"; App Engine never sends one by itself.
		[401, "auth"],
		// An HTML 400, 403 (quota, access page) or 404 (moved route) says nothing about the token.
		[400, "server"],
		[403, "server"],
		[404, "server"],
		[405, "server"],
	])("HTTP %i with an HTML body is %s", async (status, kind) => {
		const { http, refresh } = setup();
		http.push(respond(status, "<html>error</html>"));
		const error = await refresh(REFRESH).catch((thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(SyncError);
		expect(error).toMatchObject({ kind, status });
		expect((error as SyncError).message).toContain(`HTTP ${status}`);
	});

	it("says that the old server refused a request it gave no token reason for", async () => {
		const { http, refresh } = setup();
		http.push(respond(403, "<html>Over Quota</html>"));
		const error = await refresh(REFRESH).catch((thrown: unknown) => thrown);
		expect((error as SyncError).message).toBe("Old sign-in server: HTTP 403 (the old sign-in server refused the request)");
	});

	it("keeps the OAuth error reason of the old server's answer", async () => {
		const { http, refresh } = setup();
		http.push(respond(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }));
		const error = await refresh(REFRESH).catch((thrown: unknown) => thrown);
		expect(error).toMatchObject({ kind: "auth", reason: "invalid_grant", status: 400 });
		expect((error as SyncError).message).toContain("Token has been expired or revoked.");
	});

	it.each([
		["400 invalid_token", 400, { error: "invalid_token" }],
		["400 unauthorized_client (a token of another client)", 400, { error: "unauthorized_client" }],
		["403 with Google's invalidCredentials", 403, { error: { code: 403, errors: [{ reason: "invalidCredentials" }] } }],
		["400 plain text", 400, "invalid_grant"],
		["500 quoting Google's refusal", 500, "Error: invalid_grant at OAuth2Client.refreshTokenNoCache"],
	])("%s is a definite refusal (auth)", async (_label, status, body) => {
		const { http, refresh } = setup();
		http.push(respond(status, body));
		await expect(refresh(REFRESH)).rejects.toMatchObject({ kind: "auth", status });
	});

	it.each([
		["invalid_request", { error: "invalid_request" }],
		["an API error of another kind", { error: { code: 400, errors: [{ reason: "badRequest" }] } }],
		["an empty body", ""],
	])("a 400 with %s does not name the token: server, the token is kept", async (_label, body) => {
		const { http, refresh } = setup();
		http.push(respond(400, body));
		await expect(refresh(REFRESH)).rejects.toMatchObject({ kind: "server", status: 400 });
	});

	it("keeps a Google API error reason forwarded by the old server", async () => {
		const { http, refresh } = setup();
		http.push(respond(401, { error: { code: 401, message: "Invalid Credentials", errors: [{ reason: "authError" }] } }));
		await expect(refresh(REFRESH)).rejects.toMatchObject({ kind: "auth", reason: "authError" });
	});

	it("passes network failures through", async () => {
		const { http, refresh } = setup();
		http.push(new SyncError("network", "offline"));
		await expect(refresh(REFRESH)).rejects.toMatchObject({ kind: "network" });
	});
});
