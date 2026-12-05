import { OAUTH_CLIENT_REASON, SCOPE_REASON, SyncError, isCancelled, toSyncError } from "../net/errors";
import { backoffDelay } from "../util/async";
import type { Logger } from "../util/logger";
import type { StateStore } from "./StateStore";
import { deletionKey, type CycleResult, type DeletionAction, type EngineConfig, type FileProblem, type SyncEngine } from "./SyncEngine";
import type { ActionType, ConflictRecord, PlanWarning } from "./types";

export type SyncPhase =
	/** No refresh token. */
	| "logged-out"
	/** Remote vault folder missing: the user must create it. */
	| "needs-setup"
	| "idle"
	| "syncing"
	| "paused"
	| "offline"
	/** Refresh token rejected. */
	| "auth-error"
	/** Last cycle failed for another reason; retrying with backoff. */
	| "error"
	/** Sync cannot start until the user removes the cause (another sync plugin is enabled). */
	| "blocked";

export interface ActivityEntry {
	at: number;
	counts?: Partial<Record<ActionType, number>>;
	conflicts?: number;
	error?: string;
}

export interface SyncStatus {
	phase: SyncPhase;
	message: string;
	/**
	 * The `SyncError.reason` behind the phases `auth-error`, `needs-setup` and
	 * `error` (for example "remote-vault-missing", "confirm-join",
	 * "oauth-client", SCOPE_REASON), so the UI can offer the matching action;
	 * null in every other phase.
	 */
	reason: string | null;
	/** Facts that go with `reason` (folder name, file count…), from `SyncError.details`; null otherwise. */
	details: Readonly<Record<string, string | number>> | null;
	lastSyncAt: number | null;
	nextSyncAt: number | null;
	progress: { done: number; total: number } | null;
	heldDeletions: readonly DeletionAction[];
	holdReason: CycleResult["holdReason"];
	problems: readonly FileProblem[];
	/** Notable warnings of the last full cycle (unsafe names, collisions, unsyncable items). */
	warnings: readonly PlanWarning[];
	tooLarge: readonly string[];
	/**
	 * Conflict copies made recently, until dismissed. `kind` tells which
	 * version the copy holds (this device's, or another device's recovered
	 * from Drive's history; see ConflictKind).
	 */
	conflicts: readonly (ConflictRecord & { at: number })[];
	/** Recent cycles that did something, newest first. */
	activity: readonly ActivityEntry[];
}

/** Whether the status needs the user (badge on the indicator). */
export function needsAttention(status: SyncStatus): boolean {
	return (
		status.phase === "auth-error" ||
		status.phase === "needs-setup" ||
		status.phase === "blocked" ||
		// A broken OAuth client in the build: only an update fixes it, and the panel lists it
		// under "Needs your attention" (with Copy debug log for the report), so the badge says so too.
		(status.phase === "error" && status.reason === OAUTH_CLIENT_REASON) ||
		status.heldDeletions.length > 0 ||
		status.problems.some((p) => p.kind === "loop" || p.count >= 3) ||
		status.conflicts.length > 0
	);
}

/**
 * Why a cycle is wanted.
 * - `manual`: Sync now or Resume. The only reason that runs while paused; skips every backoff.
 * - `settings`: a user decision (settings, sign-in, deletion review, Retry, end of an exclusive task).
 *   Runs even with automatic sync off, but not while paused.
 * - everything else is automatic: dropped while paused, with automatic sync off, while waiting
 *   for the user (signed out, sign-in needed, setup needed) and never earlier than the error backoff.
 */
export type SyncReason = "startup" | "local" | "poll" | "manual" | "online" | "visible" | "open" | "follow-up" | "settings";

/** What started a cycle: a request, or the error backoff running out. */
type CycleReason = SyncReason | "retry";

/**
 * How a cycle ended. `stopped`: it gave up because this controller asked it
 * to (pause, stop, sign-out, an exclusive task), with the error that brought
 * it down (an abandoned request, retries cut short): no failure.
 */
type Outcome =
	| { kind: "ok"; result: CycleResult }
	| { kind: "error"; error: SyncError }
	| { kind: "stopped"; error: SyncError }
	| { kind: "signed-out" };

/** Errors a cycle ends with when it is asked to stop: requests given up on, retries cut short. */
const STOP_KINDS = new Set<SyncError["kind"]>(["network", "timeout", "server", "rate-limit"]);

export interface Timers {
	setTimeout(fn: () => void, ms: number): number;
	clearTimeout(id: number): void;
}

export interface ControllerDeps {
	engine: SyncEngine;
	state: StateStore;
	logger: Logger;
	getConfig: () => EngineConfig;
	isAutoSync: () => boolean;
	pollIntervalMs: () => number;
	isLoggedIn: () => boolean;
	onStatus: (status: SyncStatus) => void;
	timers: Timers;
	now?: () => number;
	random?: () => number;
}

/** Wait for a pause in typing… */
const LOCAL_DEBOUNCE_MS = 3_000;
/** …but push continuous edits at least this often. */
const LOCAL_MAX_WAIT_MS = 30_000;
/** First follow-up delay; doubles while follow-ups achieve nothing, up to the poll interval. */
const FOLLOW_UP_DELAY_MS = 1_000;
/** Typing a number in the settings saves on every key: one cycle for the burst. */
const SETTINGS_DELAY_MS = 1_000;
/** Let Obsidian finish starting up before the first cycle. */
const STARTUP_DELAY_MS = 1_500;
/** With Drive full, cycles (downloads, deletions) still run at least this often apart. */
const QUOTA_RETRY_MS = 60_000;

interface Backoff {
	baseMs: number;
	maxMs: number;
}

/**
 * Pause after a failed cycle (SLA §3), by kind of failure: `baseMs` after the
 * first failure, doubling per failed cycle up to `maxMs`, with jitter. Quota,
 * Retry-After and setup problems add their own rules in `recordError`.
 */
const RETRY = {
	/** Network and timeout. */
	offline: { baseMs: 5_000, maxMs: 5 * 60_000 },
	/** Rejected sign-in: only the user can fix it, this is the safety net if it was misjudged. */
	auth: { baseMs: 15 * 60_000, maxMs: 60 * 60_000 },
	/** Never sooner than the server's Retry-After either. */
	rateLimit: { baseMs: 30_000, maxMs: 10 * 60_000 },
	/** 5xx and anything else. */
	other: { baseMs: 10_000, maxMs: 10 * 60_000 },
} as const satisfies Record<string, Backoff>;
/** A setup problem (missing folder, a join to approve, a broken OAuth client) is tried again this often. */
const CONFIG_RETRY_MS = 5 * 60_000;
/**
 * After a 5xx, a local edit waits only this long after the failure (and its
 * usual debounce), however far the backoff has grown. A lone 5xx is often one
 * file's own problem, and only a cycle in which another request reaches Drive
 * can charge it to that file (PLAN A23); until then it would hold every edit
 * back for up to 10 minutes. Polls and the other triggers keep the backoff.
 */
const SERVER_LOCAL_RETRY_MS = RETRY.other.baseMs;
const OAUTH_CLIENT_MESSAGE = "This Synx build cannot sign in to Google (OAuth client problem). Update Synx or report it.";
/** Phases whose status carries the reason (and details) of the failure behind them. */
const REASON_PHASES = new Set<SyncPhase>(["auth-error", "needs-setup", "error"]);
const MAX_ACTIVITY = 20;
const MAX_CONFLICTS = 50;
const NOTABLE_WARNINGS = new Set<PlanWarning["type"]>(["unsafe-remote-name", "case-collision", "unsyncable-remote", "rename-target-taken"]);
/** Requests remembered while a cycle or an exclusive task runs, replayed in this order afterwards. */
const REPLAY_ORDER: readonly SyncReason[] = ["manual", "settings", "online", "visible", "open", "local"];
const REPLAYED = new Set<SyncReason>(REPLAY_ORDER);
/** Phases where only the user can fix the cause: automatic triggers would only repeat the failure. */
const WAITING_FOR_USER = new Set<SyncPhase>(["logged-out", "auth-error", "needs-setup", "blocked"]);

/**
 * Decides *when* to sync. One cycle at a time; requests during a cycle (or an
 * exclusive task) are remembered and replayed afterwards (no lost wake-ups, no
 * overlap). Errors back off and recover on their own, and nothing automatic
 * cuts a backoff or Retry-After short: only Sync now, coming back online after
 * being offline, and (while offline) returning to the app retry early, and
 * after a 5xx a local edit waits only SERVER_LOCAL_RETRY_MS.
 * Follow-up cycles back off while they achieve nothing. Nothing ever requires
 * reloading the plugin. Never shows notifications: everything lands in the
 * status, which the indicator and the sync panel render.
 */
export class SyncController {
	private status: SyncStatus = {
		phase: "idle",
		message: "",
		reason: null,
		details: null,
		lastSyncAt: null,
		nextSyncAt: null,
		progress: null,
		heldDeletions: [],
		holdReason: null,
		problems: [],
		warnings: [],
		tooLarge: [],
		conflicts: [],
		activity: [],
	};
	private running: Promise<void> | null = null;
	/** Nothing is scheduled or started: before `start()`, while blocked, after `stop()`. */
	private stopped = true;
	/**
	 * `stop()` was called. Final: `start()` does nothing afterwards, so a startup
	 * that resumes after the plugin unloaded cannot bring a dead instance back
	 * to life next to its successor. Exclusive tasks not started yet are refused.
	 */
	private shutDown = false;
	private paused = false;
	/** Exclusive tasks queued or running; no cycle starts while this is above 0. */
	private exclusive = 0;
	/** Settles (never rejects) when the last queued exclusive task has settled. */
	private exclusiveTail: Promise<void> = Promise.resolve();
	/** Requests that arrived while a cycle or an exclusive task ran. */
	private readonly pending = new Set<SyncReason>();
	private timer: number | null = null;
	private dueAt = Infinity;
	private timerReason: CycleReason = "poll";
	/** The pending timer is a local-edit debounce, which later edits may push back. */
	private timerIsDebounce = false;
	private firstLocalAt: number | null = null;
	/** Consecutive failed cycles; drives the error backoff. */
	private errorStreak = 0;
	/** After a failure, automatic triggers wait until then (backoff, Retry-After). */
	private retryAt = 0;
	/** The same for local edits: earlier than `retryAt` after a 5xx (SERVER_LOCAL_RETRY_MS). */
	private localRetryAt = 0;
	/** Consecutive follow-up cycles that executed nothing; drives the follow-up backoff. */
	private followUpStreak = 0;
	/** When the running (or last) cycle started. */
	private cycleStartedAt = 0;
	/**
	 * This controller asked the running cycle to stop: an error it ends with
	 * then comes from giving up (an abandoned transfer, retries cut short),
	 * not from Drive or the network, and is not shown as a failure.
	 */
	private stopAsked = false;
	/**
	 * The cycle scheduled for the listing confirmation (see `scheduleAfterSuccess`)
	 * is due at this time; null until a chain needs one.
	 */
	private confirmAt: number | null = null;
	/** `syncNow()` callers, waiting for the next cycle to start and finish. */
	private waiters: ((ok: boolean) => void)[] = [];
	/** Deletions the user decided on while the current cycle ran: its result must not show them as held again. */
	private readonly decidedDuringRun = new Set<string>();
	private readonly now: () => number;
	private readonly random: () => number;

	constructor(private readonly deps: ControllerDeps) {
		this.now = deps.now ?? Date.now;
		this.random = deps.random ?? Math.random;
	}

	getStatus(): SyncStatus {
		return this.status;
	}

	isRunning(): boolean {
		return this.running !== null;
	}

	isPaused(): boolean {
		return this.paused;
	}

	/**
	 * Shows why sync cannot start. Only valid before `start()`: a stopped
	 * controller ignores every request, so nothing runs until `start()`.
	 * Exclusive tasks (import, folder creation) still run while blocked.
	 */
	block(message: string): void {
		if (!this.stopped || this.shutDown) return;
		this.setStatus({ phase: "blocked", message, progress: null, nextSyncAt: null });
	}

	/** Starts scheduling. Does nothing after `stop()`, which is final. */
	start(): void {
		if (this.shutDown) return;
		this.stopped = false;
		if (this.paused) this.setStatus({ phase: "paused", message: "Sync paused", nextSyncAt: null });
		else if (!this.deps.isLoggedIn()) this.setStatus({ phase: "logged-out", message: "Not signed in", nextSyncAt: null });
		else this.setStatus({ phase: "idle", message: "Starting…" });
		this.request("startup");
	}

	/**
	 * Stops scheduling for good, asks a running cycle to stop between actions,
	 * refuses exclusive tasks that have not started, and resolves once the
	 * running cycle and the running exclusive task have finished (so state can
	 * be disposed safely afterwards). Afterwards `start()` and every request are
	 * ignored.
	 */
	async stop(): Promise<void> {
		this.stopped = true;
		this.shutDown = true;
		// Unconditionally: an exclusive task may be using the engine's Drive client right now.
		this.deps.engine.requestStop();
		if (this.running) this.stopAsked = true;
		this.clearTimer();
		this.pending.clear();
		await this.running;
		await this.exclusiveTail;
		this.resolveWaiters(this.waiters.splice(0), false);
	}

	/** Nothing runs until `resume()`, except an explicit Sync now. */
	pause(): void {
		if (this.paused || this.status.phase === "blocked") return;
		this.paused = true;
		// The cycle stops now, giving up on requests in flight (they are locked until they
		// settle, see SyncEngine); only stop a running one, because the flag would also cut
		// the retries of a later exclusive task.
		this.stopRunningCycle();
		this.clearTimer();
		this.setStatus({ phase: "paused", message: "Sync paused", progress: null, nextSyncAt: null });
	}

	resume(): void {
		if (!this.paused) return;
		this.paused = false;
		// Not started or blocked: `start()` decides the phase.
		if (this.stopped) return;
		this.setStatus(this.running ? { phase: "syncing", message: "Syncing…" } : { phase: "idle", message: "" });
		this.request("manual");
	}

	/** Runs a cycle as soon as possible and resolves when one that started after this call has finished. */
	syncNow(): Promise<boolean> {
		if (this.stopped) return Promise.resolve(false);
		const done = new Promise<boolean>((resolve) => this.waiters.push(resolve));
		this.request("manual");
		return done;
	}

	/**
	 * Runs `task` while no cycle runs and none starts (state resets, folder
	 * creation, imports). Tasks run one after another, in call order; `stop()`
	 * waits for the running one. Not reentrant: a task must not call this.
	 * Afterwards a cycle follows (unless paused), since the task changed state or files.
	 */
	async runExclusive<T>(task: () => Promise<T>): Promise<T> {
		if (this.shutDown) throw new SyncError("local", "Sync has stopped");
		this.exclusive++;
		this.stopRunningCycle();
		this.clearTimer();
		const turn = this.exclusiveTail.then(async () => {
			while (this.running) await this.running;
			if (this.shutDown) throw new SyncError("local", "Sync has stopped");
			return task();
		});
		this.exclusiveTail = turn.then(
			() => undefined,
			() => undefined,
		);
		try {
			return await turn;
		} finally {
			this.exclusive--;
			if (this.exclusive === 0) this.afterExclusive();
		}
	}

	// ------------------------------------------------------------------ local events

	/** A file was created or modified locally. */
	noteLocalChange(): void {
		this.deps.engine.markLocalDirty();
		this.request("local");
	}

	noteLocalDelete(path: string): void {
		this.deps.engine.noteLocalDelete(path);
		this.request("local");
	}

	/** Local rename: move base entries right away so the rename survives restarts and offline periods. */
	noteLocalRename(oldPath: string, newPath: string, isFolder: boolean): void {
		this.deps.state.noteRename(oldPath, newPath, isFolder);
		this.deps.engine.markLocalDirty();
		this.request("local");
	}

	// ------------------------------------------------------------------ user decisions

	/**
	 * Approves the held deletions the user reviewed. Only those still held are
	 * approved; deletions held after the review was opened stay held.
	 */
	approveHeldDeletions(reviewed: readonly DeletionAction[]): void {
		const chosen = this.takeHeld(reviewed);
		if (!chosen.length) return;
		this.deps.engine.approveDeletions(chosen);
		this.request("settings");
	}

	/** Restores the reviewed held deletions (same matching as `approveHeldDeletions`). */
	restoreHeldDeletions(reviewed: readonly DeletionAction[]): void {
		const chosen = this.takeHeld(reviewed);
		if (!chosen.length) return;
		this.deps.engine.restoreDeletions(chosen);
		this.request("settings");
	}

	retryProblems(path?: string): void {
		this.deps.engine.clearProblems(path);
		// The cycle that follows must scan and plan the path. A cycle running right now may
		// end by deciding that nothing is pending (the path was still frozen when it planned),
		// and the replayed request would then take the idle fast path and drop the retry.
		// Only the start of a non-idle cycle clears the dirty flag, so this survives it.
		this.deps.engine.markLocalDirty();
		this.setStatus(this.withIdleMessage({ problems: this.deps.engine.problems() }));
		this.request("settings");
	}

	dismissConflict(copy?: string): void {
		this.setStatus({ conflicts: copy === undefined ? [] : this.status.conflicts.filter((c) => c.copy !== copy) });
	}

	/** Settings that affect scheduling or scope changed, or the user signed in or out. */
	settingsChanged(): void {
		if (this.stopped) return;
		if (!this.deps.isLoggedIn()) {
			// Signed out: nothing can sync until the next sign-in, which starts afresh.
			this.stopRunningCycle();
			this.clearTimer();
			this.clearBackoff();
			if (!this.paused) this.setStatus({ phase: "logged-out", message: "Not signed in", progress: null });
			return;
		}
		this.request("settings");
	}

	// ------------------------------------------------------------------ scheduling

	request(reason: SyncReason): void {
		// Before start(), while blocked, and for good after stop().
		if (this.stopped) return;
		if (this.running || this.exclusive > 0) {
			// Replayed when the cycle or task ends. Follow-ups and polls are decided then anyway.
			if (REPLAYED.has(reason)) this.pending.add(reason);
			return;
		}
		if (!this.admits(reason)) return;
		const now = this.now();
		switch (reason) {
			case "manual":
				// The user asked: a fresh start for every backoff.
				this.clearBackoff();
				this.followUpStreak = 0;
				this.schedule(now, reason);
				return;
			case "settings":
				this.followUpStreak = 0;
				// Waiting for the user: this may be the fix (sign-in, folder name). Otherwise the backoff holds.
				this.schedule(Math.max(now + SETTINGS_DELAY_MS, this.waitingForUser() ? 0 : this.retryAt), reason);
				return;
			case "online":
				// Admitted only while offline: the condition behind the backoff is gone.
				this.clearBackoff();
				this.schedule(now, reason);
				return;
			case "visible":
				// Back in the app: check now. Offline retries right away (SLA §3); other failures keep their backoff.
				this.schedule(this.status.phase === "offline" ? now : Math.max(now, this.retryAt), reason);
				return;
			case "local":
				// The follow-up backoff stays: an edit made while a deferral persists (typing in
				// the very file whose download waits) must not bring back a cycle every second.
				// The cycle after the edit resets it if it achieves something (an upload).
				this.scheduleLocal(now);
				return;
			case "startup":
				this.schedule(Math.max(now + STARTUP_DELAY_MS, this.retryAt), reason);
				return;
			case "follow-up":
				this.schedule(Math.max(now + this.followUpDelay(), this.retryAt), reason);
				return;
			case "open":
			case "poll":
				this.schedule(Math.max(now, this.retryAt), reason);
				return;
		}
	}

	/** Whether `reason` may lead to a cycle at all right now (not counting timing). */
	private admits(reason: SyncReason): boolean {
		if (reason === "manual") return true;
		if (this.paused) return false;
		if (reason === "settings") return true;
		// Automatic triggers from here on.
		if (!this.deps.isLoggedIn() || this.waitingForUser()) return false;
		// Retries the sync that failed for lack of network, also with automatic sync off.
		if (reason === "online") return this.status.phase === "offline";
		// With automatic sync off only the user starts syncs (plus the one at startup).
		return this.deps.isAutoSync() || reason === "startup";
	}

	private waitingForUser(): boolean {
		return WAITING_FOR_USER.has(this.status.phase);
	}

	private scheduleLocal(now: number): void {
		// Debounce: wait for a quiet moment, but never longer than LOCAL_MAX_WAIT_MS…
		this.firstLocalAt ??= now;
		const debounced = Math.min(now + LOCAL_DEBOUNCE_MS, this.firstLocalAt + LOCAL_MAX_WAIT_MS);
		// …and never earlier than the error backoff: local edits do not hammer a failing server.
		const due = Math.max(debounced, this.localRetryAt);
		// A request due by then (Sync now, settings, a poll, the error retry…) takes the edit
		// along. A bare follow-up does not: it waits for the pause in typing like the edit.
		// Otherwise every autosave would ride on the 1 s follow-up of the cycle before it, and
		// typing would mean a cycle (and an upload of the note) every couple of seconds.
		if (this.timer !== null && !this.timerIsDebounce && this.dueAt <= due && this.timerReason !== "follow-up") {
			this.timerReason = mergeReason(this.timerReason, "local");
			return;
		}
		this.setTimer(due, "local", true);
	}

	/** Schedules a cycle at `at` unless one is already due earlier. */
	private schedule(at: number, reason: CycleReason): void {
		if (this.timer !== null && this.dueAt <= at) {
			this.timerReason = mergeReason(this.timerReason, reason);
			// It now also serves a request that must not be pushed back by later edits.
			this.timerIsDebounce = false;
			return;
		}
		this.setTimer(at, reason, false);
	}

	private setTimer(at: number, reason: CycleReason, debounce: boolean): void {
		// An edit that only pushes the debounce back (every autosave while typing) changes
		// nothing anyone sees: the panel still says "next check in 3 s". Listeners are not
		// told, or the panel would be rebuilt every couple of seconds while the user types;
		// getStatus() still has the exact time.
		const pushedBack = debounce && this.timer !== null && this.timerIsDebounce && at >= this.dueAt;
		if (this.timer !== null) this.deps.timers.clearTimeout(this.timer);
		this.dueAt = at;
		this.timerReason = reason;
		this.timerIsDebounce = debounce;
		this.timer = this.deps.timers.setTimeout(() => this.fire(), Math.max(0, at - this.now()));
		if (this.status.nextSyncAt !== at) this.setStatus({ nextSyncAt: at }, !pushedBack);
	}

	private clearTimer(): void {
		if (this.timer !== null) this.deps.timers.clearTimeout(this.timer);
		this.timer = null;
		this.dueAt = Infinity;
		this.timerIsDebounce = false;
		if (this.status.nextSyncAt !== null) this.setStatus({ nextSyncAt: null });
	}

	private fire(): void {
		const reason = this.timerReason;
		this.timer = null;
		this.dueAt = Infinity;
		this.timerIsDebounce = false;
		// Gates that may have closed since the timer was set (they also clear it; this is the safety net).
		if (this.stopped || this.exclusive > 0 || (this.paused && reason !== "manual")) return;
		if (this.running) {
			if (reason !== "retry" && REPLAYED.has(reason)) this.pending.add(reason);
			return;
		}
		this.startCycle(reason);
	}

	/** Asks the running cycle, if any, to stop (see `stopAsked`). */
	private stopRunningCycle(): void {
		if (!this.running) return;
		this.stopAsked = true;
		this.deps.engine.requestStop();
	}

	private startCycle(reason: CycleReason): void {
		const waiters = this.waiters.splice(0);
		this.stopAsked = false;
		this.decidedDuringRun.clear();
		this.firstLocalAt = null;
		this.cycleStartedAt = this.now();
		this.running = this.cycle().then((outcome) => {
			this.running = null;
			try {
				this.finish(reason, outcome, waiters);
			} catch (error) {
				this.deps.logger.error("Scheduling the next sync failed", error);
			}
		});
	}

	/** Runs one engine cycle. Never rejects. */
	private async cycle(): Promise<Outcome> {
		if (!this.deps.isLoggedIn()) return { kind: "signed-out" };
		this.setStatus({ phase: "syncing", message: "Syncing…", progress: null, nextSyncAt: null });
		try {
			const result = await this.deps.engine.runCycle(this.deps.getConfig(), (done, total) => {
				// Paused or signed out meanwhile: the indicator shows that, not the tail of this cycle.
				if (this.status.phase === "syncing") this.setStatus({ progress: { done, total }, message: `Syncing ${done}/${total}` });
			});
			return { kind: "ok", result };
		} catch (thrown) {
			const error = toSyncError(thrown);
			if (this.stopAsked && (isCancelled(error) || STOP_KINDS.has(error.kind))) return { kind: "stopped", error };
			return { kind: "error", error };
		}
	}

	private finish(reason: CycleReason, outcome: Outcome, waiters: readonly ((ok: boolean) => void)[]): void {
		const now = this.now();
		let retry = false;
		if (outcome.kind === "ok") {
			this.clearBackoff();
			this.recordResult(outcome.result, now);
		} else if (outcome.kind === "error") {
			retry = this.recordError(outcome.error, now);
		} else if (outcome.kind === "stopped") {
			this.recordStopped(outcome.error);
		} else {
			this.setStatus({ ...this.resting("logged-out", "Not signed in"), progress: null });
		}
		this.resolveWaiters(waiters, outcome.kind === "ok");

		// Stopping: nothing more. Exclusive task waiting: it replays the pending requests when it ends.
		if (this.stopped || this.exclusive > 0) return;
		if (this.paused) {
			// Only an explicit Sync now runs while paused.
			const manual = this.pending.has("manual");
			this.pending.clear();
			if (manual) this.request("manual");
			return;
		}
		if (this.deps.isLoggedIn()) {
			if (outcome.kind === "ok") this.scheduleAfterSuccess(reason, outcome.result, now);
			else if (retry) this.schedule(this.retryAt, "retry");
			// Stopped, and nothing that asked for it holds any more (resumed meanwhile): finish
			// the work it left, no sooner than a backoff that was running before.
			else if (outcome.kind === "stopped") this.schedule(Math.max(now + FOLLOW_UP_DELAY_MS, this.retryAt), "follow-up");
		}
		this.replayPending();
	}

	/**
	 * A cycle this controller asked to stop ended with the error of giving up.
	 * Not a failure: no backoff, no "Offline" or "last attempt failed", no
	 * activity entry. The status says what the user did (paused, signed out)
	 * or that the sync was interrupted; Last sync stays the last complete one.
	 */
	private recordStopped(error: SyncError): void {
		this.deps.logger.info(`Sync cycle stopped as asked (${error.kind}: ${error.message})`);
		this.setStatus({
			...this.resting("idle", "Sync interrupted"),
			progress: null,
			problems: this.deps.engine.problems(),
		});
	}

	private scheduleAfterSuccess(reason: CycleReason, result: CycleResult, now: number): void {
		const autoSync = this.deps.isAutoSync();
		const productive = madeProgress(result);
		if (productive) this.followUpStreak = 0;
		// Deletions wait for a Drive listing that confirms the first one of the session, which
		// only a listing started CONFIRM_LISTING_MS after it can do; the engine says when. One
		// cycle then finishes them, with automatic sync off too and whatever the follow-up
		// backoff: otherwise they would stay undone while the status says "Synced". Once per
		// chain started by a request (startup, Sync now, an edit…): if even that cycle could not
		// confirm the listing (a new blind spot every time), the usual follow-ups and polls go on,
		// instead of a full listing every 20 s.
		if (reason !== "follow-up" && reason !== "poll" && reason !== "retry") this.confirmAt = null;
		if (result.confirmDueAt !== null && (this.confirmAt === null || this.cycleStartedAt < this.confirmAt)) {
			this.confirmAt = Math.max(now + FOLLOW_UP_DELAY_MS, result.confirmDueAt);
			this.schedule(this.confirmAt, "follow-up");
		}
		if (result.followUp) {
			// A follow-up that achieved nothing waits twice as long next time: a deferral that
			// persists (evicted file, occupied rename target) must not mean a cycle every second.
			if (!productive && reason === "follow-up") this.followUpStreak++;
			// With automatic sync off, follow-ups only finish what the user started: one that
			// achieves nothing ends the chain (the confirmation cycle above is not part of it).
			if (autoSync || this.followUpStreak === 0) {
				this.schedule(now + this.followUpDelay(), "follow-up");
				return;
			}
		}
		if (autoSync) {
			// ±10 % jitter so devices do not poll in lockstep.
			const interval = this.deps.pollIntervalMs() * (0.9 + 0.2 * this.random());
			this.schedule(now + interval, "poll");
		}
	}

	private followUpDelay(): number {
		const cap = Math.max(FOLLOW_UP_DELAY_MS, this.deps.pollIntervalMs());
		return Math.min(FOLLOW_UP_DELAY_MS * 2 ** Math.min(this.followUpStreak, 30), cap);
	}

	private afterExclusive(): void {
		if (this.stopped) {
			this.pending.clear();
			return;
		}
		// The task changed state or files: sync soon (a user decision, so not while paused).
		this.pending.add("settings");
		this.replayPending();
	}

	private replayPending(): void {
		if (!this.pending.size) return;
		const reasons = REPLAY_ORDER.filter((reason) => this.pending.has(reason));
		this.pending.clear();
		for (const reason of reasons) this.request(reason);
	}

	/** Moves the reviewed deletions that are still held out of the status and returns them. */
	private takeHeld(reviewed: readonly DeletionAction[]): DeletionAction[] {
		const keys = new Set(reviewed.map(deletionKey));
		const chosen: DeletionAction[] = [];
		const rest: DeletionAction[] = [];
		for (const action of this.status.heldDeletions) (keys.has(deletionKey(action)) ? chosen : rest).push(action);
		if (!chosen.length) return chosen;
		if (this.running) for (const action of chosen) this.decidedDuringRun.add(deletionKey(action));
		this.setStatus(this.withIdleMessage({ heldDeletions: rest, holdReason: rest.length ? this.status.holdReason : null }));
		return chosen;
	}

	/** Adds the matching idle message to a patch of held deletions or problems, when the idle message shows them. */
	private withIdleMessage(patch: Partial<SyncStatus>): Partial<SyncStatus> {
		if (this.status.phase !== "idle" || this.status.lastSyncAt === null) return patch;
		const held = patch.heldDeletions ?? this.status.heldDeletions;
		const problems = patch.problems ?? this.status.problems;
		return { ...patch, message: idleMessage(held.length, problems) };
	}

	private clearBackoff(): void {
		this.errorStreak = 0;
		this.retryAt = 0;
		this.localRetryAt = 0;
	}

	/** The phase and message to show after a cycle: paused and signed out win over its outcome. */
	private resting(phase: SyncPhase, message: string): Pick<SyncStatus, "phase" | "message"> {
		if (this.paused) return { phase: "paused", message: phase === "idle" || phase === "logged-out" ? "Sync paused" : `Sync paused (last attempt failed: ${message})` };
		if (!this.deps.isLoggedIn()) return { phase: "logged-out", message: "Not signed in" };
		return { phase, message };
	}

	private recordResult(result: CycleResult, now: number): void {
		const { engine } = this.deps;
		if (result.joinPending) {
			// Nothing was synced: the first link waits for a listing that tells whether the
			// folder holds files (the cycle at `confirmDueAt`). Not "Synced", no Last sync.
			this.setStatus({ ...this.resting("idle", "Checking the folder on Google Drive…"), progress: null });
			return;
		}
		const decided = this.decidedDuringRun;
		const held = decided.size ? result.heldDeletions.filter((a) => !decided.has(deletionKey(a))) : result.heldDeletions;
		const problems = engine.problems();
		const patch: Partial<SyncStatus> = {
			...this.resting("idle", idleMessage(held.length, problems)),
			progress: null,
			lastSyncAt: now,
			heldDeletions: held,
			holdReason: held.length ? result.holdReason : null,
			problems,
		};
		if (!result.idle) {
			patch.warnings = result.warnings.filter((w) => NOTABLE_WARNINGS.has(w.type));
			patch.tooLarge = result.tooLarge;
			if (result.conflicts.length) {
				const added = result.conflicts.map((c) => ({ ...c, at: now }));
				const known = new Set(added.map((c) => c.copy));
				patch.conflicts = [...added, ...this.status.conflicts.filter((c) => !known.has(c.copy))].slice(0, MAX_CONFLICTS);
			}
			if (madeProgress(result)) {
				patch.activity = [{ at: now, counts: result.counts, conflicts: result.conflicts.length }, ...this.status.activity].slice(0, MAX_ACTIVITY);
			}
		}
		this.setStatus(patch);
	}

	/** Records a failed cycle and sets `retryAt`. Returns whether to retry automatically. */
	private recordError(error: SyncError, now: number): boolean {
		this.deps.logger.warn(`Sync cycle failed (${error.kind}): ${error.message}`);
		if (!this.deps.isLoggedIn()) {
			// Signed out during the cycle: the failure is a consequence of that, not a problem.
			this.clearBackoff();
			this.setStatus({ ...this.resting("logged-out", "Not signed in"), progress: null });
			return false;
		}
		this.errorStreak++;
		const streak = this.errorStreak;
		// With automatic sync off nothing retries on its own; while paused the retry waits for resume.
		const retrying = this.deps.isAutoSync() && !this.paused;
		const backoff = ({ baseMs, maxMs }: Backoff): number => backoffDelay(streak - 1, baseMs, maxMs, this.random);
		let phase: SyncPhase = "error";
		let message: string;
		let delay: number;
		switch (error.kind) {
			case "network":
			case "timeout":
				phase = "offline";
				message = retrying ? "Offline – will retry" : "Offline";
				delay = backoff(RETRY.offline);
				break;
			case "auth":
				phase = "auth-error";
				message = authMessage(error);
				delay = backoff(RETRY.auth);
				break;
			case "config":
				if (error.reason === OAUTH_CLIENT_REASON) {
					// The build's sign-in client is missing or refused: no folder, setting or new
					// sign-in fixes that, so this is no setup step for the user (and no "Create the
					// folder" offer), only an update of Synx can.
					message = OAUTH_CLIENT_MESSAGE;
				} else {
					// A missing vault folder, a join of an existing folder to approve: the user decides.
					phase = "needs-setup";
					message = error.message;
				}
				delay = CONFIG_RETRY_MS;
				break;
			case "quota":
				message = "Google Drive storage is full";
				// Uploads stop, downloads and deletions go on (SLA §3): the executor already skips
				// the uploads after the first refusal, so a cycle costs one refused request. Keep
				// polling at the usual pace (at least a minute) instead of a long backoff, which
				// would also hold back other devices' changes.
				delay = Math.max(QUOTA_RETRY_MS, this.deps.pollIntervalMs());
				break;
			case "rate-limit":
				message = retrying ? "Google Drive asked to slow down – waiting" : "Google Drive asked to slow down";
				// Never sooner than the server asked for.
				delay = Math.max(error.retryAfterMs ?? 0, backoff(RETRY.rateLimit));
				break;
			default:
				message = error.message;
				delay = backoff(RETRY.other);
		}
		this.retryAt = now + delay;
		this.localRetryAt = error.kind === "server" ? Math.min(this.retryAt, now + SERVER_LOCAL_RETRY_MS) : this.retryAt;
		const activity = streak === 1 ? [{ at: now, error: message }, ...this.status.activity].slice(0, MAX_ACTIVITY) : this.status.activity;
		const shown = this.resting(phase, message);
		// The reason lets the UI offer the fitting action (sign in again, create the folder,
		// approve the join); paused or signed out, the failure is not what the status is about.
		const withReason = REASON_PHASES.has(shown.phase);
		this.setStatus({
			...shown,
			reason: withReason ? (error.reason ?? null) : null,
			details: withReason ? (error.details ?? null) : null,
			progress: null,
			activity,
			problems: this.deps.engine.problems(),
		});
		return retrying;
	}

	private resolveWaiters(waiters: readonly ((ok: boolean) => void)[], ok: boolean): void {
		for (const waiter of waiters) waiter(ok);
	}

	/**
	 * Applies `patch` and tells the listener, unless nothing changed or
	 * `notify` is false (a change nobody can see). The status object is
	 * replaced, never mutated: listeners may keep the previous one to compare.
	 */
	private setStatus(patch: Partial<SyncStatus>, notify = true): void {
		const next: SyncStatus = { ...this.status, ...patch };
		// A new phase drops the reason of an earlier failure unless the patch brings its own.
		if (patch.phase !== undefined && patch.reason === undefined) {
			next.reason = null;
			next.details = null;
		}
		const previous = this.status;
		if ((Object.keys(next) as (keyof SyncStatus)[]).every((key) => sameValue(next[key], previous[key]))) return;
		this.status = next;
		if (!notify) return;
		try {
			this.deps.onStatus(next);
		} catch (error) {
			// A failing listener (UI) must not break scheduling.
			this.deps.logger.error("Sync status listener failed", error);
		}
	}
}

/** Same value, or lists with the same items (a rebuilt list that did not change shows nothing new). */
function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
	return a.every((item, i) => item === b[i]);
}

/** The reason a merged timer runs under: Sync now dominates; a shared follow-up is no longer a bare follow-up. */
function mergeReason(existing: CycleReason, incoming: CycleReason): CycleReason {
	if (existing === "manual" || incoming === "manual") return "manual";
	if (existing === "follow-up") return incoming;
	return existing;
}

/**
 * Whether the cycle executed anything (C7: what resets the follow-up backoff
 * and earns a row in Recent activity). Adopting only records base entries
 * (often just a fresh mtime after a racy write), so it is no progress, as the
 * engine also counts it.
 */
function madeProgress(result: CycleResult): boolean {
	return result.conflicts.length > 0 || Object.entries(result.counts).some(([type, n]) => type !== "adopt" && (n ?? 0) > 0);
}

function reviewMessage(count: number): string {
	return count === 1 ? "1 deletion needs review" : `${count} deletions need review`;
}

/**
 * The message after a successful cycle. Files that failed (or wait for a lock
 * or a loop quarantine) are said right away, not only once they reach the
 * attention threshold: "Synced" alone would hide that they are not.
 */
function idleMessage(held: number, problems: readonly FileProblem[]): string {
	if (held) return reviewMessage(held);
	const files = new Set(problems.map((p) => p.path)).size;
	if (files) return `Synced, ${files} ${files === 1 ? "file" : "files"} not synced`;
	return "Synced";
}

function authMessage(error: SyncError): string {
	// parseGoogleError reports every missing-scope 403 under this one reason.
	if (error.reason === SCOPE_REASON) {
		return "Google Drive access was not granted. Sign in again and allow access to Drive files.";
	}
	return "Sign-in expired or was revoked. Sign in again.";
}
