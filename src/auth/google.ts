import { OAUTH_CLIENT_REASON, SCOPE_REASON, SyncError, isSyncError, parseGoogleError } from "../net/errors";
import { isOk, safeText, type HttpClient, type HttpResponse } from "../net/http";
import { sleep as defaultSleep } from "../util/async";
import type { Logger } from "../util/logger";
import type { FreshToken, Refresher } from "./TokenProvider";

export const GOOGLE_DEVICE_CODE_URL = "https://oauth2.googleapis.com/device/code";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_DEVICE_PAGE = "https://www.google.com/device";
/** Only the files and folders this app creates. */
export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

/**
 * An OAuth client of the "TVs and Limited Input devices" type. Google treats
 * the secret of installed-app clients as public: it ships inside the app.
 */
export interface OAuthClient {
	id: string;
	secret: string;
}

export interface DeviceCode {
	deviceCode: string;
	/** What the user types on the verification page, e.g. "ABCD-EFGH". */
	userCode: string;
	verificationUrl: string;
	expiresAt: number;
	intervalMs: number;
}

export type DeviceSignInResult = { status: "granted"; refreshToken: string; token: FreshToken } | { status: "cancelled" };

export interface GoogleOAuthOptions {
	http: HttpClient;
	client: OAuthClient;
	logger: Logger;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

/**
 * Errors that mean the client itself (this build) is not set up right:
 * signing in again cannot help. Reported as `config` with OAUTH_CLIENT_REASON.
 */
const CLIENT_ERRORS = new Set(["invalid_client", "deleted_client", "disabled_client", "restricted_client", "invalid_scope"]);
/**
 * During sign-in `unauthorized_client` means this client may not use the
 * device flow (wrong client type): a build problem. On refresh Google uses it
 * for a refresh token issued to another client (the build's client changed),
 * which a new sign-in fixes.
 */
const SIGN_IN_CLIENT_ERRORS = new Set([...CLIENT_ERRORS, "unauthorized_client"]);
/** Added to the polling interval on `slow_down` (RFC 8628 §3.5) and on 429. */
const SLOW_DOWN_MS = 5_000;
/**
 * Shown when Google no longer accepts the device code. That happens when the
 * code expired, and also when the user did confirm but Google's reply to the
 * poll that collected the tokens was lost (a timeout or a dropped connection):
 * a device code can be exchanged only once.
 */
const CODE_USED_MESSAGE = "The code was already used or expired. Start sign-in again.";

/**
 * Google sign-in without any server of our own: the OAuth 2.0 device flow
 * (the user enters a short code at google.com/device on any device) and
 * token refresh straight against Google's token endpoint.
 */
export class GoogleOAuth {
	private readonly now: () => number;
	private readonly sleep: (ms: number) => Promise<void>;

	constructor(private readonly options: GoogleOAuthOptions) {
		this.now = options.now ?? Date.now;
		this.sleep = options.sleep ?? defaultSleep;
	}

	/** False when this build was made without an OAuth client (see CONTRIBUTING.md, "Building with a Google OAuth client"). */
	get configured(): boolean {
		return this.options.client.id.length > 0 && this.options.client.secret.length > 0;
	}

	/** Step 1: get a code for the user to enter at the verification page. */
	async startDeviceSignIn(): Promise<DeviceCode> {
		this.requireClient();
		const res = await this.post(GOOGLE_DEVICE_CODE_URL, { client_id: this.options.client.id, scope: DRIVE_FILE_SCOPE });
		if (!isOk(res.status)) throw this.endpointError(res, "Could not start sign-in", SIGN_IN_CLIENT_ERRORS);
		const body = json(res) as {
			device_code?: unknown;
			user_code?: unknown;
			verification_url?: unknown;
			verification_uri?: unknown;
			expires_in?: unknown;
			interval?: unknown;
		};
		if (typeof body.device_code !== "string" || !body.device_code || typeof body.user_code !== "string" || !body.user_code) {
			throw new SyncError("server", "Could not start sign-in: Google returned no code");
		}
		const page = typeof body.verification_url === "string" ? body.verification_url : body.verification_uri;
		return {
			deviceCode: body.device_code,
			userCode: body.user_code,
			verificationUrl: typeof page === "string" && page.startsWith("https://") ? page : GOOGLE_DEVICE_PAGE,
			expiresAt: this.now() + seconds(body.expires_in, 1800) * 1000,
			intervalMs: seconds(body.interval, 5) * 1000,
		};
	}

	/**
	 * Step 2: wait until the user has confirmed the code. Polls at the interval
	 * Google asks for; connection problems while waiting are retried until the
	 * code expires. Resolves `cancelled` once `isCancelled` returns true.
	 */
	async waitForDeviceSignIn(code: DeviceCode, isCancelled: () => boolean): Promise<DeviceSignInResult> {
		this.requireClient();
		let interval = code.intervalMs;
		// A poll without an answer may still have reached Google. If the user had
		// confirmed by then, it collected the tokens and the code is used up.
		let replyLost = false;
		while (this.now() < code.expiresAt) {
			await this.sleep(interval);
			if (isCancelled()) return { status: "cancelled" };
			let res: HttpResponse;
			try {
				res = await this.post(GOOGLE_TOKEN_URL, {
					client_id: this.options.client.id,
					client_secret: this.options.client.secret,
					device_code: code.deviceCode,
					grant_type: DEVICE_GRANT_TYPE,
				});
			} catch (error) {
				// Anything but a connection problem is a bug: polling on would only hide it.
				if (!isSyncError(error) || !error.transient) throw error;
				// Offline for a moment while the user is in the browser: keep waiting.
				replyLost = true;
				this.options.logger.debug("Sign-in poll failed, retrying", error);
				continue;
			}
			if (isCancelled()) {
				// Confirmed just as the user gave up: withdraw the grant nobody will use.
				if (isOk(res.status)) this.revokeUnused(res);
				return { status: "cancelled" };
			}
			if (isOk(res.status)) return this.granted(res);
			const { reason: error } = parseGoogleError(safeText(res));
			if (error === "authorization_pending") continue;
			if (error === "slow_down" || res.status === 429) {
				interval += SLOW_DOWN_MS;
				continue;
			}
			if (error === "access_denied") {
				throw new SyncError("auth", "Access to Google Drive was not allowed.", { reason: error, status: res.status });
			}
			// Google's word for a device code that was already exchanged (or is no longer valid).
			if (error === "invalid_grant") throw new SyncError("auth", CODE_USED_MESSAGE, { reason: error, status: res.status });
			if (error === "expired_token") break;
			if (res.status >= 500 || res.status === 408) continue;
			throw this.endpointError(res, "Sign-in failed", SIGN_IN_CLIENT_ERRORS);
		}
		// After a lost reply "expired" may be wrong: the user may well have confirmed in time.
		const message = replyLost ? CODE_USED_MESSAGE : "The code expired before it was confirmed. Start again.";
		throw new SyncError("auth", message, { reason: "expired_token" });
	}

	/** Refreshes access tokens straight from Google. */
	readonly refresher: Refresher = async (refreshToken) => {
		this.requireClient();
		const res = await this.post(GOOGLE_TOKEN_URL, {
			client_id: this.options.client.id,
			client_secret: this.options.client.secret,
			refresh_token: refreshToken,
			grant_type: "refresh_token",
		});
		if (!isOk(res.status)) throw this.endpointError(res, "Token refresh failed", CLIENT_ERRORS);
		const body = json(res) as { access_token?: unknown; expires_in?: unknown };
		if (typeof body.access_token !== "string" || !body.access_token) {
			throw new SyncError("server", "Token refresh failed: Google returned no access token");
		}
		return { accessToken: body.access_token, expiresAt: this.now() + seconds(body.expires_in, 3000) * 1000 };
	};

	/**
	 * Revokes a token at Google. Never throws. Resolves true when the access is
	 * known to be gone: Google confirmed the revocation, or no longer knows the
	 * token (invalid_token: already revoked or expired). False when that is not
	 * known (network failure, server error, any other answer), so Disconnect can
	 * tell the user instead of claiming the access was withdrawn.
	 */
	async revoke(token: string): Promise<boolean> {
		if (!token) return true;
		try {
			const res = await this.post(GOOGLE_REVOKE_URL, { token });
			if (isOk(res.status)) return true;
			const { reason } = parseGoogleError(safeText(res));
			if (res.status === 400 && reason === "invalid_token") return true;
			this.options.logger.debug(`Token revocation returned HTTP ${res.status}${reason ? ` ${reason}` : ""}`);
			return false;
		} catch (error) {
			this.options.logger.debug("Token revocation failed", error);
			return false;
		}
	}

	private granted(res: HttpResponse): DeviceSignInResult {
		const body = json(res) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; scope?: unknown };
		if (
			typeof body.refresh_token !== "string" ||
			!body.refresh_token ||
			typeof body.access_token !== "string" ||
			!body.access_token
		) {
			throw new SyncError("server", "Sign-in failed: Google returned no token");
		}
		this.options.logger.addSecret(body.refresh_token);
		this.options.logger.addTemporarySecret(body.access_token);
		// The user may untick Drive access on the consent screen.
		if (typeof body.scope === "string" && !body.scope.split(/\s+/).includes(DRIVE_FILE_SCOPE)) {
			// The grant is useless without Drive; do not leave it behind in the account.
			void this.revoke(body.refresh_token);
			throw new SyncError("auth", "Sign-in did not include access to Google Drive. Start again and allow it.", {
				reason: SCOPE_REASON,
			});
		}
		return {
			status: "granted",
			refreshToken: body.refresh_token,
			token: { accessToken: body.access_token, expiresAt: this.now() + seconds(body.expires_in, 3000) * 1000 },
		};
	}

	private revokeUnused(res: HttpResponse): void {
		const { refresh_token: token } = json(res) as { refresh_token?: unknown };
		if (typeof token !== "string" || !token) return;
		this.options.logger.addSecret(token);
		void this.revoke(token);
	}

	private requireClient(): void {
		if (!this.configured) {
			throw new SyncError("config", "This build of Synx has no Google sign-in client configured.", {
				reason: OAUTH_CLIENT_REASON,
				details: { client: "missing" },
			});
		}
	}

	private post(url: string, fields: Record<string, string>): Promise<HttpResponse> {
		return this.options.http.request({
			url,
			method: "POST",
			contentType: "application/x-www-form-urlencoded",
			body: new URLSearchParams(fields).toString(),
			timeoutMs: 30_000,
		});
	}

	private endpointError(res: HttpResponse, what: string, configErrors: ReadonlySet<string>): SyncError {
		const { reason: error, message } = parseGoogleError(safeText(res));
		// Without error_description the parser repeats the code as the message: print it once.
		const description = message !== error ? message : undefined;
		const detail = `${what}: HTTP ${res.status}${error ? ` ${error}` : ""}${description ? ` – ${description}` : ""}`;
		const options = { status: res.status, ...(error ? { reason: error } : {}) };
		if (res.status >= 500 || res.status === 408) return new SyncError("server", detail, options);
		if (res.status === 429) return new SyncError("rate-limit", detail, options);
		if (error !== undefined && configErrors.has(error)) {
			// The client of this build is broken: say so with one reason the UI can key on.
			return new SyncError("config", detail, {
				status: res.status,
				reason: OAUTH_CLIENT_REASON,
				details: { client: "rejected", oauthError: error },
			});
		}
		// invalid_grant and the like: the refresh token was revoked or expired.
		return new SyncError("auth", detail, options);
	}
}

/** The JSON object in a response body; `{}` for anything else (HTML error pages, `null`). */
function json(res: HttpResponse): Record<string, unknown> {
	try {
		const parsed = JSON.parse(safeText(res)) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

/** A positive number of seconds from a JSON field, or the fallback. */
function seconds(value: unknown, fallback: number): number {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	return Number.isFinite(n) && n > 0 ? n : fallback;
}
