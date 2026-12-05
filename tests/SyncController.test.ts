import { describe, expect, it } from "vitest";
import { CANCELLED_REASON, OAUTH_CLIENT_REASON, SCOPE_REASON, SyncError } from "../src/net/errors";
import type { StateStore } from "../src/sync/StateStore";
import { needsAttention, SyncController, type SyncStatus, type Timers } from "../src/sync/SyncController";
import type { CycleResult, DeletionAction, EngineConfig, FileProblem, SyncEngine } from "../src/sync/SyncEngine";
import type { Logger } from "../src/util/logger";

// ---------------------------------------------------------------------------- fakes

/** Lets every pending promise callback run (setImmediate is not faked). */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Deterministic timers and clock: time moves only through `advance`. */
class FakeTimers implements Timers {
	now = 1_000_000;
	private nextId = 1;
	private readonly queue = new Map<number, { at: number; fn: () => void }>();

	setTimeout(fn: () => void, ms: number): number {
		const id = this.nextId++;
		this.queue.set(id, { at: this.now + Math.max(0, ms), fn });
		return id;
	}

	clearTimeout(id: number): void {
		this.queue.delete(id);
	}

	get pending(): number {
		return this.queue.size;
	}

	/** Moves the clock forward, firing due timers in order and settling promises in between. */
	async advance(ms: number): Promise<void> {
		const end = this.now + ms;
		for (;;) {
			await flush();
			let next: [number, { at: number; fn: () => void }] | null = null;
			for (const entry of this.queue) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
			if (!next) break;
			this.queue.delete(next[0]);
			this.now = Math.max(this.now, next[1].at);
			next[1].fn();
		}
		this.now = end;
		await flush();
	}
}

interface Run {
	at: number;
	resolve(result: CycleResult): void;
	reject(error: unknown): void;
	progress(done: number, total: number): void;
}

type Step = CycleResult | Error | "hold";

function result(patch: Partial<CycleResult> = {}): CycleResult {
	return {
		idle: false,
		counts: {},
		conflicts: [],
		warnings: [],
		heldDeletions: [],
		holdReason: null,
		tooLarge: [],
		followUp: false,
		confirmDueAt: null,
		...patch,
	};
}

/** Scripted engine: each cycle takes the next step from `script`, else `fallback`. */
class FakeEngine {
	readonly runs: Run[] = [];
	readonly script: Step[] = [];
	fallback: () => Step = () => result();
	stopRequests = 0;
	dirty = 0;
	readonly deletes: string[] = [];
	readonly approved: DeletionAction[][] = [];
	readonly restored: DeletionAction[][] = [];
	problemList: FileProblem[] = [];
	cleared: (string | undefined)[] = [];

	constructor(private readonly timers: FakeTimers) {}

	runCycle(_config: EngineConfig, onProgress: (done: number, total: number) => void): Promise<CycleResult> {
		onProgress(0, 1);
		return new Promise<CycleResult>((resolve, reject) => {
			this.runs.push({ at: this.timers.now, resolve, reject, progress: onProgress });
			const step = this.script.shift() ?? this.fallback();
			if (step === "hold") return;
			if (step instanceof Error) reject(step);
			else resolve(step);
		});
	}

	requestStop(): void {
		this.stopRequests++;
	}
	markLocalDirty(): void {
		this.dirty++;
	}
	noteLocalDelete(path: string): void {
		this.deletes.push(path);
	}
	approveDeletions(actions: readonly DeletionAction[]): void {
		this.approved.push([...actions]);
	}
	restoreDeletions(actions: readonly DeletionAction[]): void {
		this.restored.push([...actions]);
	}
	clearProblems(path?: string): void {
		this.cleared.push(path);
		this.problemList = [];
	}
	problems(): FileProblem[] {
		return this.problemList;
	}

	/** Gaps between consecutive cycle starts. */
	gaps(): number[] {
		return this.runs.slice(1).map((run, i) => run.at - (this.runs[i]?.at ?? 0));
	}
}

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

function setup(options: { autoSync?: boolean; loggedIn?: boolean; pollMs?: number } = {}) {
	const timers = new FakeTimers();
	const engine = new FakeEngine(timers);
	const env = { autoSync: options.autoSync ?? true, loggedIn: options.loggedIn ?? true, pollMs: options.pollMs ?? 30_000 };
	const renames: [string, string, boolean][] = [];
	const state = { noteRename: (from: string, to: string, folder: boolean) => renames.push([from, to, folder]) };
	const statuses: SyncStatus[] = [];
	const controller = new SyncController({
		engine: engine as unknown as SyncEngine,
		state: state as unknown as StateStore,
		logger: silentLogger,
		getConfig: () => ({}) as EngineConfig,
		isAutoSync: () => env.autoSync,
		pollIntervalMs: () => env.pollMs,
		isLoggedIn: () => env.loggedIn,
		onStatus: (status) => statuses.push(status),
		timers,
		now: () => timers.now,
		// Jitter factor 1.0 and backoff at 3/4 of its ceiling: exact, predictable times.
		random: () => 0.5,
	});
	/** Starts and lets the startup cycle run. */
	const started = async (): Promise<void> => {
		controller.start();
		await timers.advance(1_500);
	};
	return { timers, engine, env, controller, statuses, renames, started };
}

const network = (): SyncError => new SyncError("network", "fetch failed");

function deleteRemote(path: string, id = `id-${path}`): DeletionAction {
	const remote = { id, name: path, md5: `md5-${path}`, size: 1, modifiedTime: 1, createdTime: 1 };
	return { type: "delete-remote", path, remote };
}

function deleteLocal(path: string): DeletionAction {
	return { type: "delete-local", path, id: `id-${path}`, local: { path, size: 1, mtime: 1, hash: `md5-${path}` } };
}

// ---------------------------------------------------------------------------- tests

describe("SyncController scheduling", () => {
	it("runs the first cycle 1.5 s after start, then polls at the interval", async () => {
		const { timers, engine, controller } = setup();
		controller.start();
		await timers.advance(1_499);
		expect(engine.runs).toHaveLength(0);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(1);
		expect(controller.getStatus().phase).toBe("idle");
		expect(controller.getStatus().nextSyncAt).toBe(timers.now + 30_000);
		await timers.advance(30_000);
		expect(engine.runs).toHaveLength(2);
	});

	it("debounces local edits by 3 s", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		controller.noteLocalChange();
		expect(engine.dirty).toBe(1);
		await timers.advance(2_000);
		controller.noteLocalChange();
		await timers.advance(2_999);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(2);
	});

	it("pushes continuous edits at least every 30 s", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		const t0 = timers.now;
		for (let i = 0; i < 20; i++) {
			controller.noteLocalChange();
			await timers.advance(2_000);
			if (engine.runs.length > 1) break;
		}
		expect(engine.runs).toHaveLength(2);
		expect(engine.runs[1]?.at).toBe(t0 + 30_000);
	});

	it("forwards deletes and renames before scheduling", async () => {
		const { engine, controller, renames, started } = setup();
		await started();
		controller.noteLocalDelete("a.md");
		controller.noteLocalRename("b.md", "c.md", false);
		expect(engine.deletes).toEqual(["a.md"]);
		expect(renames).toEqual([["b.md", "c.md", false]]);
		expect(engine.dirty).toBe(1);
	});

	it("never overlaps cycles and reruns after a request that came during one", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.syncNow().catch(() => undefined);
		await timers.advance(0);
		expect(engine.runs).toHaveLength(2);
		controller.noteLocalChange();
		controller.request("poll");
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(2);
		engine.runs[1]?.resolve(result());
		await timers.advance(2_999);
		expect(engine.runs).toHaveLength(2);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(3);
	});

	it("checks the remote right after a cycle during which the app became visible (R45)", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		controller.request("visible");
		engine.runs[1]?.resolve(result());
		await timers.advance(0);
		expect(engine.runs).toHaveLength(3);
	});

	it("runs Sync now pressed during a failing cycle right after it, not after the backoff (R45)", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), "hold", "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		let done: boolean | null = null;
		void controller.syncNow().then((ok) => (done = ok));
		engine.runs[1]?.reject(network());
		await timers.advance(0);
		expect(engine.runs).toHaveLength(3);
		// The cycle that was already running does not count for this Sync now.
		expect(done).toBeNull();
		engine.runs[2]?.resolve(result());
		await timers.advance(0);
		expect(done).toBe(true);
	});

	it("retries at once when settings change during a failing setup check (R45)", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("config", 'No vault named "V"'), "hold");
		await started();
		expect(controller.getStatus().phase).toBe("needs-setup");
		controller.request("manual");
		await timers.advance(0);
		controller.settingsChanged();
		engine.runs[1]?.reject(new SyncError("config", 'No vault named "V"'));
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(3);
	});

	it("resolves Sync now with false when sync is not started", async () => {
		const { controller } = setup();
		await expect(controller.syncNow()).resolves.toBe(false);
	});
});

describe("SyncController follow-ups (C7)", () => {
	it("backs off follow-ups that execute nothing: 1, 2, 4 … s, capped at the poll interval", async () => {
		const { timers, engine, started } = setup();
		engine.fallback = () => result({ followUp: true });
		await started();
		await timers.advance(200_000);
		expect(engine.gaps().slice(0, 8)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
	});

	it("resets the follow-up delay after a productive cycle", async () => {
		const { timers, engine, started } = setup();
		engine.fallback = () => result({ followUp: true });
		await started();
		await timers.advance(7_000); // follow-ups at +1, +3, +7 s
		expect(engine.runs).toHaveLength(4);
		engine.script.push(result({ followUp: true, counts: { upload: 2 } }));
		await timers.advance(8_000); // productive follow-up
		await timers.advance(1_000);
		expect(engine.gaps().slice(-2)).toEqual([8_000, 1_000]);
	});

	it("runs a local edit after its debounce, but the edit alone does not reset the follow-up delay (adv-core#4)", async () => {
		const { timers, engine, controller, started } = setup();
		engine.fallback = () => result({ followUp: true });
		await started();
		await timers.advance(15_000); // follow-ups at +1, +3, +7, +15 s; next would be +31 s
		expect(engine.runs).toHaveLength(5);
		controller.noteLocalChange();
		await timers.advance(3_000);
		expect(engine.runs).toHaveLength(6);
		// The edit's cycle achieved nothing either: the next follow-up keeps the 16 s delay.
		await timers.advance(15_999);
		expect(engine.runs).toHaveLength(6);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(7);
	});

	it("resets the follow-up delay when the cycle after a local edit achieves something", async () => {
		const { timers, engine, controller, started } = setup();
		engine.fallback = () => result({ followUp: true });
		await started();
		await timers.advance(15_000);
		expect(engine.runs).toHaveLength(5);
		engine.script.push(result({ followUp: true, counts: { upload: 1 } }));
		controller.noteLocalChange();
		await timers.advance(3_000);
		expect(engine.runs).toHaveLength(6);
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(7);
	});

	it("keeps typing in a file whose download waits to one cycle per 30 s (adv-core#4)", async () => {
		const { timers, engine, controller, started } = setup();
		// The note being typed in has an incoming change: every cycle defers it and asks for a follow-up.
		engine.fallback = () => result({ followUp: true });
		await started();
		const t0 = timers.now;
		for (let i = 0; i < 60; i++) {
			controller.noteLocalChange(); // Obsidian saves about every 2 s while the user types
			await timers.advance(2_000);
		}
		// Before: a cycle about every 1.3 s. Now the local rule (3 s debounce, 30 s max wait) holds.
		expect(engine.runs.map((run) => run.at - t0)).toEqual([0, 30_000, 60_000, 90_000, 120_000]);
		// Typing stopped: the follow-ups go on, backing off, until the file cools down.
		await timers.advance(7_000);
		expect(engine.gaps().slice(4)).toEqual([1_000, 2_000, 4_000]);
	});

	it("does not upload on every autosave while each cycle uploads the note being typed (adv-core#4)", async () => {
		const { timers, engine, controller, started } = setup();
		// Each cycle uploads the note (progress), which asks for a 1 s follow-up.
		engine.fallback = () => result({ followUp: true, counts: { upload: 1 } });
		await started();
		const t0 = timers.now;
		for (let i = 0; i < 30; i++) {
			controller.noteLocalChange();
			await timers.advance(2_000);
		}
		expect(engine.runs.map((run) => run.at - t0)).toEqual([0, 30_000, 60_000]);
	});

	it("does not let a file open reset the follow-up backoff", async () => {
		const { timers, engine, controller, started } = setup();
		engine.fallback = () => result({ followUp: true });
		await started();
		await timers.advance(7_000); // follow-ups at +1, +3, +7 s; next at +15 s
		controller.request("open");
		await timers.advance(0);
		expect(engine.runs).toHaveLength(5);
		// The open-triggered cycle was no follow-up: the delay stays at 8 s, it does not drop to 1 s.
		await timers.advance(7_999);
		expect(engine.runs).toHaveLength(5);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(6);
	});

	it("polls normally once follow-ups are no longer needed", async () => {
		const { timers, engine, started } = setup();
		engine.script.push(result({ followUp: true, counts: { download: 1 } }));
		await started();
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(2);
		await timers.advance(29_999);
		expect(engine.runs).toHaveLength(2);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(3);
	});
});

describe("SyncController error backoff (R42)", () => {
	it("honours Retry-After: local edits, focus and file opens do not run earlier", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("rate-limit", "slow down", { retryAfterMs: 60_000 }));
		await started();
		expect(controller.getStatus().phase).toBe("error");
		const retryAt = timers.now + 60_000;
		expect(controller.getStatus().nextSyncAt).toBe(retryAt);
		for (let i = 0; i < 10; i++) {
			controller.noteLocalChange();
			controller.request("visible");
			controller.request("open");
			controller.request("poll");
			await timers.advance(5_000);
		}
		await timers.advance(9_999);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(2);
	});

	it("waits at least the backoff when Retry-After is shorter", async () => {
		const { timers, engine, started } = setup();
		engine.script.push(new SyncError("rate-limit", "slow down", { retryAfterMs: 1_000 }));
		await started();
		// Backoff 30 s base at 3/4 of its ceiling: 22.5 s.
		await timers.advance(22_499);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(2);
	});

	it("keeps growing the backoff across focus changes", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("server", "502"), new SyncError("server", "502"));
		await started();
		// Streak 1: 7.5 s.
		controller.request("visible");
		await timers.advance(7_500);
		expect(engine.runs).toHaveLength(2);
		// Streak 2 (focus did not reset it): 15 s.
		controller.request("visible");
		await timers.advance(14_999);
		expect(engine.runs).toHaveLength(2);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(3);
	});

	it("does not let local edits shorten the offline backoff", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(network());
		await started();
		expect(controller.getStatus().phase).toBe("offline");
		await timers.advance(100);
		controller.noteLocalChange();
		// Debounce alone would run at +3.1 s; the backoff says +3.75 s.
		await timers.advance(3_649);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(2);
	});

	it("retries at once when the app becomes visible while offline, without resetting the streak", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(network(), network(), network());
		await started();
		controller.request("visible");
		await timers.advance(0);
		expect(engine.runs).toHaveLength(2);
		// Streak 2: 7.5 s.
		await timers.advance(7_499);
		expect(engine.runs).toHaveLength(2);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(3);
	});

	it("resets the backoff and retries at once when the network comes back", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(network(), network(), network());
		await started();
		await timers.advance(3_750);
		expect(engine.runs).toHaveLength(2); // streak 2 now: next in 7.5 s
		controller.request("online");
		await timers.advance(0);
		expect(engine.runs).toHaveLength(3);
		// Streak restarted at 1: 3.75 s.
		await timers.advance(3_750);
		expect(engine.runs).toHaveLength(4);
	});

	it("replays 'online' that arrived during a cycle which then failed offline", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		controller.request("online");
		engine.runs[1]?.reject(network());
		await timers.advance(0);
		expect(engine.runs).toHaveLength(3);
	});

	it("does not let settings changes cut a server backoff short", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("rate-limit", "slow down", { retryAfterMs: 60_000 }));
		await started();
		controller.settingsChanged();
		await timers.advance(59_999);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(2);
	});

	it("ignores 'online' when not offline", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		controller.request("online");
		await timers.advance(10_000);
		expect(engine.runs).toHaveLength(1);
	});

	it("records the first failure of a streak in the activity and recovers on success", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(network(), network());
		await started();
		await timers.advance(3_750);
		expect(controller.getStatus().activity).toHaveLength(1);
		expect(controller.getStatus().phase).toBe("offline");
		await timers.advance(7_500);
		expect(controller.getStatus().phase).toBe("idle");
		expect(controller.getStatus().message).toBe("Synced");
	});

	it("lets a local edit run soon after a 5xx instead of waiting for the grown backoff (adv-core#7)", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("server", "500"), new SyncError("server", "500"), new SyncError("server", "500"));
		await started();
		// Streaks 1 and 2 retry after 7.5 s and 15 s; streak 3 would wait 30 s.
		await timers.advance(7_500);
		await timers.advance(15_000);
		expect(engine.runs).toHaveLength(3);
		expect(controller.getStatus().phase).toBe("error");
		// A lone 5xx is often one file's problem: the edit's upload lets the executor charge it to
		// that file, so the edit runs 10 s after the failure, not 30 s (or, later, 10 min).
		controller.noteLocalChange();
		await timers.advance(9_999);
		expect(engine.runs).toHaveLength(3);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(4);
		expect(controller.getStatus().phase).toBe("idle");
	});

	it("keeps polls, focus and file opens behind the grown 5xx backoff", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("server", "500"), new SyncError("server", "500"));
		await started();
		await timers.advance(7_500);
		expect(engine.runs).toHaveLength(2);
		// Streak 2: 15 s, whatever else asks.
		controller.request("poll");
		controller.request("visible");
		controller.request("open");
		await timers.advance(14_999);
		expect(engine.runs).toHaveLength(2);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(3);
	});

	it("keeps syncing (downloads, deletions) at least every minute while Drive is full", async () => {
		const { timers, engine, controller, started } = setup({ pollMs: 30_000 });
		engine.script.push(new SyncError("quota", "full"), new SyncError("quota", "full"));
		await started();
		expect(controller.getStatus().phase).toBe("error");
		expect(controller.getStatus().message).toBe("Google Drive storage is full");
		// Not before the minute, also not for local edits.
		controller.noteLocalChange();
		await timers.advance(59_000);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(2);
		// Still a minute, not a growing backoff.
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(3);
		expect(engine.gaps()).toEqual([60_000, 60_000]);
		expect(controller.getStatus().phase).toBe("idle");
	});

	it("Sync now skips the backoff", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("quota", "full"));
		await started();
		await expect(Promise.all([controller.syncNow(), timers.advance(0)])).resolves.toEqual([true, undefined]);
		expect(engine.runs).toHaveLength(2);
	});
});

describe("SyncController waiting for the user", () => {
	it("in auth-error, only settings or Sync now retry before the slow backoff", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("auth", "invalid_grant"));
		await started();
		expect(controller.getStatus().phase).toBe("auth-error");
		expect(needsAttention(controller.getStatus())).toBe(true);
		controller.noteLocalChange();
		controller.request("visible");
		controller.request("open");
		controller.request("online");
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(1);
		controller.settingsChanged();
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(2);
		expect(controller.getStatus().phase).toBe("idle");
	});

	it("asks to allow Drive access when the grant lacks the Drive scope (A14)", async () => {
		const { engine, controller, started } = setup();
		engine.script.push(new SyncError("auth", "Insufficient Permission", { reason: SCOPE_REASON }));
		await started();
		expect(controller.getStatus().phase).toBe("auth-error");
		expect(controller.getStatus().message).toContain("allow access to Drive files");
		expect(controller.getStatus().reason).toBe(SCOPE_REASON);
	});

	it("carries the reason of a rejected sign-in, so the UI can offer to sign in again (adv-auth#2)", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("auth", "Token refresh failed: HTTP 400 invalid_grant", { reason: "invalid_grant" }));
		await started();
		expect(controller.getStatus()).toMatchObject({ phase: "auth-error", reason: "invalid_grant", details: null });
		// Signing in again (settings) runs at once and clears it.
		controller.settingsChanged();
		await timers.advance(1_000);
		expect(controller.getStatus()).toMatchObject({ phase: "idle", reason: null, details: null });
	});

	it("shows a missing vault folder as setup needed, with its reason", async () => {
		const { engine, controller, started } = setup();
		engine.script.push(new SyncError("config", 'No vault named "V" on Google Drive', { reason: "remote-vault-missing" }));
		await started();
		expect(controller.getStatus()).toMatchObject({ phase: "needs-setup", reason: "remote-vault-missing", message: 'No vault named "V" on Google Drive' });
		expect(needsAttention(controller.getStatus())).toBe(true);
	});

	it("shows an OAuth client problem as an error of the build, not as a missing folder (adv-auth#3)", async () => {
		const { timers, engine, controller, started } = setup();
		const error = (): SyncError =>
			new SyncError("config", "Token refresh failed: HTTP 401 invalid_client", {
				reason: OAUTH_CLIENT_REASON,
				details: { client: "rejected", oauthError: "invalid_client" },
			});
		engine.script.push(error(), error());
		await started();
		expect(controller.getStatus()).toMatchObject({
			phase: "error",
			message: "This Synx build cannot sign in to Google (OAuth client problem). Update Synx or report it.",
			reason: OAUTH_CLIENT_REASON,
			details: { client: "rejected", oauthError: "invalid_client" },
		});
		// Only an update fixes it, and the panel lists it: the indicator shows the badge too.
		expect(needsAttention(controller.getStatus())).toBe(true);
		// Tried again every 5 minutes; local edits do not hammer it meanwhile.
		controller.noteLocalChange();
		await timers.advance(5 * 60_000 - 1);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(2);
	});

	it("asks before joining an existing folder and syncs once the user approves (K7)", async () => {
		const { timers, engine, controller, started } = setup();
		const details = { folderId: "f1", name: "Notes", createdTime: "2026-01-02T03:04:05.000Z", files: 12 };
		engine.script.push(new SyncError("config", 'A folder "Synx/Notes" already exists', { reason: "confirm-join", details }));
		await started();
		expect(controller.getStatus()).toMatchObject({ phase: "needs-setup", reason: "confirm-join", details });
		expect(needsAttention(controller.getStatus())).toBe(true);
		// Nothing automatic retries it before the slow setup retry.
		controller.noteLocalChange();
		controller.request("visible");
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(1);
		// "Sync with this folder" saves the approval and reports a settings change: a cycle follows at once.
		controller.settingsChanged();
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(2);
		expect(controller.getStatus()).toMatchObject({ phase: "idle", reason: null, details: null });
	});

	it("reports no reason while offline, or while paused after a failed Sync now", async () => {
		const offline = setup();
		offline.engine.script.push(new SyncError("network", "fetch failed", { reason: "ECONNRESET" }));
		await offline.started();
		expect(offline.controller.getStatus()).toMatchObject({ phase: "offline", reason: null, details: null });

		const paused = setup();
		await paused.started();
		paused.controller.pause();
		paused.engine.script.push(new SyncError("auth", "invalid_grant", { reason: "invalid_grant" }));
		await Promise.all([paused.controller.syncNow(), paused.timers.advance(0)]);
		expect(paused.controller.getStatus()).toMatchObject({ phase: "paused", reason: null });
	});

	it("still retries a missing folder on its own every 5 minutes", async () => {
		const { timers, engine, started } = setup();
		engine.script.push(new SyncError("config", "missing"));
		await started();
		await timers.advance(5 * 60_000);
		expect(engine.runs).toHaveLength(2);
	});

	it("shows signed out instead of an error when the user signs out during a cycle", async () => {
		const { timers, engine, env, controller, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		env.loggedIn = false;
		controller.settingsChanged();
		expect(engine.stopRequests).toBe(1);
		engine.runs[1]?.reject(new SyncError("auth", "Not signed in"));
		await timers.advance(60 * 60_000);
		expect(controller.getStatus().phase).toBe("logged-out");
		expect(controller.getStatus().message).toBe("Not signed in");
		expect(controller.getStatus().reason).toBeNull();
		expect(engine.runs).toHaveLength(2);
	});

	it("does not run automatic cycles while signed out, and syncs soon after sign-in", async () => {
		const { timers, engine, env, controller } = setup({ loggedIn: false });
		controller.start();
		expect(controller.getStatus().phase).toBe("logged-out");
		controller.noteLocalChange();
		controller.request("visible");
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(0);
		env.loggedIn = true;
		controller.settingsChanged();
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(1);
	});
});

describe("SyncController blocked phase", () => {
	it("ignores everything until start(), but still runs exclusive tasks", async () => {
		const { timers, engine, controller } = setup();
		controller.block("Another sync plugin is enabled");
		expect(controller.getStatus().phase).toBe("blocked");
		expect(needsAttention(controller.getStatus())).toBe(true);
		controller.pause();
		expect(controller.isPaused()).toBe(false);
		controller.noteLocalChange();
		controller.settingsChanged();
		controller.request("manual");
		await expect(controller.syncNow()).resolves.toBe(false);
		await expect(controller.runExclusive(() => Promise.resolve(42))).resolves.toBe(42);
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(0);
		expect(controller.getStatus().phase).toBe("blocked");
		controller.start();
		await timers.advance(1_500);
		expect(engine.runs).toHaveLength(1);
	});
});

describe("SyncController pause (R21, R40, R43)", () => {
	it("runs nothing while paused: settings, decisions, exclusive tasks and edits wait for resume", async () => {
		const { timers, engine, controller, started } = setup();
		const held = [deleteRemote("a.md")];
		engine.script.push(result({ heldDeletions: held, holdReason: "mass-deletion" }));
		await started();
		controller.pause();
		expect(controller.getStatus().phase).toBe("paused");
		expect(controller.getStatus().nextSyncAt).toBeNull();
		expect(timers.pending).toBe(0);
		controller.settingsChanged();
		controller.noteLocalChange();
		controller.request("visible");
		controller.request("open");
		controller.request("online");
		controller.retryProblems();
		controller.approveHeldDeletions(held);
		expect(engine.approved).toEqual([held]);
		await controller.runExclusive(() => Promise.resolve());
		await timers.advance(10 * 60_000);
		expect(engine.runs).toHaveLength(1);
		expect(controller.getStatus().phase).toBe("paused");
		controller.resume();
		await timers.advance(0);
		expect(engine.runs).toHaveLength(2);
		expect(controller.getStatus().phase).toBe("idle");
	});

	it("runs exactly one cycle for Sync now while paused and stays paused", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		controller.pause();
		engine.script.push(result({ followUp: true, counts: { upload: 1 } }));
		await expect(Promise.all([controller.syncNow(), timers.advance(0)])).resolves.toEqual([true, undefined]);
		expect(engine.runs).toHaveLength(2);
		expect(controller.getStatus().phase).toBe("paused");
		expect(controller.getStatus().lastSyncAt).toBe(timers.now);
		await timers.advance(10 * 60_000);
		expect(engine.runs).toHaveLength(2);
	});

	it("stops a running cycle at once and never shows it as synced after the pause", async () => {
		const { timers, engine, controller, statuses, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		controller.pause();
		expect(engine.stopRequests).toBe(1);
		const from = statuses.length;
		engine.runs[1]?.resolve(result({ followUp: true, counts: { upload: 1 } }));
		await timers.advance(60_000);
		expect(statuses.slice(from).every((s) => s.phase === "paused")).toBe(true);
		expect(engine.runs).toHaveLength(2);
	});

	it("does not ask the engine to stop when nothing runs", async () => {
		const { engine, controller, started } = setup();
		await started();
		controller.pause();
		expect(engine.stopRequests).toBe(0);
	});

	it("shows a failure of Sync now while paused without leaving the paused phase", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		controller.pause();
		engine.script.push(network());
		await expect(Promise.all([controller.syncNow(), timers.advance(0)])).resolves.toEqual([false, undefined]);
		expect(controller.getStatus().phase).toBe("paused");
		expect(controller.getStatus().message).toContain("Offline");
		await timers.advance(10 * 60_000);
		expect(engine.runs).toHaveLength(2);
	});

	it("keeps the pause across start()", async () => {
		const { timers, engine, controller } = setup();
		controller.pause();
		controller.start();
		expect(controller.getStatus().phase).toBe("paused");
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(0);
		controller.resume();
		await timers.advance(0);
		expect(engine.runs).toHaveLength(1);
	});
});

describe("SyncController: a cycle it asked to stop (abandoned transfers, K8)", () => {
	const abandoned = (): SyncError => new SyncError("timeout", "updateFile: stopped waiting for the request (sync was stopped)", { reason: CANCELLED_REASON });

	it("a cycle the pause stopped mid-transfer is no failure: no 'last attempt failed', no backoff, no activity", async () => {
		for (const error of [abandoned(), network(), new SyncError("server", "HTTP 503")]) {
			const { timers, engine, controller, statuses, started } = setup();
			engine.script.push(result(), "hold");
			await started();
			controller.request("manual");
			await timers.advance(0);
			controller.pause();
			const from = statuses.length;
			engine.runs[1]?.reject(error);
			await timers.advance(0);
			expect(controller.getStatus()).toMatchObject({ phase: "paused", message: "Sync paused", reason: null });
			expect(statuses.slice(from).some((s) => s.message.includes("failed") || s.phase === "offline")).toBe(false);
			expect(controller.getStatus().activity.some((a) => a.error !== undefined)).toBe(false);
			// Resume syncs right away; the next failure would start from the first backoff step.
			controller.resume();
			engine.script.push(network());
			await timers.advance(0);
			expect(engine.runs).toHaveLength(3);
			// First offline step: 3/4 of 5 s with this jitter (the second would be 7.5 s).
			await timers.advance(3_749);
			expect(engine.runs).toHaveLength(3);
			await timers.advance(1);
			expect(engine.runs, "first backoff step, not the second").toHaveLength(4);
		}
	});

	it("a cycle stopped for an exclusive task says it was interrupted and continues after the task", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		let ran = false;
		const task = controller.runExclusive(() => {
			ran = true;
			return Promise.resolve();
		});
		engine.runs[1]?.reject(abandoned());
		await task;
		expect(ran).toBe(true);
		expect(controller.getStatus().phase).not.toBe("offline");
		expect(controller.getStatus().message).not.toContain("Offline");
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(3);
	});

	it("a cycle stopped by stop() (unload) ends without showing an error", async () => {
		const { timers, engine, controller, statuses, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		const from = statuses.length;
		const stopping = controller.stop();
		engine.runs[1]?.reject(abandoned());
		await stopping;
		expect(statuses.slice(from).some((s) => s.phase === "offline" || s.phase === "error")).toBe(false);
	});

	it("resumed before the stopped cycle ended: it continues at once", async () => {
		const { timers, engine, controller, started } = setup({ autoSync: false });
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		controller.pause();
		controller.resume();
		engine.runs[1]?.reject(abandoned());
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(3);
		expect(controller.getStatus().phase).toBe("idle");
	});

	it("a failure that has nothing to do with the stop is still shown", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		const task = controller.runExclusive(() => Promise.resolve());
		engine.runs[1]?.reject(new SyncError("auth", "invalid_grant", { reason: "invalid_grant" }));
		await task;
		expect(controller.getStatus().phase).toBe("auth-error");
	});

	it("without a stop, a timeout is the usual Offline", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), new SyncError("timeout", "no response"));
		await started();
		controller.request("manual");
		await timers.advance(0);
		expect(controller.getStatus().phase).toBe("offline");
	});
});

describe("SyncController: a first link waiting for a confirming listing (K7)", () => {
	it("shows no 'Synced' and no last sync, and runs the deciding cycle when the listing can confirm", async () => {
		const { timers, engine, controller, started } = setup({ autoSync: false });
		engine.script.push(result({ joinPending: true, confirmDueAt: 1_000_000 + 1_500 + 20_000 }));
		await started();
		expect(controller.getStatus()).toMatchObject({ phase: "idle", lastSyncAt: null });
		expect(controller.getStatus().message).not.toContain("Synced");
		await timers.advance(19_999);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(2);
		expect(controller.getStatus().lastSyncAt).toBe(timers.now);
	});
});

describe("SyncController with automatic sync off (R41)", () => {
	it("runs only at startup, on Sync now and on settings changes", async () => {
		const { timers, engine, controller, started } = setup({ autoSync: false });
		await started();
		expect(engine.runs).toHaveLength(1);
		expect(controller.getStatus().nextSyncAt).toBeNull();
		controller.request("visible");
		controller.request("open");
		controller.request("poll");
		controller.noteLocalChange();
		await timers.advance(10 * 60_000);
		expect(engine.runs).toHaveLength(1);
		controller.request("manual");
		await timers.advance(0);
		expect(engine.runs).toHaveLength(2);
		controller.settingsChanged();
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(3);
		await timers.advance(10 * 60_000);
		expect(engine.runs).toHaveLength(3);
	});

	it("does not retry failures on its own, except once when the network comes back", async () => {
		const { timers, engine, controller, started } = setup({ autoSync: false });
		engine.script.push(network());
		await started();
		expect(controller.getStatus().phase).toBe("offline");
		expect(controller.getStatus().message).toBe("Offline");
		expect(controller.getStatus().nextSyncAt).toBeNull();
		await timers.advance(60 * 60_000);
		expect(engine.runs).toHaveLength(1);
		controller.request("visible");
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(1);
		controller.request("online");
		await timers.advance(0);
		expect(engine.runs).toHaveLength(2);
		expect(controller.getStatus().phase).toBe("idle");
	});

	it("finishes a requested sync with follow-ups, then stops at one that achieves nothing", async () => {
		const { timers, engine, controller, started } = setup({ autoSync: false });
		await started();
		engine.script.push(result({ followUp: true, counts: { upload: 1 } }), result({ followUp: true, counts: { upload: 1 } }));
		engine.fallback = () => result({ followUp: true });
		controller.request("manual");
		await timers.advance(0);
		const t0 = timers.now;
		await timers.advance(10 * 60_000);
		// Manual, productive follow-up, then the first unproductive one ends the chain: a
		// persistent deferral (a file being edited, an evicted file) costs one cycle.
		expect(engine.runs.slice(1).map((run) => run.at - t0)).toEqual([0, 1_000, 2_000]);
	});

	it("applies the deletions a startup listing could not confirm yet, in one cycle at the time the engine names (adv-core#10)", async () => {
		const { timers, engine, controller, started } = setup({ autoSync: false });
		// Deletions wait (follow-up, no progress) until a cycle starts when the engine can confirm the listing.
		let deleted = false;
		let confirmableAt = 0;
		engine.fallback = () => {
			const run = engine.runs[engine.runs.length - 1];
			if (engine.runs.length === 1 && run) confirmableAt = run.at + 20_000;
			if (!deleted && run && run.at >= confirmableAt) {
				deleted = true;
				return result({ followUp: true, counts: { "delete-local": 1 } });
			}
			return deleted ? result() : result({ followUp: true, confirmDueAt: confirmableAt });
		};
		await started();
		await timers.advance(5_000);
		// Sync now a few seconds later neither cuts the wait short nor runs early cycles.
		controller.request("manual");
		await timers.advance(10 * 60_000);
		expect(deleted).toBe(true);
		const first = engine.runs[0]?.at ?? 0;
		// Startup, its follow-up, Sync now, its follow-up, the confirmation cycle, its follow-up.
		expect(engine.runs.map((run) => run.at - first)).toEqual([0, 1_000, 5_000, 6_000, 20_000, 21_000]);
		expect(controller.getStatus().activity[0]?.counts).toEqual({ "delete-local": 1 });
		expect(controller.getStatus().nextSyncAt).toBeNull();
	});

	it("runs the confirmation cycle once per chain when even it cannot confirm the listing", async () => {
		const { timers, engine, controller, started } = setup({ autoSync: false });
		// Pathological: every listing starts a new blind spot, so a confirmation is always 20 s away.
		engine.fallback = () => result({ followUp: true, confirmDueAt: timers.now + 20_000 });
		await started();
		await timers.advance(10 * 60_000);
		const first = engine.runs[0]?.at ?? 0;
		// Startup, its follow-up (which names a later time), the one confirmation cycle; then
		// nothing until the user asks.
		expect(engine.runs.map((run) => run.at - first)).toEqual([0, 1_000, 21_000]);
		expect(controller.getStatus().nextSyncAt).toBeNull();
		controller.request("manual");
		await timers.advance(10 * 60_000);
		expect(engine.runs).toHaveLength(6);
	});

	it("schedules the confirmation cycle before the next poll with automatic sync on", async () => {
		const { timers, engine, started } = setup({ pollMs: 5 * 60_000 });
		let confirmableAt = 0;
		engine.fallback = () => {
			const run = engine.runs[engine.runs.length - 1];
			if (engine.runs.length === 1 && run) confirmableAt = run.at + 20_000;
			// Waiting pending deletions: nothing to follow up, only the confirmation to wait for.
			return run && run.at < confirmableAt ? result({ confirmDueAt: confirmableAt }) : result();
		};
		await started();
		await timers.advance(60_000);
		const first = engine.runs[0]?.at ?? 0;
		expect(engine.runs.map((run) => run.at - first)).toEqual([0, 20_000]);
	});

	it("does not list every 20 s with automatic sync on when the listing never gets confirmed", async () => {
		const { timers, engine, started } = setup({ pollMs: 5 * 60_000 });
		// Pathological: every listing starts a new blind spot.
		engine.fallback = () => result({ confirmDueAt: timers.now + 20_000 });
		await started();
		await timers.advance(5 * 60_000);
		const first = engine.runs[0]?.at ?? 0;
		// Startup and its one confirmation cycle; then the usual poll interval.
		expect(engine.runs.map((run) => run.at - first)).toEqual([0, 20_000]);
		await timers.advance(5 * 60_000);
		expect(engine.runs).toHaveLength(3);
	});
});

describe("SyncController adopt-only cycles (adv-quality#4)", () => {
	it("are no progress: no activity row and no reset of the follow-up backoff", async () => {
		const { timers, engine, controller, started } = setup({ pollMs: 10 * 60_000 });
		engine.script.push(result({ followUp: true, counts: { upload: 1 } }));
		engine.fallback = () => result({ followUp: true, counts: { adopt: 3 } });
		await started();
		const t0 = timers.now;
		await timers.advance(40_000);
		// The upload is the only activity; the adopt-only follow-ups back off as if they did nothing.
		expect(controller.getStatus().activity.map((entry) => entry.counts)).toEqual([{ upload: 1 }]);
		expect(engine.runs.map((run) => run.at - t0)).toEqual([0, 1_000, 3_000, 7_000, 15_000, 31_000]);
	});
});

describe("SyncController file open (C6)", () => {
	it("checks the remote soon when allowed", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		controller.request("open");
		await timers.advance(0);
		expect(engine.runs).toHaveLength(2);
	});

	it("waits for the error backoff and keeps the streak", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(new SyncError("server", "502"), new SyncError("server", "502"));
		await started();
		controller.request("open");
		await timers.advance(7_499);
		expect(engine.runs).toHaveLength(1);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(2);
		controller.request("open");
		await timers.advance(14_999);
		expect(engine.runs).toHaveLength(2);
		await timers.advance(1);
		expect(engine.runs).toHaveLength(3);
	});

	it("is ignored while paused, with automatic sync off and while waiting for sign-in", async () => {
		const paused = setup();
		await paused.started();
		paused.controller.pause();
		paused.controller.request("open");
		await paused.timers.advance(1_000);
		expect(paused.engine.runs).toHaveLength(1);

		const manual = setup({ autoSync: false });
		await manual.started();
		manual.controller.request("open");
		await manual.timers.advance(1_000);
		expect(manual.engine.runs).toHaveLength(1);

		const auth = setup();
		auth.engine.script.push(new SyncError("auth", "invalid_grant"));
		await auth.started();
		auth.controller.request("open");
		await auth.timers.advance(1_000);
		expect(auth.engine.runs).toHaveLength(1);
	});
});

describe("SyncController held deletions (C1)", () => {
	it("approves only the reviewed deletions; later ones stay held", async () => {
		const { timers, engine, controller, started } = setup();
		const a = deleteRemote("a.md");
		const b = deleteLocal("b.md");
		const c = deleteRemote("c.md");
		engine.script.push(result({ heldDeletions: [a, b], holdReason: "mass-deletion" }));
		await started();
		const reviewed = [...controller.getStatus().heldDeletions];
		engine.script.push(result({ heldDeletions: [a, b, c], holdReason: "mass-deletion" }));
		await timers.advance(30_000);
		expect(controller.getStatus().heldDeletions).toHaveLength(3);
		controller.approveHeldDeletions(reviewed);
		expect(engine.approved).toEqual([[a, b]]);
		expect(controller.getStatus().heldDeletions).toEqual([c]);
		expect(controller.getStatus().holdReason).toBe("mass-deletion");
		expect(controller.getStatus().message).toBe("1 deletion needs review");
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(3);
	});

	it("restores only reviewed deletions that are still held", async () => {
		const { timers, engine, controller, started } = setup();
		const a = deleteRemote("a.md");
		const gone = deleteRemote("gone.md");
		engine.script.push(result({ heldDeletions: [a], holdReason: "incomplete-snapshot" }));
		await started();
		controller.restoreHeldDeletions([a, gone]);
		expect(engine.restored).toEqual([[a]]);
		expect(controller.getStatus().heldDeletions).toEqual([]);
		expect(controller.getStatus().holdReason).toBeNull();
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(2);
	});

	it("does nothing when none of the reviewed deletions is held any more", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		controller.approveHeldDeletions([deleteRemote("x.md")]);
		expect(engine.approved).toEqual([]);
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(1);
	});

	it("does not show a decided deletion as held again when a cycle that was already running returns it", async () => {
		const { timers, engine, controller, started } = setup();
		const a = deleteRemote("a.md");
		engine.script.push(result({ heldDeletions: [a], holdReason: "mass-deletion" }), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		controller.approveHeldDeletions([a]);
		engine.runs[1]?.resolve(result({ heldDeletions: [a], holdReason: "mass-deletion" }));
		await timers.advance(0);
		expect(controller.getStatus().heldDeletions).toEqual([]);
		expect(controller.getStatus().holdReason).toBeNull();
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(3);
	});
});

describe("SyncController exclusive tasks and stop (R43, R46)", () => {
	it("runs exclusive tasks one after another, with no cycle in between, then syncs", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		const order: string[] = [];
		let releaseFirst = (): void => {};
		const first = controller.runExclusive(async () => {
			order.push("first:start");
			await new Promise<void>((resolve) => (releaseFirst = resolve));
			order.push("first:end");
			return 1;
		});
		const second = controller.runExclusive(() => {
			order.push("second");
			return Promise.resolve(2);
		});
		controller.noteLocalChange();
		controller.request("manual");
		await timers.advance(60_000);
		expect(order).toEqual(["first:start"]);
		expect(engine.runs).toHaveLength(1);
		releaseFirst();
		await expect(first).resolves.toBe(1);
		await expect(second).resolves.toBe(2);
		expect(order).toEqual(["first:start", "first:end", "second"]);
		// The Sync now pressed during the tasks runs right away.
		await timers.advance(0);
		expect(engine.runs).toHaveLength(2);
	});

	it("waits for the running cycle and stops it before the task starts", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		let ran = false;
		const task = controller.runExclusive(() => {
			ran = true;
			return Promise.resolve();
		});
		expect(engine.stopRequests).toBe(1);
		await timers.advance(0);
		expect(ran).toBe(false);
		engine.runs[1]?.resolve(result({ followUp: true }));
		await task;
		expect(ran).toBe(true);
	});

	it("passes the task's error through and keeps scheduling", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		await expect(controller.runExclusive(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(2);
	});

	it("stop() waits for the running exclusive task and refuses queued and new ones", async () => {
		const { timers, engine, controller, started } = setup();
		await started();
		let release = (): void => {};
		let finished = false;
		const first = controller.runExclusive(async () => {
			await new Promise<void>((resolve) => (release = resolve));
			finished = true;
		});
		await timers.advance(0);
		let queuedRan = false;
		const queued = controller
			.runExclusive(() => {
				queuedRan = true;
				return Promise.resolve();
			})
			.then(
				() => "ran",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
		let stopped = false;
		const stopping = controller.stop().then(() => (stopped = true));
		await timers.advance(0);
		expect(stopped).toBe(false);
		release();
		await stopping;
		expect(finished).toBe(true);
		await first;
		await expect(queued).resolves.toBe("Sync has stopped");
		expect(queuedRan).toBe(false);
		await expect(controller.runExclusive(() => Promise.resolve())).rejects.toThrow("Sync has stopped");
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(1);
	});

	it("stop() stops the running cycle, waits for it and schedules nothing afterwards", async () => {
		const { timers, engine, controller, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		let waiterResult: boolean | null = null;
		void controller.syncNow().then((ok) => (waiterResult = ok));
		let stopped = false;
		const stopping = controller.stop().then(() => (stopped = true));
		expect(engine.stopRequests).toBe(1);
		await timers.advance(0);
		expect(stopped).toBe(false);
		engine.runs[1]?.resolve(result({ followUp: true }));
		await stopping;
		expect(waiterResult).toBe(false);
		controller.noteLocalChange();
		controller.request("manual");
		await timers.advance(10 * 60_000);
		expect(engine.runs).toHaveLength(2);
		expect(timers.pending).toBe(0);
	});

	it("stop() is final: a start() that comes later (an unloaded plugin's startup resuming) does nothing", async () => {
		const { timers, engine, controller, statuses, started } = setup();
		await started();
		await controller.stop();
		const from = statuses.length;
		controller.start();
		controller.block("Sync could not start: late failure");
		controller.request("startup");
		controller.request("manual");
		controller.settingsChanged();
		controller.noteLocalChange();
		await expect(controller.syncNow()).resolves.toBe(false);
		await timers.advance(10 * 60_000);
		expect(engine.runs).toHaveLength(1);
		expect(timers.pending).toBe(0);
		expect(statuses.slice(from).map((s) => s.phase)).toEqual([]);
		await expect(controller.runExclusive(() => Promise.resolve())).rejects.toThrow("Sync has stopped");
	});

	it("stop() before start() also keeps it from starting", async () => {
		const { timers, engine, controller } = setup();
		await controller.stop();
		controller.start();
		await timers.advance(60_000);
		expect(engine.runs).toHaveLength(0);
	});
});

describe("SyncController status", () => {
	it("records activity, conflicts and problems from results", async () => {
		const { timers, engine, controller, started } = setup();
		engine.problemList = [{ path: "x.md", kind: "failing", count: 3, retryAt: 0, message: "EIO" }];
		engine.script.push(
			result({
				counts: { upload: 2 },
				conflicts: [
					{ path: "n.md", copy: "n (conflict).md", kind: "local-copy" },
					{ path: "m.md", copy: "m (conflict).md", kind: "recovered" },
				],
			}),
		);
		await started();
		const status = controller.getStatus();
		expect(status.activity).toHaveLength(1);
		// The kind (whose version the copy holds) is passed through for the panel.
		expect(status.conflicts).toEqual([
			{ path: "n.md", copy: "n (conflict).md", kind: "local-copy", at: timers.now },
			{ path: "m.md", copy: "m (conflict).md", kind: "recovered", at: timers.now },
		]);
		expect(status.problems).toHaveLength(1);
		expect(needsAttention(status)).toBe(true);
		controller.dismissConflict("n (conflict).md");
		controller.dismissConflict("m (conflict).md");
		controller.retryProblems("x.md");
		expect(engine.cleared).toEqual(["x.md"]);
		expect(needsAttention(controller.getStatus())).toBe(false);
	});

	it("says how many files are not synced after a cycle that left some behind (ERRORS-LOGGING-21)", async () => {
		const { timers, engine, controller, started } = setup();
		engine.problemList = [
			{ path: "a.png", kind: "failing", count: 1, retryAt: 0, message: "EIO" },
			{ path: "b.md", kind: "loop", count: 3, retryAt: 0, message: "loop" },
			{ path: "b.md", kind: "failing", count: 1, retryAt: 0, message: "EIO" },
		];
		await started();
		const status = controller.getStatus();
		expect(status).toMatchObject({ phase: "idle", message: "Synced, 2 files not synced", lastSyncAt: timers.now });
		controller.retryProblems("a.png");
		expect(controller.getStatus().message).toBe("Synced");
		engine.problemList = [{ path: "a.png", kind: "failing", count: 1, retryAt: 0, message: "EIO" }];
		await timers.advance(1_000);
		expect(controller.getStatus().message).toBe("Synced, 1 file not synced");
	});

	it("puts held deletions before problems in the idle message", async () => {
		const { timers, engine, controller, started } = setup();
		const a = deleteRemote("a.md");
		engine.problemList = [{ path: "x.md", kind: "failing", count: 1, retryAt: 0, message: "EIO" }];
		engine.script.push(result({ heldDeletions: [a], holdReason: "mass-deletion" }));
		await started();
		expect(controller.getStatus().message).toBe("1 deletion needs review");
		controller.approveHeldDeletions([a]);
		expect(controller.getStatus().message).toBe("Synced, 1 file not synced");
		await timers.advance(1_000);
	});

	it("makes a Retry pressed during a cycle reach the next one, past the idle fast path (adv-core#9)", async () => {
		const { timers, engine, controller, started } = setup();
		engine.problemList = [{ path: "x.md", kind: "failing", count: 3, retryAt: 0, message: "EIO" }];
		engine.script.push(result(), "hold");
		await started();
		controller.request("manual");
		await timers.advance(0);
		const dirty = engine.dirty;
		controller.retryProblems("x.md");
		// The engine must scan and plan again even if the running cycle ends with nothing pending.
		expect(engine.dirty).toBe(dirty + 1);
		engine.runs[1]?.resolve(result());
		await timers.advance(1_000);
		expect(engine.runs).toHaveLength(3);
	});

	it("does not tell listeners about every autosave that only pushes the debounce back (adv-quality#9)", async () => {
		const { timers, engine, controller, statuses, started } = setup();
		await started();
		const from = statuses.length;
		controller.noteLocalChange();
		// The first edit moves the next check from the poll to the debounce: that is visible.
		expect(statuses.slice(from).map((s) => s.nextSyncAt)).toEqual([timers.now + 3_000]);
		for (let i = 0; i < 5; i++) {
			await timers.advance(2_000);
			controller.noteLocalChange();
		}
		expect(statuses).toHaveLength(from + 1);
		// The status itself has the exact time, for whoever reads it.
		expect(controller.getStatus().nextSyncAt).toBe(timers.now + 3_000);
		await timers.advance(3_000);
		expect(engine.runs).toHaveLength(2);
		expect(statuses.length).toBeGreaterThan(from + 1);
	});

	it("does not notify listeners when nothing changed", async () => {
		const { controller, statuses, started } = setup();
		await started();
		const from = statuses.length;
		const before = controller.getStatus();
		controller.dismissConflict("none.md");
		controller.dismissConflict();
		expect(statuses).toHaveLength(from);
		expect(controller.getStatus()).toBe(before);
	});

	it("reports progress only while the phase is syncing", async () => {
		const { timers, engine, controller, statuses, started } = setup();
		engine.script.push(result(), "hold");
		await started();
		expect(statuses.some((s) => s.phase === "syncing" && s.message === "Syncing 0/1")).toBe(true);
		controller.request("manual");
		await timers.advance(0);
		engine.runs[1]?.progress(1, 4);
		expect(controller.getStatus().progress).toEqual({ done: 1, total: 4 });
		controller.pause();
		engine.runs[1]?.progress(2, 4);
		expect(controller.getStatus().phase).toBe("paused");
		expect(controller.getStatus().message).toBe("Sync paused");
	});

	it("survives a status listener that throws", async () => {
		const timers = new FakeTimers();
		const engine = new FakeEngine(timers);
		const controller = new SyncController({
			engine: engine as unknown as SyncEngine,
			state: {} as StateStore,
			logger: silentLogger,
			getConfig: () => ({}) as EngineConfig,
			isAutoSync: () => true,
			pollIntervalMs: () => 30_000,
			isLoggedIn: () => true,
			onStatus: () => {
				throw new Error("render failed");
			},
			timers,
			now: () => timers.now,
			random: () => 0.5,
		});
		controller.start();
		await timers.advance(1_500 + 30_000);
		expect(engine.runs).toHaveLength(2);
	});
});
