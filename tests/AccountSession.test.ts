import { describe, expect, it } from "vitest";
import { AccountSession } from "../src/app/AccountSession";
import { SyncError } from "../src/net/errors";

/** A promise with its resolve at hand. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * The parts of the controller that matter here: an exclusive task waits for
 * the running cycle, and once stopped (the plugin unloaded) a task that has
 * not started is refused, as SyncController.runExclusive does.
 */
function setup(initial = "old-account") {
	let stored = initial;
	let cycle: Promise<void> | null = null;
	let stopped = false;
	const events: string[] = [];
	const session = new AccountSession({
		store: {
			get: () => stored,
			set: (token) => {
				stored = token;
				events.push(`store:${token}`);
			},
		},
		invalidateAccess: () => events.push("invalidate"),
		runExclusive: async (task) => {
			while (cycle) await cycle;
			if (stopped) throw new SyncError("local", "Sync has stopped");
			await task();
		},
		resetSession: () => events.push("reset"),
		isUnloaded: () => stopped,
		logger: { addSecret: () => undefined, info: () => undefined },
		onChange: (switched) => events.push(switched ? "switched" : "stored"),
	});
	const running = (): (() => void) => {
		const d = deferred();
		cycle = d.promise.then(() => {
			cycle = null;
		});
		return d.resolve;
	};
	return { session, events, stored: () => stored, running, stop: () => (stopped = true) };
}

describe("AccountSession", () => {
	it("stores a sign-out at once, so quitting during a cycle cannot undo it", async () => {
		const w = setup();
		const endCycle = w.running();
		const signOut = w.session.replace("");
		// Before the cycle ended: the sign-out is on disk and the cycle has lost its access.
		expect(w.stored()).toBe("");
		expect(w.session.sessionToken()).toBe("");
		expect(w.events).toEqual(["store:", "invalidate", "stored"]);
		// The user quits; the cycle then ends and the queued switch is refused.
		w.stop();
		endCycle();
		await signOut;
		expect(w.stored()).toBe("");
		expect(w.events).not.toContain("reset");
	});

	it("stores a new sign-in at once, but the running cycle finishes with the previous one", async () => {
		const w = setup();
		const endCycle = w.running();
		const signIn = w.session.replace("new-account");
		expect(w.stored()).toBe("new-account");
		// Another account's token would make the old account's files look deleted to the cycle.
		expect(w.session.sessionToken()).toBe("old-account");
		expect(w.events).not.toContain("invalidate");
		endCycle();
		await signIn;
		expect(w.session.sessionToken()).toBe("new-account");
		expect(w.events).toEqual(["store:new-account", "stored", "invalidate", "reset", "switched"]);
	});

	it("keeps a new sign-in that the unload cut off before the session switched", async () => {
		const w = setup("");
		const endCycle = w.running();
		const signIn = w.session.replace("new-account");
		w.stop();
		endCycle();
		await expect(signIn).resolves.toBeUndefined();
		expect(w.stored()).toBe("new-account");
	});

	it("a sign-out after a pending sign-in cuts the running cycle off too", async () => {
		const w = setup();
		const endCycle = w.running();
		const signIn = w.session.replace("new-account");
		const signOut = w.session.replace("");
		expect(w.stored()).toBe("");
		expect(w.session.sessionToken()).toBe("");
		endCycle();
		await Promise.all([signIn, signOut]);
		expect(w.session.sessionToken()).toBe("");
	});

	it("switches right away between cycles", async () => {
		const w = setup();
		await w.session.replace("new-account");
		await flush();
		expect(w.session.sessionToken()).toBe("new-account");
		expect(w.events.at(-1)).toBe("switched");
	});

	it("passes other failures on", async () => {
		const w = setup();
		const session = new AccountSession({
			store: { get: () => "", set: () => undefined },
			invalidateAccess: () => undefined,
			runExclusive: () => Promise.reject(new Error("boom")),
			resetSession: () => undefined,
			isUnloaded: () => false,
			logger: { addSecret: () => undefined, info: () => undefined },
			onChange: () => undefined,
		});
		await expect(session.replace("x")).rejects.toThrow("boom");
		expect(w.stored()).toBe("old-account");
	});
});
