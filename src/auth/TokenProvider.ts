import type { Logger } from "../util/logger";
import { SyncError } from "../net/errors";

/** Refresh the access token when it expires within this window. */
const EXPIRY_MARGIN_MS = 5 * 60_000;
/** Used when the issuer does not say when the token expires (Google issues 1 h tokens). */
const DEFAULT_LIFETIME_MS = 50 * 60_000;
/** Accepted expiry window, against clock skew and nonsense: (now + MIN, now + MAX]. */
const MIN_LIFETIME_MS = 60_000;
const MAX_LIFETIME_MS = 24 * 3_600_000;
/**
 * How often a refresh may be thrown away because the credentials changed while
 * it ran before getToken gives up. Changes come from sign-in, sign-out and
 * 401 responses (at most one per request in flight, and a few requests run at
 * once), so this many in a row means something is badly wrong.
 */
const MAX_STALE_REFRESHES = 10;

export interface FreshToken {
	accessToken: string;
	/** Epoch ms; undefined when the issuer did not say. */
	expiresAt?: number;
}

/** Exchanges a refresh token for an access token. Throws `SyncError`. */
export type Refresher = (refreshToken: string) => Promise<FreshToken>;

export interface TokenProviderOptions {
	getRefreshToken: () => string;
	refresh: Refresher;
	logger: Logger;
	now?: () => number;
}

interface AccessToken {
	value: string;
	/** Use the token until this time, then refresh (a margin before it expires). */
	refreshAt: number;
}

/**
 * Hands out short-lived access tokens. The access token lives only in
 * memory; concurrent callers share a single refresh request. Where the token
 * comes from (Google directly, or the old plugin's server) is the refresher's
 * business.
 *
 * `invalidate()` starts a new generation: a refresh that began before it was
 * made with credentials that may no longer apply (another account signed in,
 * or the user signed out), so its result is neither cached nor handed out.
 */
export class TokenProvider {
	private token: AccessToken | null = null;
	private generation = 0;
	private pending: { generation: number; promise: Promise<AccessToken> } | null = null;
	private readonly now: () => number;

	constructor(private readonly options: TokenProviderOptions) {
		this.now = options.now ?? Date.now;
	}

	async getToken(): Promise<string> {
		for (let round = 0; round <= MAX_STALE_REFRESHES; round++) {
			const generation = this.generation;
			const cached = this.token;
			if (cached && this.now() < cached.refreshAt) return cached.value;
			let token: AccessToken;
			try {
				token = await this.refreshShared(generation);
			} catch (error) {
				// A failure of the previous credentials (say, the old account's revoked
				// token) says nothing about the current ones: try those instead.
				if (generation === this.generation) throw error;
				continue;
			}
			if (generation === this.generation) return token.value;
			// Invalidated while refreshing: that token may belong to the previous account.
		}
		// Transient on purpose: the next cycle tries again; "auth" would ask the user to sign in.
		throw new SyncError("server", "Sign-in changed repeatedly while refreshing the access token");
	}

	/** Drops the cached token and any refresh in flight (sign-in, sign-out, token rejected). */
	invalidate(): void {
		this.generation++;
		this.token = null;
	}

	/** One refresh per generation; callers of the same generation share it. */
	private refreshShared(generation: number): Promise<AccessToken> {
		const pending = this.pending;
		if (pending && pending.generation === generation) return pending.promise;
		const promise = this.refresh(generation).finally(() => {
			if (this.pending?.promise === promise) this.pending = null;
		});
		this.pending = { generation, promise };
		return promise;
	}

	private async refresh(generation: number): Promise<AccessToken> {
		const refreshToken = this.options.getRefreshToken().trim();
		if (!refreshToken) throw new SyncError("auth", "Not signed in");
		const fresh = await this.options.refresh(refreshToken);
		if (!fresh.accessToken) throw new SyncError("auth", "Token refresh returned no access token");
		// One new token an hour for as long as Obsidian runs: only the last few are kept.
		this.options.logger.addTemporarySecret(fresh.accessToken);
		const now = this.now();
		const expiresAt = this.sane(fresh.expiresAt, now);
		// Keep the usual margin, but never more than half the lifetime: a token that
		// lives only a few minutes would otherwise be refreshed on every request.
		const token = { value: fresh.accessToken, refreshAt: expiresAt - Math.min(EXPIRY_MARGIN_MS, (expiresAt - now) / 2) };
		if (generation === this.generation) {
			this.token = token;
			this.options.logger.debug(`Access token refreshed, valid for ${Math.round((expiresAt - now) / 60_000)} min`);
		} else {
			this.options.logger.debug("Access token refreshed for credentials that changed meanwhile; discarded");
		}
		return token;
	}

	/** Guards against clock skew and nonsense: accepts only (now + 1 min, now + 24 h]. */
	private sane(at: number | undefined, now: number): number {
		if (at === undefined || !Number.isFinite(at) || at <= now + MIN_LIFETIME_MS || at > now + MAX_LIFETIME_MS) {
			return now + DEFAULT_LIFETIME_MS;
		}
		return at;
	}
}
