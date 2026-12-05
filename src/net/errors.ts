export type ErrorKind =
	/** Request never reached the server (offline, DNS, TLS, connection reset). */
	| "network"
	/** Token missing/rejected; user action may be required. */
	| "auth"
	/** 429 / 403 rate limit. Retry later. */
	| "rate-limit"
	/** 5xx. Retry later. */
	| "server"
	/** Request took too long. */
	| "timeout"
	/** 404. */
	| "not-found"
	/** Drive storage is full. User action required. */
	| "quota"
	/** Any other 4xx; retrying the same request will not help. */
	| "client"
	/** Transferred bytes do not match the expected checksum. */
	| "integrity"
	/** Local file system / vault failure. */
	| "local"
	/** Plugin misconfiguration (e.g. missing remote vault folder). */
	| "config";

export interface SyncErrorOptions {
	status?: number;
	/** Drive error reason, e.g. "userRateLimitExceeded", or one of ours, e.g. "remote-vault-missing". */
	reason?: string;
	retryAfterMs?: number;
	/**
	 * Overrides what the kind says about retrying, for an answer of a usually
	 * transient kind that repeating cannot change (Drive's 409 for a file id
	 * that is already taken is a "server" answer, but final).
	 */
	transient?: boolean;
	/** Facts the UI shows with the error (a folder name, a count). Never secrets: they are not redacted. */
	details?: Record<string, string | number>;
	cause?: unknown;
}

export class SyncError extends Error {
	readonly kind: ErrorKind;
	readonly status: number | undefined;
	readonly reason: string | undefined;
	readonly retryAfterMs: number | undefined;
	readonly details: Readonly<Record<string, string | number>> | undefined;
	/**
	 * For timeouts: settles when the abandoned request really finishes. Until
	 * then the request may still change the remote file, so the path stays locked.
	 */
	settled: Promise<void> | undefined;
	/**
	 * For client-side timeouts: how long the request was given (ms) before we
	 * stopped waiting. The request itself keeps running, so whoever locks its
	 * path sizes the lock from this: a transfer allowed an hour may still land
	 * long after a 15 min default would have released the lock.
	 */
	budgetMs: number | undefined;
	private readonly transientOverride: boolean | undefined;

	constructor(kind: ErrorKind, message: string, options: SyncErrorOptions = {}) {
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "SyncError";
		this.kind = kind;
		this.status = options.status;
		this.reason = options.reason;
		this.retryAfterMs = options.retryAfterMs;
		this.details = options.details !== undefined ? { ...options.details } : undefined;
		this.settled = undefined;
		this.budgetMs = undefined;
		this.transientOverride = options.transient;
	}

	/** Errors where retrying the identical request later can succeed. */
	get transient(): boolean {
		if (this.transientOverride !== undefined) return this.transientOverride;
		return (
			this.kind === "network" ||
			this.kind === "rate-limit" ||
			this.kind === "server" ||
			this.kind === "timeout"
		);
	}
}

export function isSyncError(error: unknown, kind?: ErrorKind): error is SyncError {
	return error instanceof SyncError && (kind === undefined || error.kind === kind);
}

/**
 * Reason of the error a Drive call throws when the caller asked to stop
 * (pause, unload, an exclusive task) while its request was still out. It is a
 * "timeout" in every other respect: nobody waits for the request any more,
 * but it may still land, so it carries `settled` and `budgetMs` and whoever
 * locks the path treats it like any abandoned request.
 */
export const CANCELLED_REASON = "cancelled";

/** A request abandoned because the caller stopped (see CANCELLED_REASON): not a failure of the network or of Drive. */
export function isCancelled(error: unknown): boolean {
	return isSyncError(error, "timeout") && error.reason === CANCELLED_REASON;
}

export function toSyncError(error: unknown, fallback: ErrorKind = "local"): SyncError {
	if (error instanceof SyncError) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new SyncError(fallback, message, { cause: error });
}

export function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "RESOURCE_EXHAUSTED"]);
const QUOTA_REASONS = new Set(["storageQuotaExceeded", "quotaExceeded"]);

/**
 * The reason every missing-scope error is reported with (A14): the user
 * unticked Drive access on the consent screen, so signing in again only helps
 * if they allow it this time. The UI keys its hint on this value.
 */
export const SCOPE_REASON = "insufficientScopes";

/**
 * The reason of every `config` error that comes from the OAuth client of this
 * build (missing from the build, or invalid, disabled, deleted or restricted
 * at Google). Signing in again cannot fix it and the Drive folder is not the
 * problem, so the UI shows it as a build problem; the OAuth error code, if
 * any, is in `details.oauthError`.
 */
export const OAUTH_CLIENT_REASON = "oauth-client";

/**
 * How Google spells a missing scope. Drive puts the generic
 * `insufficientPermissions` into `errors[0].reason` and the precise
 * `ACCESS_TOKEN_SCOPE_INSUFFICIENT` only into `details[].reason`; with the
 * `drive.file` scope a file the app may not touch is reported differently
 * (404 or `insufficientFilePermissions`), so all three mean "scope missing".
 */
const SCOPE_REASONS = new Set(["insufficientPermissions", "insufficientScopes", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"]);

const AUTH_REASONS = new Set(["authError", "invalidCredentials", "invalid_grant", "unauthorized_client", SCOPE_REASON]);

/**
 * Extracts the reason and message from a Google API error body. Both the API
 * form `{ error: { errors: [{ reason }], details: [{ reason }], status, message } }`
 * and the OAuth form `{ error, error_description }` are understood. Scope
 * errors are reported as `SCOPE_REASON` whichever field carried them.
 */
export function parseGoogleError(body: string): { reason?: string; message?: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return {};
	}
	if (!isRecord(parsed)) return {};
	const error = parsed["error"];
	if (typeof error === "string") {
		const description = parsed["error_description"];
		return { reason: error, message: typeof description === "string" ? description : error };
	}
	if (!isRecord(error)) return {};
	const first = Array.isArray(error["errors"]) ? (error["errors"] as unknown[])[0] : undefined;
	const firstReason = nonEmpty(isRecord(first) ? first["reason"] : undefined);
	const detailReasons = Array.isArray(error["details"])
		? (error["details"] as unknown[]).map((detail) => nonEmpty(isRecord(detail) ? detail["reason"] : undefined))
		: [];
	const scope = [firstReason, ...detailReasons].some((reason) => reason !== undefined && SCOPE_REASONS.has(reason));
	const reason = scope ? SCOPE_REASON : (firstReason ?? nonEmpty(error["status"]));
	const message = nonEmpty(error["message"]);
	return {
		...(reason !== undefined ? { reason } : {}),
		...(message !== undefined ? { message } : {}),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Maps an HTTP status (+ Google error body) to a typed error. */
export function httpError(
	operation: string,
	status: number,
	body: string,
	retryAfterHeader?: string,
): SyncError {
	const { reason, message } = parseGoogleError(body);
	const detail = `${operation} failed: HTTP ${status}${reason ? ` ${reason}` : ""}${message ? ` – ${message}` : ""}`;
	const retryAfterMs = parseRetryAfter(retryAfterHeader);
	const base = {
		status,
		...(reason !== undefined ? { reason } : {}),
		...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
	};
	if (status === 401 || (reason !== undefined && AUTH_REASONS.has(reason))) return new SyncError("auth", detail, base);
	if (status === 429 || (status === 403 && reason !== undefined && RATE_LIMIT_REASONS.has(reason))) {
		return new SyncError("rate-limit", detail, base);
	}
	if (status === 403 && reason !== undefined && QUOTA_REASONS.has(reason)) return new SyncError("quota", detail, base);
	if (status === 404) return new SyncError("not-found", detail, base);
	if (status === 408) return new SyncError("timeout", detail, base);
	if (status >= 500) return new SyncError("server", detail, base);
	return new SyncError("client", detail, base);
}

function parseRetryAfter(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5 * 60_000);
	const date = Date.parse(value);
	if (!Number.isNaN(date)) return Math.max(0, Math.min(date - Date.now(), 5 * 60_000));
	return undefined;
}
