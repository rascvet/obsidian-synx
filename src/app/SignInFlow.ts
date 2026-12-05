import type { DeviceCode, DeviceSignInResult } from "../auth/google";
import { toSyncError, type SyncError } from "../net/errors";
import type { Logger } from "../util/logger";

/** What the account section shows about signing in. */
export type SignInState =
	/** No sign-in running; `error` is why the last one failed. */
	| { phase: "idle"; error: string | null }
	/** Asking Google for a code. */
	| { phase: "starting" }
	/** Waiting for the user to confirm the code on Google's page. */
	| { phase: "code"; userCode: string; verificationUrl: string; expiresAt: number };

export interface SignInFlowDeps {
	oauth: {
		startDeviceSignIn(): Promise<DeviceCode>;
		waitForDeviceSignIn(code: DeviceCode, isCancelled: () => boolean): Promise<DeviceSignInResult>;
		/** Withdraws the grant at Google, for every device. May resolve false when Google refused. */
		revoke(token: string): Promise<boolean | void>;
	};
	/**
	 * Replaces this device's sign-in ("" signs out): stores it at once, before
	 * the returned promise settles, and resolves once the sync session uses it
	 * (between cycles). A new sign-in needs no sign-out first.
	 */
	replaceToken(refreshToken: string): Promise<void>;
	/** This device's sign-in; "" when signed out. */
	currentToken(): string;
	isUnloaded(): boolean;
	logger: Logger;
	/** The sign-in state changed: the UI re-renders. */
	onChange(): void;
}

interface Attempt {
	cancelled: boolean;
	code: DeviceCode | null;
	/** Settles when the code is shown (or the start failed). */
	started: Promise<void>;
}

/** What to tell the user when signing in failed. */
export function signInMessage(error: SyncError): string {
	if (error.kind === "network" || error.kind === "timeout") return "Could not reach Google. Check your connection and try again.";
	if (error.kind === "config") return "This build's Google sign-in is not set up correctly. Please report this.";
	return error.message;
}

/**
 * Signing in with a device code, signing out and disconnecting. One sign-in
 * at a time: a second start while a code is being fetched joins it, a start
 * while a code is shown replaces it, and an attempt that was replaced,
 * cancelled or outlived the plugin never stores a token or an error.
 */
export class SignInFlow {
	private attempt: Attempt | null = null;
	private error: string | null = null;

	constructor(private readonly deps: SignInFlowDeps) {}

	state(): SignInState {
		const attempt = this.attempt;
		if (!attempt) return { phase: "idle", error: this.error };
		if (!attempt.code) return { phase: "starting" };
		const { userCode, verificationUrl, expiresAt } = attempt.code;
		return { phase: "code", userCode, verificationUrl, expiresAt };
	}

	/**
	 * Gets a code to show and waits in the background for the user to confirm
	 * it. Resolves once the code is shown or the start failed; the outcome is
	 * in `state()`. Never throws.
	 */
	start(): Promise<void> {
		const running = this.attempt;
		// Clicking again while the code is on its way must not start a second poller.
		if (running && !running.code) return running.started;
		this.cancelAttempt();
		this.error = null;
		const attempt: Attempt = { cancelled: false, code: null, started: Promise.resolve() };
		this.attempt = attempt;
		attempt.started = this.begin(attempt);
		this.deps.onChange();
		return attempt.started;
	}

	/** Stops a running sign-in (also before its code arrived). */
	cancel(): void {
		if (!this.cancelAttempt()) return;
		this.deps.onChange();
	}

	/**
	 * Forgets the sign-in on this device only. Nothing is revoked at Google:
	 * every device signed in to the account shares one grant, so revoking it
	 * here would sign out the user's other devices too.
	 */
	async signOut(): Promise<void> {
		this.cancel();
		await this.deps.replaceToken("");
		this.deps.logger.info("Signed out on this device");
	}

	/**
	 * Withdraws Synx's access to the Google account, which signs out every
	 * device, then forgets the sign-in here. When Google cannot be reached the
	 * sign-in is kept, so the user can try again.
	 */
	async disconnect(): Promise<{ ok: true } | { ok: false; message: string }> {
		this.cancel();
		const token = this.deps.currentToken();
		if (token) {
			let revoked: boolean | void;
			try {
				revoked = await this.deps.oauth.revoke(token);
			} catch (thrown) {
				revoked = false;
				this.deps.logger.warn(`Withdrawing access failed: ${toSyncError(thrown, "network").message}`);
			}
			if (revoked === false) {
				return {
					ok: false,
					message:
						"Google did not confirm that Synx's access was withdrawn. Try again, or remove Synx at myaccount.google.com/permissions.",
				};
			}
		}
		await this.deps.replaceToken("");
		this.deps.logger.info("Disconnected Synx from the Google account");
		return { ok: true };
	}

	/** Marks the running attempt as cancelled; true when there was one. */
	private cancelAttempt(): boolean {
		const attempt = this.attempt;
		if (!attempt) return false;
		attempt.cancelled = true;
		this.attempt = null;
		return true;
	}

	private isCurrent(attempt: Attempt): boolean {
		return this.attempt === attempt && !attempt.cancelled && !this.deps.isUnloaded();
	}

	private async begin(attempt: Attempt): Promise<void> {
		let code: DeviceCode;
		try {
			code = await this.deps.oauth.startDeviceSignIn();
		} catch (thrown) {
			this.fail(attempt, toSyncError(thrown, "network"));
			return;
		}
		// Replaced, cancelled or unloaded while the code was on its way: never poll for it.
		if (!this.isCurrent(attempt)) return;
		attempt.code = code;
		this.deps.onChange();
		void this.wait(attempt, code);
	}

	private async wait(attempt: Attempt, code: DeviceCode): Promise<void> {
		let result: DeviceSignInResult;
		try {
			result = await this.deps.oauth.waitForDeviceSignIn(code, () => !this.isCurrent(attempt));
		} catch (thrown) {
			this.fail(attempt, toSyncError(thrown, "network"));
			return;
		}
		if (result.status === "cancelled" || !this.isCurrent(attempt)) return;
		// Stored right away; sync switches to it once a running cycle has ended, which can
		// take a while. The code is done with meanwhile, so it is not shown any longer.
		const switching = this.deps.replaceToken(result.refreshToken);
		this.attempt = null;
		this.error = null;
		this.deps.onChange();
		try {
			await switching;
			this.deps.logger.info("Signed in to Google Drive");
		} catch (thrown) {
			this.deps.logger.warn(`The new sign-in is stored, but sync could not switch to it yet: ${toSyncError(thrown).message}`);
		}
	}

	/** Records why the current attempt failed; a stale attempt leaves no error behind. */
	private fail(attempt: Attempt, error: SyncError): void {
		if (!this.isCurrent(attempt)) return;
		this.deps.logger.warn(`Sign-in failed: ${error.message}`);
		this.attempt = null;
		this.error = signInMessage(error);
		this.deps.onChange();
	}
}
