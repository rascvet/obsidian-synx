import type { Logger } from "../util/logger";

export interface AccountSessionDeps {
	/** Where this device keeps its sign-in (outside the vault). */
	store: { get(): string; set(token: string): void };
	/** Drops the access token held in memory: the next request refreshes with `sessionToken()`. */
	invalidateAccess(): void;
	/** Runs between sync cycles; rejects once sync has stopped for good (plugin unloaded). */
	runExclusive(task: () => Promise<void>): Promise<void>;
	/** Starts the sync session over: account, folder lookup, remote index. */
	resetSession(): void;
	isUnloaded(): boolean;
	logger: Pick<Logger, "addSecret" | "info">;
	/**
	 * The stored sign-in changed (`switched` false), and later the session
	 * switched over to it (`switched` true). Signed out, the caller stops the
	 * running cycle at once; the UI re-renders both times.
	 */
	onChange(switched: boolean): void;
}

/**
 * This device's sign-in, and the one the running sync session uses.
 *
 * A new sign-in or a sign-out is stored at once: quitting Obsidian, reloading
 * or disabling Synx while a cycle runs (a long transfer can hold it for a
 * long time) must not undo it. Only the session switches between cycles,
 * because a cycle must not go on with half of the old session:
 * - Signed out, the running cycle loses its access at once (its next request
 *   fails with "Not signed in", which the controller reads as signed out).
 * - Signed in again, possibly to another account, the running cycle finishes
 *   with the previous sign-in: a token of another account would make the old
 *   account's files look deleted to it.
 */
export class AccountSession {
	/** The sign-in the running cycle keeps until the session switches; null when it uses the stored one. */
	private outgoing: string | null = null;

	constructor(private readonly deps: AccountSessionDeps) {}

	/** The refresh token sync requests use now. */
	sessionToken(): string {
		return this.outgoing ?? this.deps.store.get();
	}

	/** Replaces this device's sign-in ("" signs out). Resolves once the session uses it. */
	async replace(token: string): Promise<void> {
		const { deps } = this;
		const previous = this.sessionToken();
		deps.store.set(token);
		deps.logger.addSecret(token);
		if (token) {
			this.outgoing = previous;
		} else {
			this.outgoing = null;
			deps.invalidateAccess();
		}
		deps.onChange(false);
		try {
			await deps.runExclusive(() => {
				this.outgoing = null;
				deps.invalidateAccess();
				deps.resetSession();
				return Promise.resolve();
			});
		} catch (error) {
			// Unloaded meanwhile: what is stored is what the next start uses, with a new session anyway.
			if (deps.isUnloaded()) {
				deps.logger.info("Synx was unloaded before the sign-in change reached the running sync; it applies at the next start");
				return;
			}
			throw error;
		}
		deps.onChange(true);
	}
}
