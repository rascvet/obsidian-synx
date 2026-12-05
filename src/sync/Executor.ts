import type { DriveClient, DriveFile, DriveRevision } from "../drive/DriveClient";
import { mimeTypeFor } from "../drive/mime";
import { SyncError, errorMessage, isSyncError, toSyncError } from "../net/errors";
import { mapPool } from "../util/async";
import type { Logger } from "../util/logger";
import { EMPTY_MD5, md5HexAsync } from "../util/md5";
import { extensionOf, foldCase, normalizeVaultPath, parentPath } from "../util/paths";
import type { FileStat, VaultPort } from "../vault/VaultPort";
import { placeConflictCopy } from "./conflict";
import { equalIgnoringLegacyLastSync } from "./legacy";
import { isRacy, LargeFileGate, type LocalScanner } from "./LocalScanner";
import { ABORT_KINDS, IdPool, driveTime, isLiveIn, isOutcomeUnknown, md5Of } from "./remote";
import type { CleanupRecord, PendingUpdate, StateStore } from "./StateStore";
import {
	isIdExists,
	isLocalChange,
	type Action,
	type ActionType,
	type BaseEntry,
	type ConflictRecord,
	type LocalFile,
	type RemoteFile,
	type SyncableRemote,
} from "./types";

export interface ActionFailure {
	path: string;
	action: ActionType;
	error: SyncError;
}

export interface ExecutionResult {
	counts: Partial<Record<ActionType, number>>;
	failures: ActionFailure[];
	/** Conflict copies created (or found already in place), recovered lost updates included. */
	conflicts: ConflictRecord[];
	/** Actions skipped because something changed meanwhile; retried next cycle. */
	deferred: number;
	/** A follow-up cycle is needed soon (renames, conflict copies, deferrals). */
	followUp: boolean;
	/**
	 * Why the cycle did not complete normally (offline, auth, rate limit, a Drive
	 * outage, full storage). Never charged to a file. For a full Drive it is set
	 * only after every action that needs no storage ran.
	 */
	abortedBy: SyncError | null;
	/**
	 * The one 5xx that stopped the cycle when no other request reached Drive
	 * (`abortedBy` is its error): uncharged, as it may be an outage. The engine
	 * charges the path when it keeps doing this (adv-core#7).
	 */
	loneServerFailure: ActionFailure | null;
	/** Paths whose action completed. */
	succeeded: string[];
	/** Content transfers that completed, for loop detection. */
	transfers: { direction: "up" | "down"; path: string }[];
	/**
	 * Files this cycle created with damaged content and could not move to the
	 * trash. Until they are trashed they must not be taken for a version of
	 * their path (ERRORS-LOGGING-17); they are trashed only while they still
	 * hold the damaged content and name. Where Drive returned a checksum and
	 * the path was still held, base records the damaged content instead, so a
	 * plan uploads over it.
	 */
	cleanups: CleanupRecord[];
}

/**
 * A file to move to the Drive trash by id alone: a confirmed local deletion
 * displaced from its path (see StateStore), or a damaged create to clean up.
 */
export interface PendingTrash {
	id: string;
	/** The path the deleted file had (for messages; another file lives there now). */
	path: string;
	/** Content at the last sync: the file is trashed only while Drive still holds it (null: no checksum). */
	hash: string | null;
	/** Drive name at the last sync: renamed elsewhere meanwhile, the file is kept. */
	remoteName: string;
}

export type PendingTrashOutcome = "trashed" | "gone" | "changed" | "locked";

export interface ExecutorDeps {
	vault: VaultPort;
	drive: DriveClient;
	state: StateStore;
	scanner: LocalScanner;
	logger: Logger;
	folderId: string;
	/** File is being edited right now: do not overwrite, rename or delete it. */
	isHot: (path: string) => boolean;
	/** Marks a path whose next vault events are caused by the sync itself. */
	expectEvent: (path: string) => void;
	/**
	 * Keeps a path (and Drive id) untouched until an abandoned request has
	 * really finished. `budgetMs`: the time the request was given (a long
	 * transfer may land long after the default lock bound).
	 */
	lock: (path: string, id: string | null, settled: Promise<void>, budgetMs?: number) => void;
	/** The remote snapshot proved stale: list the folder again next cycle. */
	requestFullScan: () => void;
	shouldStop: () => boolean;
	now: () => number;
	concurrency?: number;
	/**
	 * A client-generated Drive id for the next create (see IdPool). Without it
	 * the executor keeps its own pool, which lives as long as the executor.
	 */
	takeId?: () => Promise<string>;
	/** Drive ids an abandoned request may still change (the engine's locks). */
	isLocked?: (id: string) => boolean;
}

/** Actions that add content to Drive: the only ones a full Drive stops. */
const NEEDS_STORAGE = new Set<ActionType>(["upload-new", "upload"]);

/** At most this many versions replaced by one upload are recovered as conflict copies. */
const MAX_LOST_VERSIONS = 3;

/** Not a failure: the world changed since planning; the next cycle re-plans. */
class Deferred extends Error {}

type Of<T extends ActionType> = Extract<Action, { type: T }>;

const statOf = (local: LocalFile): FileStat => ({ path: local.path, size: local.size, mtime: local.mtime });
const revisionMd5 = (revision: DriveRevision): string | undefined => revision.md5Checksum?.toLowerCase();

/** Whether a completed action proves Drive answered normally. */
function reachedDrive(action: Action): boolean {
	switch (action.type) {
		case "adopt":
		case "move-local":
		case "rename-local":
			return false;
		case "forget":
			return action.verifyGoneId !== undefined;
		default:
			return true;
	}
}

/** Executes a plan's actions, committing base state after each success. */
export class Executor {
	private result: ExecutionResult = emptyResult();
	private readonly touchedFolders = new Set<string>();
	/** Drive names set by rename-remote this cycle, by id (for commits that rebind a path). */
	private readonly renamedTo = new Map<string, string>();
	/** 5xx failures this cycle by path (the first per path), not yet charged to anybody. */
	private readonly serverFailures = new Map<string, ActionFailure>();
	/** Paths whose action reached Drive and succeeded this cycle. */
	private readonly driveOk = new Set<string>();
	/** Client-generated ids of creates in flight, by planned path (to lock them after a timeout). */
	private readonly createIds = new Map<string, string>();
	/** Ids locked by this executor (an abandoned request may still change them). */
	private readonly lockedIds = new Set<string>();
	/** Drive storage is full: uploads stop, everything else continues. */
	private quotaError: SyncError | null = null;
	private readonly gate = new LargeFileGate();
	private ownIds: IdPool | null = null;

	constructor(private readonly deps: ExecutorDeps) {}

	async execute(actions: readonly Action[], onProgress: (done: number, total: number) => void): Promise<ExecutionResult> {
		this.result = emptyResult();
		this.touchedFolders.clear();
		this.renamedTo.clear();
		this.serverFailures.clear();
		this.driveOk.clear();
		this.createIds.clear();
		this.quotaError = null;
		const total = actions.length;
		let done = 0;
		const step = async (action: Action): Promise<void> => {
			if (this.result.abortedBy || this.deps.shouldStop()) return;
			// A full Drive stops uploads only: downloads, renames and deletions (which may free space) go on.
			if (this.quotaError && NEEDS_STORAGE.has(action.type)) return;
			await this.runOne(action);
			onProgress(++done, total);
		};
		const ofTypes = (types: ActionType[]): Action[] => actions.filter((a) => types.includes(a.type));
		const concurrency = this.deps.concurrency ?? 4;

		// 1. Names and bookkeeping, sequentially (renames can depend on each other).
		for (const action of ofTypes(["resolve-duplicate", "forget", "move-local", "rename-remote", "rename-local"])) {
			await step(action);
		}
		// 2. Content. At most one large file is in memory at a time (LargeFileGate).
		await mapPool(ofTypes(["adopt", "upload-new", "upload", "download", "conflict"]), concurrency, step);
		// 3. Deletions last, so a failed upload never leaves a file deleted on both sides.
		await mapPool(ofTypes(["delete-local", "delete-remote"]), concurrency, step);

		this.settleServerFailures();
		if (!this.result.abortedBy && this.quotaError) this.result.abortedBy = this.quotaError;

		if (this.touchedFolders.size) {
			await this.deps.vault
				.pruneEmptyFolders([...this.touchedFolders])
				.catch((error: unknown) => this.deps.logger.debug("Removing empty folders failed", error));
		}
		return this.result;
	}

	/**
	 * Trashes a pending deletion (a confirmed local deletion whose path another
	 * file has taken, see StateStore) with the same checks as a planned
	 * delete-remote: by id, only while the file is live here with the content
	 * and name of the last sync, and looked at again after the trash, so an edit
	 * or rename from another device always wins. No local check: the path
	 * belongs to another file now. Drive errors are thrown as SyncError (a
	 * timeout carries `settled`, so the caller can lock the id).
	 */
	async trashPending(pending: PendingTrash): Promise<PendingTrashOutcome> {
		if (this.isLocked(pending.id)) return "locked";
		const outcome = await this.trashIfUnchanged(pending.id, pending.hash, pending.remoteName);
		return outcome === "gone" || outcome === "trashed" ? outcome : "changed";
	}

	/**
	 * Runs the lost-update check (K2) of an earlier upload that did not
	 * complete it: the upload's outcome was unknown (timeout, lost answer, the
	 * app killed) or the check itself failed. Returns the copies it saved and
	 * drops the record; "locked" while an abandoned request may still change
	 * the file. Errors are thrown (the record stays for a later cycle).
	 */
	async recheckUpdate(record: PendingUpdate): Promise<ConflictRecord[] | "locked"> {
		if (this.isLocked(record.id)) return "locked";
		return this.recoverLost(record);
	}

	/**
	 * A 5xx after DriveClient's own retries. Two of them on different paths mean
	 * Drive itself is failing: the cycle stops (A12) without charging anybody.
	 * A single one while other requests reached Drive fine is that file's own
	 * problem: it gets the usual per-file backoff. A single one with nothing
	 * else to judge by stops the cycle, again without a charge, and is reported
	 * as `loneServerFailure`: when the same file keeps doing that, the engine
	 * charges it, so it backs off alone instead of holding the whole sync in
	 * error backoff (adv-core#7).
	 */
	private settleServerFailures(): void {
		const [first] = this.serverFailures.values();
		if (!first || this.result.abortedBy) return;
		if ([...this.driveOk].some((path) => path !== first.path)) {
			this.deps.logger.warn(`${first.action} ${first.path} failed: ${first.error.message}`);
			this.result.failures.push(first);
		} else {
			// Named here: the error itself does not say which file it was.
			this.deps.logger.warn(`${first.action} ${first.path} failed on Google Drive's side; stopping this cycle: ${first.error.message}`);
			this.result.abortedBy = first.error;
			this.result.loneServerFailure = first;
		}
	}

	private async runOne(action: Action): Promise<void> {
		try {
			await this.dispatch(action);
			this.result.counts[action.type] = (this.result.counts[action.type] ?? 0) + 1;
			this.result.succeeded.push(action.path);
			if (reachedDrive(action)) this.driveOk.add(action.path);
		} catch (thrown) {
			if (thrown instanceof Deferred) {
				this.result.deferred++;
				// Re-planned soon; the controller spaces out follow-ups that make no progress.
				this.result.followUp = true;
				this.deps.logger.debug(`Deferred ${action.type} ${action.path}: ${thrown.message}`);
				return;
			}
			const error = toSyncError(thrown);
			if (isLocalChange(error)) {
				this.result.deferred++;
				this.result.followUp = true;
				this.deps.logger.debug(`Deferred ${action.type} ${action.path}: file changed`);
				return;
			}
			if (error.settled) {
				const id = this.idOf(action);
				if (id !== null) this.lockedIds.add(id);
				this.deps.lock(action.path, id, error.settled, error.budgetMs);
			}
			if (ABORT_KINDS.has(error.kind)) {
				this.result.abortedBy ??= error;
				return;
			}
			if (error.kind === "quota") {
				if (!this.quotaError) this.deps.logger.warn(`Google Drive storage is full: uploads stop for this cycle (${error.message})`);
				this.quotaError ??= error;
				return;
			}
			if (error.kind === "server") {
				if (!this.serverFailures.has(action.path)) this.serverFailures.set(action.path, { path: action.path, action: action.type, error });
				if (this.serverFailures.size > 1) this.result.abortedBy ??= error;
				return;
			}
			this.deps.logger.warn(`${action.type} ${action.path} failed: ${error.message}`);
			this.result.failures.push({ path: action.path, action: action.type, error });
		}
	}

	/** The Drive id an action works on (for a create: the id it asked for). */
	private idOf(action: Action): string | null {
		switch (action.type) {
			case "upload-new":
				return this.createIds.get(action.path) ?? null;
			case "delete-local":
				return action.id;
			case "forget":
			case "move-local":
				return null;
			default:
				return action.remote.id;
		}
	}

	private async dispatch(action: Action): Promise<void> {
		switch (action.type) {
			case "forget":
				return this.forget(action.path, action.verifyGoneId);
			case "adopt":
				this.commit(action.path, action.remote, action.local.hash, statOf(action.local), action.baseId);
				return;
			case "upload-new":
				return this.uploadNew(action);
			case "upload":
				return this.upload(action);
			case "download":
				return this.download(action);
			case "conflict":
				return this.conflict(action);
			case "delete-local":
				return this.deleteLocal(action.path, action.local, action.id, action.movedOut === true);
			case "delete-remote":
				return this.deleteRemote(action.path, action.remote, action.baseId);
			case "rename-remote":
				return this.renameRemote(action.path, action.remote, action.movedFrom);
			case "rename-local":
				return this.renameLocal(action.from, action.path, action.remote, action.remoteName);
			case "move-local":
				return this.moveLocal(action.from, action.path);
			case "resolve-duplicate":
				return this.resolveDuplicate(action.remote, action.keeper, action.mode, action.newName);
		}
	}

	// ------------------------------------------------------------------ actions

	private async forget(path: string, verifyGoneId: string | undefined): Promise<void> {
		if (verifyGoneId !== undefined) {
			const current = await this.deps.drive.getFile(verifyGoneId);
			if (isLiveIn(current, this.deps.folderId)) {
				// Missing from the snapshot only: search lags behind. Re-list, decide again.
				this.deps.requestFullScan();
				throw new Deferred("remote file still exists");
			}
		}
		this.deps.state.forget(path, verifyGoneId);
	}

	/**
	 * Creates the remote file with an id chosen here (CONCURRENCY-03). The
	 * create is recorded as pending first, so a create whose answer never
	 * arrives (lost connection, timeout, the app killed) is recognised by that
	 * id later, under whatever name the file has by then, instead of turning
	 * into a stray copy on Drive that every device downloads.
	 */
	private async uploadNew(action: Of<"upload-new">): Promise<void> {
		const { path, baseId } = action;
		const { drive, state, folderId } = this.deps;
		if (baseId !== undefined) {
			const current = await drive.getFile(baseId);
			if (isLiveIn(current, folderId)) {
				this.deps.requestFullScan();
				throw new Deferred("remote file still exists");
			}
		}
		const id = await this.takeId();
		await this.gate.run(this.sizeOnDisk(path, action.local.size), async () => {
			this.assertNotStopping();
			this.assertPathHeld(path, null, baseId);
			const { data, stat } = await this.readStable(path);
			const hash = await md5HexAsync(data);
			this.createIds.set(path, id);
			// The Drive name is the planned path; a different name found later is a rename elsewhere.
			state.notePendingCreate({ id, path, hash, createdName: path, ...(baseId !== undefined ? { baseId } : {}) });
			// On disk before the request goes out: an app killed right after it must not lose it.
			await state.persistInFlight();
			let created: DriveFile;
			try {
				created = await drive.createFile(path, folderId, data, mimeTypeFor(path), id);
			} catch (thrown) {
				created = await this.afterFailedCreate(id, path, hash, thrown);
			}
			if (md5Of(created) !== hash) {
				await this.discardDamagedCreate(path, created, stat, baseId);
				throw new SyncError("integrity", `Upload of ${path} was corrupted in transit`);
			}
			if (!this.pathHeldBy(path, created.id, baseId)) {
				// Deleted here, and another file renamed onto its path, while the create was
				// on its way: nobody owns the new file, and the deletion wins.
				await this.discardOrphanedCreate(path, created.id, hash);
				throw new Deferred("another file was renamed onto this path");
			}
			state.commit(path, { id: created.id, hash, size: stat.size, mtime: this.racy(stat), remoteName: path });
			state.dropPendingCreate(id);
			this.deps.scanner.remember(path, stat, hash);
			this.result.transfers.push({ direction: "up", path });
		});
	}

	/**
	 * A create failed. "id-exists" means an earlier attempt with this id
	 * landed after all: that file is the result. When the outcome is unknown
	 * the pending record stays, for the next cycle to resolve by id; otherwise
	 * no file was made and the record goes.
	 */
	private async afterFailedCreate(id: string, path: string, hash: string, thrown: unknown): Promise<DriveFile> {
		const error = toSyncError(thrown);
		if (isIdExists(error)) {
			const existing = await this.deps.drive.getFile(id);
			if (isLiveIn(existing, this.deps.folderId) && md5Of(existing) === hash) return existing;
			// Changed or trashed since it landed: an ordinary remote file now, planned as such.
			// A per-file failure (a 4xx answer), not a sign of an outage; the next try takes a new id.
			this.deps.state.dropPendingCreate(id);
			throw new SyncError("client", `Creating ${path} on Google Drive failed: the file id it asked for is taken by other content`, {
				cause: error,
			});
		}
		if (!isOutcomeUnknown(error)) this.deps.state.dropPendingCreate(id);
		throw error;
	}

	/**
	 * Never leave a corrupt copy behind: it would look like a conflicting
	 * remote version. Trashed like any file on Drive: only while it still
	 * holds the damaged content and its name (another device may already have
	 * made a version of its own out of it), and looked at again afterwards.
	 */
	private async discardDamagedCreate(path: string, created: DriveFile, stat: FileStat, baseId: string | undefined): Promise<void> {
		const { state, logger } = this.deps;
		const damaged = md5Of(created);
		const name = created.name || path;
		try {
			await this.trashIfUnchanged(created.id, damaged, name);
			state.dropPendingCreate(created.id);
			return;
		} catch (thrown) {
			this.lockAbandoned(path, created.id, thrown);
			logger.warn(`Could not move the damaged upload of ${path} (${created.id}) to the Google Drive trash: ${errorMessage(thrown)}`);
		}
		state.dropPendingCreate(created.id);
		if (damaged !== null && this.pathHeldBy(path, created.id, baseId)) {
			// Record the damaged bytes as base: the next cycle then sees "only the local side
			// changed" and uploads over them in place, instead of a conflict that would keep
			// them at the path (and the intact version as the copy) on every device.
			state.commit(path, { id: created.id, hash: damaged, size: stat.size, mtime: -1, remoteName: path });
			return;
		}
		// Nothing to record it under: the engine trashes it (or keeps it out of the plan) later.
		this.result.cleanups.push({ id: created.id, hash: damaged, name });
	}

	/** A file just created whose local original was deleted meanwhile goes to the Drive trash. */
	private async discardOrphanedCreate(path: string, id: string, hash: string): Promise<void> {
		const { state, logger } = this.deps;
		try {
			// Changed meanwhile (another device took it for a new file of its own): it stays.
			await this.trashIfUnchanged(id, hash, path);
			state.dropPendingCreate(id);
		} catch (thrown) {
			this.lockAbandoned(path, id, thrown);
			// The pending create (marked deleted by the store) lets the next cycle finish this.
			logger.warn(`Could not move the new remote copy of ${path} (${id}) to the trash: ${errorMessage(thrown)}`);
		}
	}

	/**
	 * A request given up on (timeout, sync stopped) that is not rethrown to
	 * runOne, which would lock it: locked here, so nothing touches the file
	 * before the request is over.
	 */
	private lockAbandoned(path: string, id: string, thrown: unknown): void {
		const error = toSyncError(thrown);
		if (!error.settled) return;
		this.lockedIds.add(id);
		this.deps.lock(path, id, error.settled, error.budgetMs);
	}

	private async upload(action: Of<"upload">): Promise<void> {
		const { path, remote, baseId } = action;
		this.assertPathHeld(path, remote.id, baseId);
		const seen = await this.assertRemoteUnchanged(remote);
		const sent = await this.gate.run(this.sizeOnDisk(path, action.local.size), () => this.sendUpdate(path, remote, baseId, seen));
		if (!sent) return;
		// Outside the gate: recovering a replaced version holds that version's bytes instead.
		// Before a deletion below: a version from another device is saved either way.
		await this.checkLostUpdate(sent.record);
		if (sent.damaged) throw new SyncError("integrity", `Upload of ${path} was corrupted in transit`);
		if (sent.orphaned) {
			await this.uploadedIntoDeletedFile(path, remote, sent.record.hash);
			throw new Deferred("another file was renamed onto this path");
		}
	}

	/**
	 * Uploads the file's current content into `remote`; null when Drive already
	 * holds it. Returns the upload's pending record (see PendingUpdate) for the
	 * lost-update check. `orphaned`: the file was deleted here and another one
	 * renamed onto its path while the upload ran, so nothing was recorded.
	 * `damaged`: Drive holds other bytes than were sent (recorded as base).
	 */
	private async sendUpdate(
		path: string,
		remote: SyncableRemote,
		baseId: string | undefined,
		seen: DriveFile,
	): Promise<{ record: PendingUpdate; orphaned: boolean; damaged: boolean } | null> {
		const { drive, state } = this.deps;
		this.assertNotStopping();
		const { data, stat } = await this.readStable(path);
		const hash = await md5HexAsync(data);
		if (hash === remote.md5) {
			this.commit(path, remote, hash, stat, baseId);
			return null;
		}
		// Recorded, and on disk, before the content goes out: when the answer never comes
		// (timeout, lost connection, the app killed), a later cycle still runs the check
		// for a version this upload may have replaced (K2), by Drive id.
		let record = state.notePendingUpdate({
			id: remote.id,
			path,
			...(seen.headRevisionId !== undefined ? { seenRevisionId: seen.headRevisionId } : {}),
			seenModifiedTime: driveTime(seen.modifiedTime),
			baseMd5: remote.md5,
			hash,
			createdAt: this.deps.now(),
		});
		await state.persistInFlight();
		let updated: DriveFile;
		try {
			updated = await drive.updateFile(remote.id, data, mimeTypeFor(path));
		} catch (thrown) {
			// Refused for sure (nothing landed): nothing to check.
			if (!isOutcomeUnknown(toSyncError(thrown))) state.dropPendingUpdate(record.key);
			throw thrown;
		}
		// What landed: the check looks for this revision (and these bytes, if damaged).
		const uploaded = md5Of(updated);
		const landed = { ...(uploaded !== null ? { hash: uploaded } : {}), ...(updated.headRevisionId ? { revisionId: updated.headRevisionId } : {}) };
		state.amendPendingUpdate(record.key, landed);
		record = { ...record, ...landed };
		// Trashed on another device in the meantime: the edit wins, bring the file back.
		// (Should this fail, the record stays: the content did land.)
		if (updated.trashed) updated = await drive.untrash(remote.id);
		if (uploaded !== hash) {
			if (uploaded !== null && this.pathHeldBy(path, remote.id, baseId)) {
				// The remote now holds damaged bytes. Record them as base so the next
				// cycle sees "only the local side changed" and uploads again, instead
				// of a conflict that would download the damage.
				this.commit(path, { ...remote, md5: uploaded }, uploaded, { ...stat, mtime: -1 }, baseId);
			}
			return { record, orphaned: false, damaged: true };
		}
		if (!this.pathHeldBy(path, remote.id, baseId)) return { record, orphaned: true, damaged: false };
		this.deps.scanner.remember(path, stat, hash);
		this.commit(path, remote, hash, stat, baseId);
		this.result.transfers.push({ direction: "up", path });
		return { record, orphaned: false, damaged: false };
	}

	/**
	 * While the upload ran, the user deleted the file and renamed another one
	 * onto its path (the store keeps the deleted one as a pending deletion).
	 * The deletion still has to reach Drive, now with the content just sent;
	 * done here, as the pending record still names the content of the last sync.
	 */
	private async uploadedIntoDeletedFile(path: string, remote: SyncableRemote, hash: string): Promise<void> {
		const { state, logger } = this.deps;
		const pending = state.pendingDeletions().get(remote.id);
		if (!pending) {
			logger.warn(`Uploaded ${path}, but the file there changed identity meanwhile; checking again`);
			this.deps.requestFullScan();
			return;
		}
		const outcome = await this.trashIfUnchanged(remote.id, hash, pending.remoteName);
		if (outcome === "gone" || outcome === "trashed") state.dropPendingDeletion(remote.id);
	}

	private async download(action: Of<"download">): Promise<void> {
		const { path, remote, local: expected, baseId } = action;
		if (expected && this.deps.isHot(path)) throw new Deferred("being edited");
		this.assertPathHeld(path, remote.id, baseId);
		await this.gate.run(remote.size, async () => {
			this.assertNotStopping();
			const data = await this.fetchVerified(remote, path);
			// Where the file goes now. A new file follows a folder renamed during the
			// transfer, so the old folder is not recreated next to the renamed one; an
			// existing file moved meanwhile fails the compare-and-swap below instead.
			const target = expected ? path : this.deps.state.resolvePath(path);
			// Checked again after the transfer: typing that started meanwhile is not on disk
			// yet, so the compare-and-swap cannot see it.
			if (this.deps.isHot(target)) throw new Deferred("being edited");
			this.assertPathHeld(path, remote.id, baseId);
			this.deps.expectEvent(target);
			const written = await this.deps.vault.writeBinary(target, data, expected ? statOf(expected) : null);
			// The bytes and their MD5 are known: the next scan need not read the file back.
			this.deps.scanner.remember(target, written, remote.md5);
			this.commit(path, remote, remote.md5, written, baseId);
			this.result.transfers.push({ direction: "down", path: target });
		});
	}

	/**
	 * Both sides changed. The remote version stays at `path` (other devices
	 * already show it); the local version is kept next to it under a name
	 * derived from its content, and uploaded as a new file next cycle.
	 */
	private async conflict(action: Of<"conflict">): Promise<void> {
		const { path, remote, baseId } = action;
		if (this.deps.isHot(path)) throw new Deferred("being edited");
		this.assertPathHeld(path, remote.id, baseId);
		// Both versions are in memory at once: the larger one decides.
		await this.gate.run(Math.max(this.sizeOnDisk(path, action.local.size), remote.size), async () => {
			this.assertNotStopping();
			const { vault } = this.deps;
			const { data: localData, stat } = await this.readStable(path);
			const localHash = await md5HexAsync(localData);
			if (localHash === remote.md5) {
				this.commit(path, remote, localHash, stat, baseId);
				return;
			}
			const remoteData = await this.fetchVerified(remote, path);
			// The transfer took time: the file may be in use or have moved by now.
			this.assertStill(path);
			const expected: FileStat = { path, size: stat.size, mtime: stat.mtime };

			if (extensionOf(path) === "md" && equalIgnoringLegacyLastSync(localData, remoteData)) {
				// Versions that differ only by the old plugin's lastSync line are the same note.
				this.deps.expectEvent(path);
				const written = await vault.writeBinary(path, remoteData, expected);
				this.deps.scanner.remember(path, written, remote.md5);
				this.commit(path, remote, remote.md5, written, baseId);
				return;
			}

			// 1. Save the local version. Same content → same name, so a retry reuses it.
			const copy = await this.placeCopy(path, { data: localData, hash: localHash, mtime: stat.mtime });
			// 2. Only then replace the local file with the remote version (CAS on what we read).
			this.assertStill(path);
			this.deps.expectEvent(path);
			const written = await vault.writeBinary(path, remoteData, expected);
			this.deps.scanner.remember(path, written, remote.md5);
			this.commit(path, remote, remote.md5, written, baseId);
			this.result.conflicts.push({ path, copy, kind: "local-copy" });
			this.result.transfers.push({ direction: "down", path });
			this.result.followUp = true;
			this.deps.logger.warn(`Conflict on ${path}: the version from Google Drive stays, this device's version saved as ${copy}`);
		});
	}

	/** Defers when `path` is being edited or was renamed (it or a parent folder) since planning. */
	private assertStill(path: string): void {
		if (this.deps.isHot(path)) throw new Deferred("being edited");
		if (this.deps.state.resolvePath(path) !== path) throw new Deferred("renamed meanwhile");
	}

	private async placeCopy(path: string, version: { data: ArrayBuffer; hash: string; mtime: number }): Promise<string> {
		const { vault, state } = this.deps;
		const placed = await placeConflictCopy(vault, path, version, {
			isTaken: (candidate) => state.has(candidate),
			beforeWrite: (candidate) => this.deps.expectEvent(candidate),
		});
		return placed.path;
	}

	private async deleteLocal(path: string, local: LocalFile, id: string, movedOut: boolean): Promise<void> {
		if (this.deps.isHot(path)) throw new Deferred("being edited");
		const current = await this.deps.drive.getFile(id);
		if (isLiveIn(current, this.deps.folderId)) {
			const stillHere = foldCase(normalizeVaultPath(current.name)) === foldCase(path);
			if (!movedOut || stillHere) {
				// The snapshot was stale: the file is still there. Never delete on a hunch.
				this.deps.requestFullScan();
				throw new Deferred("remote file still exists");
			}
		}
		// Checked again after the lookup: the user may have started typing meanwhile.
		if (this.deps.isHot(path)) throw new Deferred("being edited");
		this.deps.expectEvent(path);
		await this.deps.vault.trash(path, statOf(local));
		this.deps.scanner.forget(path);
		this.deps.state.forget(path, id);
		this.touchedFolders.add(parentPath(path));
	}

	private async deleteRemote(path: string, remote: SyncableRemote, baseId: string | undefined): Promise<void> {
		if (await this.deps.vault.existsOnDisk(path)) throw new Deferred("file still exists on disk");
		const outcome = await this.trashIfUnchanged(remote.id, remote.md5, remote.name);
		// Edited or renamed on another device since we listed it (before or while we trashed it):
		// that change wins. "Deleted here, renamed there" keeps the file under its new name;
		// an edit is downloaded next cycle.
		if (outcome === "changed") throw new Deferred("remote file changed or renamed");
		if (outcome === "restored") throw new Deferred("remote file changed while being deleted; restored");
		this.deps.state.forget(path, baseId ?? remote.id);
	}

	/**
	 * Moves `id` to the Drive trash only while it is live in the vault folder
	 * with content `hash` under the name `remoteName`. Drive has no conditional
	 * write, so an upload or rename from another device can still land between
	 * the check and the trash (DL-28): the file is looked at again afterwards
	 * and restored if it no longer matches. An upload landing after that finds
	 * the file trashed and restores it itself (see sendUpdate).
	 *
	 * That look afterwards must happen even when the trash or the look itself
	 * never completes here (timeout, lost connection, the app killed): the
	 * trash is recorded, and on disk, before it is sent (see TrashInFlight),
	 * and dropped only once the look is done; a later cycle does it otherwise.
	 */
	private async trashIfUnchanged(id: string, hash: string | null, remoteName: string): Promise<"gone" | "trashed" | "changed" | "restored"> {
		const { drive, folderId, state } = this.deps;
		const name = normalizeVaultPath(remoteName);
		const unchanged = (file: DriveFile): boolean => md5Of(file) === hash && normalizeVaultPath(file.name) === name;
		const current = await drive.getFile(id);
		if (!isLiveIn(current, folderId)) return "gone";
		if (!unchanged(current)) return "changed";
		state.noteTrash({ id, hash, remoteName, createdAt: this.deps.now() });
		await state.persistInFlight();
		try {
			await drive.trash(id);
		} catch (thrown) {
			// Refused for sure: the file was not touched, there is nothing to look at again.
			if (!isOutcomeUnknown(toSyncError(thrown))) state.dropTrash(id);
			throw thrown;
		}
		const after = await drive.getFile(id);
		if (after && !unchanged(after)) {
			if (after.trashed) await drive.untrash(id);
			state.dropTrash(id);
			this.deps.logger.info(`${name} was changed on another device while being deleted on Google Drive: kept`);
			return "restored";
		}
		state.dropTrash(id);
		return "trashed";
	}

	private async renameRemote(path: string, remote: RemoteFile, movedFrom: string | undefined): Promise<void> {
		const { state, drive } = this.deps;
		await drive.rename(remote.id, path);
		this.renamedTo.set(remote.id, path);
		const from = movedFrom !== undefined ? state.resolvePath(movedFrom) : state.resolvePath(path);
		const entry = state.get(from);
		// Not bound to this id (rebinding to a merged duplicate's keeper): the content
		// action planned for the path records the new id, with this name.
		if (!entry || entry.id !== remote.id) return;
		// For a rename found by content the stat belongs to the old path: re-hash next scan.
		const next: BaseEntry = { ...entry, remoteName: path, ...(movedFrom !== undefined ? { mtime: -1 } : {}) };
		state.commit(path, next);
	}

	private async renameLocal(from: string, to: string, remote: RemoteFile, remoteName: string): Promise<void> {
		if (this.deps.isHot(from)) throw new Deferred("being edited");
		const { vault, state } = this.deps;
		if (!vault.stat(from)) throw new Deferred("file disappeared");
		const entry = state.get(state.resolvePath(from));
		this.deps.expectEvent(from);
		this.deps.expectEvent(to);
		await vault.rename(from, to);
		this.deps.scanner.forget(from);
		if (entry && entry.id === remote.id) state.commit(to, { ...entry, remoteName });
		this.touchedFolders.add(parentPath(from));
		this.result.followUp = true;
	}

	private async moveLocal(from: string, to: string): Promise<void> {
		if (this.deps.isHot(from)) throw new Deferred("being edited");
		if (!this.deps.vault.stat(from)) throw new Deferred("file disappeared");
		this.deps.expectEvent(from);
		this.deps.expectEvent(to);
		await this.deps.vault.rename(from, to);
		this.deps.scanner.forget(from);
		this.result.followUp = true;
	}

	private async resolveDuplicate(dup: RemoteFile, keeper: RemoteFile, mode: "trash" | "rename", newName: string): Promise<void> {
		const { drive, folderId } = this.deps;
		if (mode === "rename") {
			await drive.rename(dup.id, newName);
			this.result.followUp = true;
			return;
		}
		// Trash only while both still hold the same bytes (and the duplicate its name);
		// otherwise re-plan. Checked again after the trash, like any deletion on Drive.
		const kept = await drive.getFile(keeper.id);
		if (keeper.md5 === null || !isLiveIn(kept, folderId) || md5Of(kept) !== keeper.md5) throw new Deferred("duplicates changed");
		const outcome = await this.trashIfUnchanged(dup.id, keeper.md5, dup.name);
		if (outcome === "changed" || outcome === "restored") throw new Deferred("duplicates changed");
	}

	// ------------------------------------------------------------------ helpers

	/**
	 * Whether the entry at `path` (followed through renames since planning) is
	 * still one this action may record over: none, the one bound to `id`, or
	 * the one the plan was made against (`baseId`). Anything else came with a
	 * file the user renamed onto the path meanwhile (adv-core#5).
	 */
	private pathHeldBy(path: string, id: string | null, baseId: string | undefined): boolean {
		const { state } = this.deps;
		const entry = state.get(state.resolvePath(path));
		return entry === undefined || entry.id === id || entry.id === baseId;
	}

	private assertPathHeld(path: string, id: string | null, baseId: string | undefined): void {
		if (!this.pathHeldBy(path, id, baseId)) throw new Deferred("another file was renamed onto this path");
	}

	/**
	 * A transfer that waited for the large-file gate starts only if nobody
	 * asked to stop meanwhile: Pause or unload would otherwise send it out
	 * just to abandon it.
	 */
	private assertNotStopping(): void {
		if (this.deps.shouldStop()) throw new Deferred("sync is stopping");
	}

	/** Records base for `path` (as planned; renames since are followed by the store). */
	private commit(path: string, remote: RemoteFile, hash: string, stat: FileStat, baseId: string | undefined): void {
		const { state } = this.deps;
		const existing = state.get(state.resolvePath(path));
		if (existing && existing.id !== remote.id && existing.id !== baseId) throw new Deferred("another file was renamed onto this path");
		const remoteName =
			existing && existing.id === remote.id ? existing.remoteName : (this.renamedTo.get(remote.id) ?? remote.name);
		state.commit(path, { id: remote.id, hash, size: stat.size, mtime: this.racy(stat), remoteName });
	}

	private racy(stat: FileStat): number {
		return isRacy(stat.mtime, this.deps.now()) ? -1 : stat.mtime;
	}

	private isLocked(id: string): boolean {
		return this.lockedIds.has(id) || (this.deps.isLocked?.(id) ?? false);
	}

	private takeId(): Promise<string> {
		if (this.deps.takeId) return this.deps.takeId();
		this.ownIds ??= new IdPool(this.deps.drive);
		return this.ownIds.take();
	}

	/** The file's size now (it may have grown since the scan), for the large-file gate. */
	private sizeOnDisk(path: string, planned: number): number {
		return Math.max(planned, this.deps.vault.stat(path)?.size ?? 0);
	}

	/** Reads a file and returns the stat that provably matches the bytes read. */
	private async readStable(path: string): Promise<{ data: ArrayBuffer; stat: FileStat }> {
		const before = this.deps.vault.stat(path);
		if (!before) throw new Deferred("file disappeared");
		const data = await this.deps.vault.readBinary(path);
		const after = this.deps.vault.stat(path);
		if (!after || after.mtime !== before.mtime || after.size !== data.byteLength) {
			throw new Deferred("file changed while being read");
		}
		return { data, stat: after };
	}

	private async fetchVerified(remote: SyncableRemote, path: string): Promise<ArrayBuffer> {
		const data = await this.deps.drive.download(remote.id, remote.size);
		const hash = data.byteLength === 0 ? EMPTY_MD5 : await md5HexAsync(data);
		if (hash === remote.md5) return data;
		const current = await this.deps.drive.getFile(remote.id);
		if (!current || md5Of(current) !== remote.md5) throw new Deferred("remote file changed");
		throw new SyncError("integrity", `Downloaded content of ${path} does not match its checksum`);
	}

	/**
	 * Narrows the window in which another device's upload could be
	 * overwritten: re-check the remote right before writing to it. Returns
	 * what was seen, for the check after the write (checkLostUpdate).
	 */
	private async assertRemoteUnchanged(remote: SyncableRemote): Promise<DriveFile> {
		const current = await this.deps.drive.getFile(remote.id);
		if (!isLiveIn(current, this.deps.folderId)) {
			this.deps.requestFullScan();
			throw new Deferred("remote file disappeared");
		}
		if (md5Of(current) !== remote.md5) throw new Deferred("remote file changed");
		return current;
	}

	/**
	 * Drive has no conditional write for content: another device's upload can
	 * land between assertRemoteUnchanged and ours, and ours replaces it
	 * (DATA-LOSS-03, CC-M05, DRIVE-API-07). The transfer can take minutes, so
	 * the window is real. Drive keeps every version as a revision, though:
	 * versions that landed after the check and before ours, with content that
	 * is neither what we replaced knowingly nor ours, were lost. Each is
	 * downloaded and saved as a conflict copy next to the file (uploaded as a
	 * new file next cycle). A failure here never fails the upload: the
	 * upload's record stays, and a later cycle runs the check again
	 * (SyncEngine, before planning). So does a stop requested meanwhile.
	 */
	private async checkLostUpdate(record: PendingUpdate): Promise<void> {
		if (this.deps.shouldStop()) return;
		try {
			this.result.conflicts.push(...(await this.recoverLost(record)));
		} catch (thrown) {
			this.deps.logger.warn(
				`Could not check yet whether uploading ${record.path} replaced a version from another device; checking again later: ${errorMessage(thrown)}`,
			);
		}
	}

	/** The lost-update check of `record`: saves the lost versions and drops the record. Throws on failure. */
	private async recoverLost(record: PendingUpdate): Promise<ConflictRecord[]> {
		const { logger, state } = this.deps;
		let lost: DriveRevision[] | null;
		try {
			lost = await this.lostVersions(record);
		} catch (thrown) {
			// Deleted for good (not just trashed): there is no history left to look at.
			if (!isSyncError(thrown, "not-found")) throw thrown;
			lost = null;
		}
		const copies: ConflictRecord[] = [];
		if (lost === null) {
			// The upload never landed (the request died), or the file and its history are gone.
			logger.debug(`Revisions of ${record.path} do not show the upload; nothing to compare`);
		} else {
			if (lost.length > MAX_LOST_VERSIONS) {
				logger.warn(`${lost.length} versions of ${record.path} were replaced by this upload; recovering the newest ${MAX_LOST_VERSIONS}`);
			}
			for (const revision of lost.slice(0, MAX_LOST_VERSIONS)) copies.push(await this.recoverRevision(record, revision));
		}
		state.dropPendingUpdate(record.key);
		if (copies.length) this.result.followUp = true;
		return copies;
	}

	/**
	 * The versions `record`'s upload replaced without knowing, newest first;
	 * null when Drive's history does not show the upload at all.
	 */
	private async lostVersions(record: PendingUpdate): Promise<DriveRevision[] | null> {
		const revisions = await this.deps.drive.listRevisions(record.id);
		// The version we checked and knowingly replaced: everything after it and before ours
		// landed in between. Found by id when Drive still lists it; otherwise (pruned, or
		// no id reported) by its content, and by time: a version made before the check
		// was superseded by then.
		const checked = record.seenRevisionId !== undefined ? revisions.findIndex((r) => r.id === record.seenRevisionId) : -1;
		let mine = record.revisionId !== undefined ? revisions.findIndex((r) => r.id === record.revisionId) : -1;
		if (mine < 0) {
			// Drive's answer never arrived: ours is the first version with our content after the
			// one checked. (A later one with the same content would put versions that landed
			// after ours, which nothing replaced unseen, between the two.)
			for (let i = checked + 1; i < revisions.length; i++) {
				const revision = revisions[i];
				if (!revision || (checked < 0 && driveTime(revision.modifiedTime) < record.seenModifiedTime)) continue;
				if (revisionMd5(revision) === record.hash) {
					mine = i;
					break;
				}
			}
		}
		if (mine < 0) return null;
		const lost: DriveRevision[] = [];
		for (let i = mine - 1; i > checked; i--) {
			const revision = revisions[i];
			if (!revision) break;
			const md5 = revisionMd5(revision);
			if (checked < 0 && (md5 === record.baseMd5 || driveTime(revision.modifiedTime) < record.seenModifiedTime)) break;
			// Content we replaced knowingly, our own, or already counted: nothing lost.
			if (md5 === undefined || md5 === record.baseMd5 || md5 === record.hash || lost.some((r) => revisionMd5(r) === md5)) continue;
			lost.push(revision);
		}
		return lost;
	}

	/** Saves a replaced version as a conflict copy next to the file. */
	private async recoverRevision(record: PendingUpdate, revision: DriveRevision): Promise<ConflictRecord> {
		const { state } = this.deps;
		const md5 = revisionMd5(revision) ?? "";
		const size = revision.size !== undefined ? Number(revision.size) : undefined;
		return this.gate.run(size ?? 0, async () => {
			const data = await this.deps.drive.downloadRevision(record.id, revision.id, size);
			const hash = data.byteLength === 0 ? EMPTY_MD5 : await md5HexAsync(data);
			if (hash !== md5) throw new SyncError("integrity", `Downloaded version of ${record.path} does not match its checksum`);
			// Next to the file where it is now (it may have been renamed since the upload).
			const at = state.pathOfId(record.id) ?? state.resolvePath(record.path);
			const copy = await this.placeCopy(at, { data, hash, mtime: driveTime(revision.modifiedTime) });
			this.deps.logger.warn(`Another device's version of ${at} was replaced by this device's upload; it is saved as ${copy}`);
			return { path: at, copy, kind: "recovered" as const };
		});
	}
}

function emptyResult(): ExecutionResult {
	return {
		counts: {},
		failures: [],
		conflicts: [],
		deferred: 0,
		followUp: false,
		abortedBy: null,
		loneServerFailure: null,
		succeeded: [],
		transfers: [],
		cleanups: [],
	};
}
