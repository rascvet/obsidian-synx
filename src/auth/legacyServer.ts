import { SyncError, parseGoogleError } from "../net/errors";
import { isOk, safeText, type HttpClient } from "../net/http";
import type { Refresher } from "./TokenProvider";

/**
 * Token server of Google Drive Sync 0.9.x (the plugin Synx replaces). Files
 * that plugin uploaded belong to its Google client, so they can only be read
 * with its tokens. Synx uses this server for one thing: importing those files.
 */
export const LEGACY_SIGN_IN_URL = "https://red-formula-303406.ue.r.appspot.com/auth/obsidian";
export const LEGACY_REFRESH_URL = "https://red-formula-303406.ue.r.appspot.com/auth/obsidian/refresh-token";

/** Epoch values below this are seconds, not milliseconds (1e11 ms is 1973; 1e11 s is year 5138). */
const EPOCH_SECONDS_LIMIT = 1e11;

/**
 * Reasons (OAuth codes, or Google API reasons the server passed on) that say
 * the token itself was refused: revoked, expired, or issued to another client.
 */
const TOKEN_REJECTED_REASONS = new Set(["invalid_grant", "invalid_token", "unauthorized_client", "authError", "invalidCredentials"]);
/**
 * The same OAuth codes in a body not shaped like Google's: the server may
 * answer with plain text or a wrapped library error that quotes Google's code.
 */
const TOKEN_REJECTED_TEXT = /\b(?:invalid_grant|invalid_token|unauthorized_client)\b/;

/**
 * Refresher speaking the old server's protocol: POST JSON `{ refreshToken }`
 * (also sent as `refresh_token`, which self-hosted servers expected) →
 * JSON `{ access_token, expires_in? | expiry_date? }`.
 *
 * Only a definite rejection of the token is an `auth` error: the caller then
 * deletes the stored old-plugin token, which may be the only copy left (the old
 * plugin's data is read once). Everything else (an HTML 403 or 404 from a
 * misconfigured or over-quota server, a 5xx, an answer without a token) is a
 * `server` error, and the token is kept for a later attempt.
 */
export function legacyServerRefresher(http: HttpClient, url: string, now: () => number = Date.now): Refresher {
	return async (refreshToken) => {
		const res = await http.request({
			url,
			method: "POST",
			contentType: "application/json",
			body: JSON.stringify({ refreshToken, refresh_token: refreshToken }),
			timeoutMs: 30_000,
		});
		const text = safeText(res);
		if (!isOk(res.status)) {
			const { reason, message } = parseGoogleError(text);
			const detail = `Old sign-in server: HTTP ${res.status}${reason ? ` ${reason}` : ""}${message && message !== reason ? ` – ${message}` : ""}`;
			const options = { status: res.status, ...(reason ? { reason } : {}) };
			if (tokenRejected(res.status, text, reason)) throw new SyncError("auth", detail, options);
			if (res.status === 429) throw new SyncError("rate-limit", detail, options);
			if (res.status >= 500 || res.status === 408) throw new SyncError("server", detail, options);
			// A 4xx that does not name the token (a missing route, a quota or access page):
			// the server is the problem, and the token may be fine once it recovers.
			throw new SyncError("server", `${detail} (the old sign-in server refused the request)`, options);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new SyncError("server", "Old sign-in server returned invalid JSON");
		}
		if (typeof parsed !== "object" || parsed === null) {
			throw new SyncError("server", "Old sign-in server returned an unexpected response");
		}
		const body = parsed as { access_token?: unknown; expiry_date?: unknown; expires_in?: unknown };
		if (typeof body.access_token !== "string" || !body.access_token) {
			// Some servers report a refused token with a 200 that carries Google's error.
			const { reason } = parseGoogleError(text);
			if (tokenRejected(200, text, reason)) {
				throw new SyncError("auth", `Old sign-in server refused the token${reason ? `: ${reason}` : ""}`, reason ? { reason } : {});
			}
			throw new SyncError("server", "Old sign-in server returned no access token");
		}
		const expiresAt = expiry(body.expiry_date, body.expires_in, now());
		return { accessToken: body.access_token, ...(expiresAt !== undefined ? { expiresAt } : {}) };
	};
}

/**
 * True when the answer definitely rejects the token: a 401 (HTTP's own "these
 * credentials are not accepted"; App Engine itself never sends one), or any
 * answer that names one of Google's token-rejection codes.
 */
function tokenRejected(status: number, text: string, reason: string | undefined): boolean {
	if (status === 401) return true;
	if (reason !== undefined && TOKEN_REJECTED_REASONS.has(reason)) return true;
	return TOKEN_REJECTED_TEXT.test(text);
}

/**
 * `expires_in` (seconds, number or numeric string) wins; `expiry_date` may be
 * an epoch as a number or numeric string (milliseconds, or seconds when it is
 * that small) or an ISO date. TokenProvider rejects implausible results.
 */
function expiry(expiryDate: unknown, expiresIn: unknown, now: number): number | undefined {
	const seconds = numeric(expiresIn);
	if (seconds !== undefined) return now + seconds * 1000;
	const epoch = numeric(expiryDate);
	if (epoch !== undefined) return epoch < EPOCH_SECONDS_LIMIT ? epoch * 1000 : epoch;
	if (typeof expiryDate === "string" && expiryDate.trim()) {
		const at = Date.parse(expiryDate);
		return Number.isFinite(at) ? at : undefined;
	}
	return undefined;
}

function numeric(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
	return Number.isFinite(n) ? n : undefined;
}
