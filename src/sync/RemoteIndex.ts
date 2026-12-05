import type { DriveChange, DriveClient, DriveFile } from "../drive/DriveClient";
import { FOLDER_MIME, isGoogleAppsType } from "../drive/mime";
import { SyncError, isSyncError } from "../net/errors";
import type { Logger } from "../util/logger";
import { driveTime, isLiveIn, md5Of } from "./remote";
import type { RemoteFile } from "./types";

/** Re-list the whole folder this often even when the change feed is healthy. */
export const FULL_RESCAN_INTERVAL_MS = 30 * 60_000;
/**
 * A listing with nothing to check it against (the first one after a start or
 * a reset) may miss files that search does not show yet. Search catches up
 * within seconds (PLAN A1), so a listing started this much later shows them:
 * only such a listing confirms the index. Listing again sooner proves nothing,
 * as the same files may still be missing from it.
 */
export const CONFIRM_LISTING_MS = 20_000;
/** Items the previous index had but a new listing lacks are checked by id, up to this many. */
export const MAX_LISTING_CHECKS = 25;

/** Raised when the bound vault folder itself is gone: the engine looks the folder up again. */
function vaultFolderGone(): SyncError {
	return new SyncError("config", "The vault folder on Google Drive was deleted or moved to the trash", { reason: "remote-vault-gone" });
}

export function isVaultFolderGone(error: unknown): boolean {
	return isSyncError(error, "config") && error.reason === "remote-vault-gone";
}

const isTokenRejected = (error: unknown): boolean =>
	isSyncError(error) && (error.status === 400 || error.status === 410 || error.kind === "not-found");

/**
 * Converts a live Drive item into a RemoteFile; null only for trashed items
 * and folders. Items that exist but cannot be synced (Google Docs, shortcuts,
 * blobs without a checksum) are kept with `md5: null`: they must never look
 * like a deletion.
 */
export function toRemoteFile(file: DriveFile): RemoteFile | null {
	if (file.trashed || file.mimeType === FOLDER_MIME) return null;
	const rawSize = file.size !== undefined ? Number(file.size) : 0;
	const size = Number.isFinite(rawSize) && rawSize >= 0 ? rawSize : 0;
	// A Google Doc's checksum (if any) is not of the bytes we would download.
	let md5 = isGoogleAppsType(file.mimeType) ? null : md5Of(file);
	if (md5 !== null && !/^[0-9a-f]{32}$/.test(md5)) md5 = null;
	return {
		id: file.id,
		name: file.name,
		md5,
		size,
		modifiedTime: driveTime(file.modifiedTime),
		createdTime: driveTime(file.createdTime),
	};
}

export interface RefreshResult {
	/** A full listing was performed. */
	fullScan: boolean;
	/** Number of changes that touched the vault folder. */
	changed: number;
}

/**
 * In-memory index of the remote vault folder, kept current with the Drive
 * Changes API. A full listing is done on the first refresh, periodically as a
 * safety net, and whenever the change feed is ambiguous.
 *
 * Listings come from search, which lags behind (PLAN A1): a file created
 * moments ago may be missing. A full listing therefore never stands alone:
 * - changes are replayed from the previous token (older than the listing), so
 *   anything created since the index was last current is added back;
 * - items the previous index had but the listing lacks are checked by id;
 * - a listing with no previous index to check against is "unconfirmed": what
 *   it missed can only be found by a listing started CONFIRM_LISTING_MS later,
 *   which is done then. Until then the engine does not take an absent file for
 *   a deleted one (see `confirmed`).
 */
export class RemoteIndex {
	private files = new Map<string, RemoteFile>();
	private pageToken: string | null = null;
	private lastFullScan = 0;
	private needsFullScan = true;
	private folderId: string | null = null;
	/** A full listing of this folder succeeded since the last reset. */
	private hasView = false;
	private isConfirmed = false;
	/**
	 * While unconfirmed: start of the listing since which the index has missed
	 * nothing new. Whatever it lacks was created before then, so any listing
	 * started CONFIRM_LISTING_MS later shows it.
	 */
	private blindBefore = 0;
	/** Name of the vault folder: a live folder of that name elsewhere hints at a twin. */
	private folderName: string | null = null;
	private twinSeen = false;

	constructor(
		private readonly drive: DriveClient,
		private readonly logger: Logger,
		private readonly now: () => number = Date.now,
	) {}

	snapshot(): ReadonlyMap<string, RemoteFile> {
		return new Map(this.files);
	}

	get size(): number {
		return this.files.size;
	}

	/**
	 * Whether an id missing from the index is really gone (as far as Drive can
	 * tell): false until a listing has been cross-checked against an earlier view.
	 */
	get confirmed(): boolean {
		return this.isConfirmed && !this.needsFullScan;
	}

	/**
	 * While unconfirmed: the earliest time a refresh can confirm the index (its
	 * listing is due then, and one started earlier would prove nothing). Null
	 * once confirmed. Lets a caller with no polling schedule one more cycle.
	 */
	get confirmableAt(): number | null {
		if (this.confirmed) return null;
		return this.blindBefore + CONFIRM_LISTING_MS;
	}

	/** Forget everything (e.g. remote folder changed). */
	reset(): void {
		this.files = new Map();
		this.pageToken = null;
		this.needsFullScan = true;
		this.folderId = null;
		this.hasView = false;
		this.isConfirmed = false;
		this.blindBefore = 0;
		this.twinSeen = false;
	}

	requestFullScan(): void {
		this.needsFullScan = true;
	}

	/** True once after the change feed showed another live folder named like the vault folder. */
	takeTwinHint(): boolean {
		const seen = this.twinSeen;
		this.twinSeen = false;
		return seen;
	}

	/**
	 * Updates the index from the change feed, or with a full listing when due.
	 * `folderName`: the vault folder's name, to notice a same-named twin.
	 */
	async refresh(folderId: string, folderName?: string): Promise<RefreshResult> {
		if (this.folderId !== folderId) {
			this.reset();
			this.folderId = folderId;
		}
		this.folderName = folderName?.normalize("NFC") ?? null;
		const now = this.now();
		const periodic = now - this.lastFullScan >= FULL_RESCAN_INTERVAL_MS;
		// The only listing beyond the periodic one: a blind listing (nothing to check it
		// against) is repeated once, when search has caught up. A confirmed index never is.
		const confirming = !this.isConfirmed && now - this.blindBefore >= CONFIRM_LISTING_MS;
		if (this.needsFullScan || this.pageToken === null || periodic || confirming) {
			if (confirming && this.hasView && !periodic && !this.needsFullScan) this.logger.debug("Listing the folder again to confirm the first listing");
			return this.fullScan(folderId);
		}
		try {
			const changed = await this.applyChanges(folderId, this.pageToken);
			if (this.needsFullScan) {
				this.logger.debug("Change feed ambiguous; doing a full listing");
				return this.fullScan(folderId);
			}
			return { fullScan: false, changed };
		} catch (error) {
			if (isTokenRejected(error)) {
				this.logger.warn("Change feed token rejected; doing a full listing", error);
				this.pageToken = null;
				return this.fullScan(folderId);
			}
			throw error;
		}
	}

	private async fullScan(folderId: string): Promise<RefreshResult> {
		// The folder itself must still exist (search would just return nothing).
		const folder = await this.drive.getFile(folderId);
		if (!folder || folder.trashed) throw vaultFolderGone();
		// What the index knew before, to cross-check the (possibly lagging) listing.
		const previous = this.hasView ? this.files : null;
		const previousToken = this.pageToken;
		const wasConfirmed = this.isConfirmed;
		const startedAt = this.now();
		// Token first: changes made while listing are replayed right after.
		const token = await this.drive.getStartPageToken();
		const listed = await this.drive.listFolder(folderId);
		const files = new Map<string, RemoteFile>();
		let unsyncable = 0;
		for (const file of listed) {
			const remote = toRemoteFile(file);
			if (!remote) continue;
			files.set(remote.id, remote);
			if (remote.md5 === null) unsyncable++;
		}
		this.files = files;
		this.needsFullScan = false;
		this.isConfirmed = false;
		try {
			// Search results are eventually consistent; the change feed fills the gap. Replaying
			// from the older token also restores files created after it that the listing missed
			// (each change carries the file's current state, so replaying twice is harmless).
			const replay = { mentioned: new Set<string>(), ambiguous: new Set<string>() };
			let replayed = false;
			if (previous && previousToken !== null) {
				try {
					await this.applyChanges(folderId, previousToken, replay);
					replayed = true;
				} catch (error) {
					if (!isTokenRejected(error)) throw error;
					this.logger.debug("Previous change token rejected; replaying from the listing's token");
				}
			}
			if (!replayed) await this.applyChanges(folderId, token, replay);
			// The older token replays the very changes that made the feed ambiguous; settle
			// them by id instead of failing on them again. Beyond the cap the listing decides
			// (a file without parents counts as outside the folder unless listed there, as in
			// checkById). The token has moved past them either way, so the same changes are
			// never replayed again and again; what was left unchecked keeps the index
			// unconfirmed until a later listing settles it.
			const ambiguous = [...replay.ambiguous];
			for (const id of ambiguous.slice(0, MAX_LISTING_CHECKS)) await this.checkById(folderId, id);
			let unchecked = Math.max(0, ambiguous.length - MAX_LISTING_CHECKS);
			if (unchecked) {
				this.logger.warn(`The change feed reported ${ambiguous.length} files without a folder; checked ${MAX_LISTING_CHECKS} by id, the listing decides for the rest`);
			}

			// Known items the listing lacks without a change explaining it: search lag, or a
			// deletion the index missed. Only a lookup by id (strongly consistent) can tell.
			if (previous) {
				const missing = [...previous.keys()].filter((id) => !this.files.has(id) && !replay.mentioned.has(id));
				for (const id of missing.slice(0, MAX_LISTING_CHECKS)) await this.checkById(folderId, id);
				const left = Math.max(0, missing.length - MAX_LISTING_CHECKS);
				unchecked += left;
				if (missing.length) this.logger.debug(`Listing lacked ${missing.length} known items; checked ${missing.length - left} by id`);
			}
			// The index now holds everything the previous one held (checked by id) plus everything
			// created since its token (replayed). What it may still lack is what the previous one
			// lacked: nothing if that was confirmed, otherwise files created before `blindBefore`,
			// which this listing shows if it started late enough. Without the old index or its
			// replay, or with items left unchecked, a new blind spot starts with this listing.
			const extendsPrevious = previous !== null && replayed && unchecked === 0;
			if (!extendsPrevious) this.blindBefore = startedAt;
			this.isConfirmed = extendsPrevious && (wasConfirmed || startedAt - this.blindBefore >= CONFIRM_LISTING_MS);
		} catch (error) {
			// Keep the earlier view for the next attempt, which lists again.
			if (previous) this.files = previous;
			this.pageToken = previousToken;
			this.isConfirmed = wasConfirmed;
			this.needsFullScan = true;
			throw error;
		}
		this.hasView = true;
		this.lastFullScan = this.now();
		this.logger.debug(`Remote listing: ${this.files.size} items${unsyncable ? `, ${unsyncable} not syncable` : ""}`);
		return { fullScan: true, changed: this.files.size };
	}

	/** Strongly consistent lookup of one item: in the index exactly when it is live in the folder. */
	private async checkById(folderId: string, id: string): Promise<void> {
		const file = await this.drive.getFile(id);
		// The same rule as the executor and the engine (a parentless file is outside).
		const remote = isLiveIn(file, folderId) ? toRemoteFile(file) : null;
		if (remote) this.files.set(remote.id, remote);
		else this.files.delete(id);
	}

	/**
	 * Applies the feed from `token`. With `replay` (during a full scan) every
	 * mentioned id is recorded, and changes without parents are collected for a
	 * lookup by id instead of asking for yet another full listing.
	 */
	private async applyChanges(folderId: string, token: string, replay?: { mentioned: Set<string>; ambiguous: Set<string> }): Promise<number> {
		const { changes, newStartPageToken } = await this.drive.listChanges(token);
		let applied = 0;
		for (const change of changes) {
			replay?.mentioned.add(change.fileId);
			if (this.applyChange(folderId, change, replay?.ambiguous)) applied++;
			if (this.needsFullScan) return applied;
		}
		this.pageToken = newStartPageToken;
		if (applied) this.logger.debug(`Applied ${applied} remote changes`);
		return applied;
	}

	/** Returns true when the change affected this vault folder. */
	private applyChange(folderId: string, change: DriveChange, ambiguous?: Set<string>): boolean {
		if (change.fileId === folderId) {
			if (change.removed || change.file?.trashed) throw vaultFolderGone();
			return false;
		}
		const known = this.files.has(change.fileId);
		if (change.removed || !change.file) {
			if (known) this.files.delete(change.fileId);
			return known;
		}
		const file = change.file;
		if (file.mimeType === FOLDER_MIME && !file.trashed && this.folderName !== null && file.name.normalize("NFC") === this.folderName) {
			// Another device created (or restored) a folder with our name: discovery must look again.
			this.twinSeen = true;
		}
		if (file.parents === undefined) {
			// Without parents we cannot tell whether the file is (still) ours.
			if (ambiguous) ambiguous.add(file.id);
			else this.needsFullScan = true;
			return known;
		}
		if (!file.parents.includes(folderId)) {
			// Another vault's file, or moved out of ours.
			if (known) this.files.delete(file.id);
			return known;
		}
		const remote = toRemoteFile(file);
		if (remote) this.files.set(remote.id, remote);
		else this.files.delete(file.id);
		return true;
	}
}
