import { afterEach, describe, expect, it, vi } from "vitest";
import { safeText } from "../src/net/http";
import {
	OAUTH_CLIENT_REASON,
	SCOPE_REASON,
	SyncError,
	errorMessage,
	httpError,
	isSyncError,
	parseGoogleError,
	toSyncError,
	type ErrorKind,
} from "../src/net/errors";

/** Drive v3 style error body: `{ error: { errors: [{ reason }], message } }`. */
function driveBody(reason: string, message = "boom"): string {
	return JSON.stringify({ error: { code: 403, message, errors: [{ domain: "usageLimits", reason, message }] } });
}

describe("parseGoogleError", () => {
	it("reads errors[0].reason and message from a Drive error body", () => {
		expect(parseGoogleError(driveBody("userRateLimitExceeded", "User rate limit exceeded."))).toEqual({
			reason: "userRateLimitExceeded",
			message: "User rate limit exceeded.",
		});
	});

	it("falls back to error.status when there is no errors[] array", () => {
		const body = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota" } });
		expect(parseGoogleError(body)).toEqual({ reason: "RESOURCE_EXHAUSTED", message: "Quota" });
	});

	it("prefers errors[0].reason over error.status", () => {
		const body = JSON.stringify({
			error: { status: "PERMISSION_DENIED", message: "m", errors: [{ reason: "insufficientScopes" }] },
		});
		expect(parseGoogleError(body).reason).toBe("insufficientScopes");
	});

	it("reports Google's real missing-scope 403 as the scope reason (A14)", () => {
		// What Drive sends when the user unticked Drive access on the consent screen.
		const body = JSON.stringify({
			error: {
				code: 403,
				message: "Request had insufficient authentication scopes.",
				errors: [{ message: "Insufficient Permission", domain: "global", reason: "insufficientPermissions" }],
				status: "PERMISSION_DENIED",
				details: [
					{
						"@type": "type.googleapis.com/google.rpc.ErrorInfo",
						reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
						domain: "googleapis.com",
						metadata: { service: "drive.googleapis.com" },
					},
				],
			},
		});
		expect(parseGoogleError(body)).toEqual({ reason: SCOPE_REASON, message: "Request had insufficient authentication scopes." });
	});

	it.each([
		["errors[0].reason insufficientPermissions alone", { errors: [{ reason: "insufficientPermissions" }] }],
		["details[].reason alone, with only a status", { status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] }],
		["a later details entry", { details: [{ "@type": "x.Help" }, { reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] }],
		["errors[0].reason ACCESS_TOKEN_SCOPE_INSUFFICIENT", { errors: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] }],
	])("recognises a missing scope from %s", (_label, error) => {
		expect(parseGoogleError(JSON.stringify({ error })).reason).toBe(SCOPE_REASON);
	});

	it("keeps errors[0].reason when details carry another reason", () => {
		const body = JSON.stringify({
			error: { errors: [{ reason: "userRateLimitExceeded" }], details: [{ reason: "RATE_LIMIT_EXCEEDED" }], status: "PERMISSION_DENIED" },
		});
		expect(parseGoogleError(body).reason).toBe("userRateLimitExceeded");
	});

	it.each([
		["errors that is not an array", { errors: { reason: "x" }, status: "UNAVAILABLE" }, "UNAVAILABLE"],
		["details that is not an array", { details: "ACCESS_TOKEN_SCOPE_INSUFFICIENT", status: "S" }, "S"],
		["a numeric reason", { errors: [{ reason: 5 }], status: "S" }, "S"],
		["an empty reason", { errors: [{ reason: "" }], status: "S" }, "S"],
		["null entries", { errors: [null], details: [null], status: "S" }, "S"],
	])("ignores malformed fields: %s", (_label, error, reason) => {
		expect(parseGoogleError(JSON.stringify({ error })).reason).toBe(reason);
	});

	it("ignores a non-string message or error_description", () => {
		expect(parseGoogleError(JSON.stringify({ error: { message: 5, status: "S" } }))).toEqual({ reason: "S" });
		expect(parseGoogleError(JSON.stringify({ error: "invalid_grant", error_description: 5 }))).toEqual({
			reason: "invalid_grant",
			message: "invalid_grant",
		});
	});

	it("understands the OAuth form { error, error_description }", () => {
		const body = JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." });
		expect(parseGoogleError(body)).toEqual({ reason: "invalid_grant", message: "Token has been expired or revoked." });
	});

	it("uses the OAuth error code as the message when there is no description", () => {
		expect(parseGoogleError(JSON.stringify({ error: "unauthorized_client" }))).toEqual({
			reason: "unauthorized_client",
			message: "unauthorized_client",
		});
	});

	it("omits absent fields instead of setting them to undefined", () => {
		const parsed = parseGoogleError(JSON.stringify({ error: { message: "only message" } }));
		expect(parsed).toEqual({ message: "only message" });
		expect("reason" in parsed).toBe(false);
	});

	it.each([["not json"], [""], ["null"], ["[]"], ["{}"], ["<html>502 Bad Gateway</html>"]])(
		"returns {} for a body without a Google error: %j",
		(body) => {
			expect(parseGoogleError(body)).toEqual({});
		},
	);
});

describe("httpError classification", () => {
	const RATE_LIMIT_REASONS = ["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "RESOURCE_EXHAUSTED"];
	const QUOTA_REASONS = ["storageQuotaExceeded", "quotaExceeded"];
	const AUTH_REASONS = [
		"authError",
		"invalidCredentials",
		"invalid_grant",
		"unauthorized_client",
		"insufficientPermissions",
		"insufficientScopes",
		"ACCESS_TOKEN_SCOPE_INSUFFICIENT",
	];

	it("401 is auth, with or without a body", () => {
		expect(httpError("op", 401, "").kind).toBe("auth");
		expect(httpError("op", 401, driveBody("authError")).kind).toBe("auth");
		expect(httpError("op", 401, driveBody("somethingElse")).kind).toBe("auth");
	});

	it.each(RATE_LIMIT_REASONS)("403 %s is rate-limit", (reason) => {
		const error = httpError("op", 403, driveBody(reason));
		expect(error.kind).toBe("rate-limit");
		expect(error.reason).toBe(reason);
		expect(error.transient).toBe(true);
	});

	it.each(QUOTA_REASONS)("403 %s is quota", (reason) => {
		const error = httpError("op", 403, driveBody(reason));
		expect(error.kind).toBe("quota");
		expect(error.transient).toBe(false);
	});

	it.each(AUTH_REASONS)("403 %s is auth", (reason) => {
		const error = httpError("op", 403, driveBody(reason));
		expect(error.kind).toBe("auth");
		expect(error.transient).toBe(false);
	});

	it.each(["insufficientPermissions", "insufficientScopes", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"])(
		"403 %s carries the scope reason the UI keys its re-grant hint on",
		(reason) => {
			const error = httpError("listFolder", 403, driveBody(reason, "Request had insufficient authentication scopes."));
			expect(error.kind).toBe("auth");
			expect(error.reason).toBe(SCOPE_REASON);
			expect(error.message).toContain("insufficient authentication scopes");
		},
	);

	it("an auth reason wins regardless of status (e.g. 400 invalid_grant from the OAuth endpoint)", () => {
		const body = JSON.stringify({ error: "invalid_grant", error_description: "Bad Request" });
		expect(httpError("refresh", 400, body).kind).toBe("auth");
	});

	it.each([["forbidden"], ["insufficientFilePermissions"], ["appNotAuthorizedToFile"], ["domainPolicy"]])(
		"403 with another reason (%s) is a plain client error",
		(reason) => {
			expect(httpError("op", 403, driveBody(reason)).kind).toBe("client");
		},
	);

	it("403 without a parsable body is a client error", () => {
		expect(httpError("op", 403, "").kind).toBe("client");
		expect(httpError("op", 403, "<html>Forbidden</html>").kind).toBe("client");
	});

	it("rate-limit reasons on a non-403 4xx are not treated as rate limits", () => {
		expect(httpError("op", 400, driveBody("rateLimitExceeded")).kind).toBe("client");
		expect(httpError("op", 400, driveBody("storageQuotaExceeded")).kind).toBe("client");
	});

	it("404 is not-found", () => {
		expect(httpError("op", 404, driveBody("notFound")).kind).toBe("not-found");
		expect(httpError("op", 404, "").kind).toBe("not-found");
	});

	it("408 is timeout", () => {
		const error = httpError("op", 408, "");
		expect(error.kind).toBe("timeout");
		expect(error.transient).toBe(true);
	});

	it("429 is rate-limit with or without a body", () => {
		expect(httpError("op", 429, "").kind).toBe("rate-limit");
		expect(httpError("op", 429, JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED" } })).kind).toBe("rate-limit");
	});

	it.each([500, 502, 503, 504, 599])("%i is server", (status) => {
		const error = httpError("op", status, "<html>oops</html>");
		expect(error.kind).toBe("server");
		expect(error.transient).toBe(true);
	});

	it.each([400, 405, 409, 410, 411, 412, 413, 416])("%i is client", (status) => {
		const error = httpError("op", status, driveBody("badRequest"));
		expect(error.kind).toBe("client");
		expect(error.transient).toBe(false);
	});

	it("carries status, reason and a readable message", () => {
		const error = httpError("createFile", 403, driveBody("storageQuotaExceeded", "The user's Drive storage quota has been exceeded."));
		expect(error).toBeInstanceOf(SyncError);
		expect(error.name).toBe("SyncError");
		expect(error.status).toBe(403);
		expect(error.reason).toBe("storageQuotaExceeded");
		expect(error.message).toContain("createFile failed: HTTP 403 storageQuotaExceeded");
		expect(error.message).toContain("The user's Drive storage quota has been exceeded.");
	});

	it("leaves reason undefined and keeps the message short without a body", () => {
		const error = httpError("getFile", 500, "");
		expect(error.reason).toBeUndefined();
		expect(error.message).toBe("getFile failed: HTTP 500");
	});
});

describe("Retry-After parsing (through httpError)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const retryAfter = (header: string | undefined): number | undefined => httpError("op", 429, "", header).retryAfterMs;

	it("is undefined when the header is absent, empty or garbage", () => {
		expect(retryAfter(undefined)).toBeUndefined();
		expect(retryAfter("")).toBeUndefined();
		expect(retryAfter("soon")).toBeUndefined();
	});

	it("parses delta-seconds", () => {
		expect(retryAfter("0")).toBe(0);
		expect(retryAfter("1")).toBe(1000);
		expect(retryAfter("120")).toBe(120_000);
		expect(retryAfter("1.5")).toBe(1500);
	});

	it("caps delta-seconds at 5 minutes", () => {
		expect(retryAfter("300")).toBe(300_000);
		expect(retryAfter("301")).toBe(300_000);
		expect(retryAfter("86400")).toBe(300_000);
	});

	it("parses an HTTP date relative to now", () => {
		const now = Date.parse("2026-03-01T12:00:00.000Z");
		vi.spyOn(Date, "now").mockReturnValue(now);
		expect(retryAfter(new Date(now + 30_000).toUTCString())).toBe(30_000);
		expect(retryAfter("Sun, 01 Mar 2026 12:01:00 GMT")).toBe(60_000);
	});

	it("caps an HTTP date at 5 minutes and clamps past dates to 0", () => {
		const now = Date.parse("2026-03-01T12:00:00.000Z");
		vi.spyOn(Date, "now").mockReturnValue(now);
		expect(retryAfter(new Date(now + 3_600_000).toUTCString())).toBe(300_000);
		expect(retryAfter(new Date(now - 60_000).toUTCString())).toBe(0);
	});

	it("is attached to errors of any kind, not only rate limits", () => {
		expect(httpError("op", 503, "", "7").retryAfterMs).toBe(7000);
		expect(httpError("op", 503, "").retryAfterMs).toBeUndefined();
	});
});

describe("SyncError", () => {
	const TRANSIENT: ErrorKind[] = ["network", "rate-limit", "server", "timeout"];
	const PERMANENT: ErrorKind[] = ["auth", "not-found", "quota", "client", "integrity", "local", "config"];

	it.each(TRANSIENT)("%s is transient", (kind) => {
		expect(new SyncError(kind, "x").transient).toBe(true);
	});

	it.each(PERMANENT)("%s is not transient", (kind) => {
		expect(new SyncError(kind, "x").transient).toBe(false);
	});

	it("stores options and the cause", () => {
		const cause = new Error("root");
		const error = new SyncError("server", "msg", { status: 503, reason: "backendError", retryAfterMs: 5, cause });
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe("msg");
		expect(error.status).toBe(503);
		expect(error.reason).toBe("backendError");
		expect(error.retryAfterMs).toBe(5);
		expect(error.cause).toBe(cause);
		expect(error.settled).toBeUndefined();
	});

	it("does not define a cause when none is given", () => {
		expect("cause" in new SyncError("client", "msg")).toBe(false);
	});

	it("has no details or timeout budget unless given", () => {
		const error = new SyncError("timeout", "slow");
		expect(error.details).toBeUndefined();
		expect(error.budgetMs).toBeUndefined();
		error.budgetMs = 60_000;
		expect(error.budgetMs).toBe(60_000);
	});

	it("keeps a copy of the details (K6)", () => {
		const details = { folderId: "f1", files: 3 };
		const error = new SyncError("config", "join?", { reason: "confirm-join", details });
		details.files = 99;
		expect(error.details).toEqual({ folderId: "f1", files: 3 });
		expect(error.reason).toBe("confirm-join");
	});

	it("lets an answer of a transient kind be final (Drive's 409 for a taken file id)", () => {
		expect(new SyncError("server", "taken", { status: 409, reason: "id-exists", transient: false }).transient).toBe(false);
		expect(new SyncError("client", "odd", { transient: true }).transient).toBe(true);
		expect(new SyncError("server", "busy").transient).toBe(true);
	});

	it("isSyncError checks the class and optionally the kind", () => {
		const error = new SyncError("auth", "x");
		expect(isSyncError(error)).toBe(true);
		expect(isSyncError(error, "auth")).toBe(true);
		expect(isSyncError(error, "server")).toBe(false);
		expect(isSyncError(new Error("x"))).toBe(false);
		expect(isSyncError("auth")).toBe(false);
	});

	it("toSyncError passes SyncErrors through and wraps everything else", () => {
		const original = new SyncError("quota", "full");
		expect(toSyncError(original)).toBe(original);

		const plain = new Error("disk");
		const wrapped = toSyncError(plain);
		expect(wrapped.kind).toBe("local");
		expect(wrapped.message).toBe("disk");
		expect(wrapped.cause).toBe(plain);

		expect(toSyncError("weird", "network")).toMatchObject({ kind: "network", message: "weird" });
	});

	it("errorMessage handles Errors and non-Errors", () => {
		expect(errorMessage(new Error("a"))).toBe("a");
		expect(errorMessage("b")).toBe("b");
		expect(errorMessage(42)).toBe("42");
	});

	it("names the OAuth-client reason the UI keys on (K6)", () => {
		expect(OAUTH_CLIENT_REASON).toBe("oauth-client");
	});
});

describe("safeText", () => {
	it("returns the text, or an empty string when reading it throws", () => {
		expect(safeText({ text: () => "body" })).toBe("body");
		expect(
			safeText({
				text: () => {
					throw new Error("binary");
				},
			}),
		).toBe("");
	});
});
