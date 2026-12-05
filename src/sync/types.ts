import { ID_EXISTS_REASON } from "../drive/DriveClient";

/** A file in the local vault, as seen by the current scan. */
export interface LocalFile {
	path: string;
	size: number;
	mtime: number;
	/**
	 * MD5 of the content, or null when it was not needed: an untracked file with
	 * no same-size remote counterpart cannot equal anything we compare it with.
	 * The hash is computed when the file is actually uploaded.
	 */
	hash: string | null;
}

/** A live (non-trashed, non-folder) item in the remote vault folder. */
export interface RemoteFile {
	id: string;
	/** Raw Drive name (the vault path at upload time, possibly not NFC). */
	name: string;
	/**
	 * MD5 of the content; null when the item is present but not syncable
	 * (Google Docs, shortcuts, blobs without a checksum). Such items are never
	 * treated as absent: whatever is bound to them is frozen.
	 */
	md5: string | null;
	size: number;
	/** ms since epoch, server clock. Changes on every upload. */
	modifiedTime: number;
	/** ms since epoch, server clock. Immutable: used to pick among same-name duplicates. */
	createdTime: number;
}

/**
 * State of a path at its last successful sync, when both sides were equal.
 * Keyed by local path.
 */
export interface BaseEntry {
	id: string;
	hash: string;
	size: number;
	/** Local mtime at last sync; -1 forces a re-hash on the next scan. */
	mtime: number;
	/** Drive name at last sync. Differs from the key while a local rename is pending. */
	remoteName: string;
}

/*
 * Content actions (upload, download, conflict, adopt) carry `baseId` when the
 * base entry at `path` was bound to another Drive id when the plan was made
 * (a replacement file is being rebound). The executor records its result only
 * over that entry, an entry bound to `remote`, or none: never over an entry
 * that a file renamed onto `path` while the cycle ran brought with it.
 */
export type Action =
	/**
	 * Create a remote file from a local one. `baseId` is set when the path was
	 * tracked but its remote file is missing from the snapshot: the executor
	 * verifies that the file is really gone before creating a new one.
	 */
	| { type: "upload-new"; path: string; local: LocalFile; baseId?: string }
	/** Replace remote content with local content. */
	| { type: "upload"; path: string; local: LocalFile; remote: SyncableRemote; baseId?: string }
	/** Write remote content to `path`; `local` is the expected current local state (undefined = must not exist). */
	| { type: "download"; path: string; remote: SyncableRemote; local?: LocalFile; baseId?: string }
	/**
	 * Both sides changed differently. The remote version (what other devices
	 * already show) stays at `path`; the local version is saved next to it as a
	 * conflict copy with a content-derived name and synced as a new file.
	 */
	| { type: "conflict"; path: string; local: LocalFile; remote: SyncableRemote; baseId?: string }
	/** Both sides already equal: record base. */
	| { type: "adopt"; path: string; local: LocalFile & { hash: string }; remote: SyncableRemote; baseId?: string }
	/**
	 * Deleted remotely: verified by id before acting. `movedOut`: the remote
	 * file still exists but was renamed into an excluded path on another device.
	 */
	| { type: "delete-local"; path: string; local: LocalFile; id: string; movedOut?: boolean }
	/**
	 * Deleted locally (confirmed by an event or two scans). `baseId` is set when
	 * base recorded another id for the path (the file was re-created or merged
	 * into a same-name duplicate elsewhere): that entry is dropped afterwards.
	 */
	| { type: "delete-remote"; path: string; remote: SyncableRemote; baseId?: string }
	/**
	 * Rename the remote file to `path`. `movedFrom` is set when the base entry
	 * still lives under the old local path (rename detected by content).
	 */
	| { type: "rename-remote"; path: string; remote: RemoteFile; movedFrom?: string }
	/**
	 * Remote file was renamed on another device: rename the local file.
	 * `remoteName` is what base records as the Drive name afterwards (the
	 * remote name, or the temporary path itself when parking a file to resolve
	 * a name swap).
	 */
	| { type: "rename-local"; path: string; from: string; local: LocalFile; remote: RemoteFile; remoteName: string }
	/**
	 * Drop the base entry. `verifyGoneId`: only after confirming by id that the
	 * remote file is really gone (it was merely missing from the snapshot).
	 */
	| { type: "forget"; path: string; verifyGoneId?: string }
	/** Move an untracked local file out of the way of an incoming rename. */
	| { type: "move-local"; path: string; from: string; local: LocalFile }
	/**
	 * Resolve a same-name group on Drive: the keeper is the earliest-created
	 * file. A duplicate with the keeper's content is trashed; one with other
	 * content gets a deterministic conflict name (same PATCH on every device).
	 */
	| { type: "resolve-duplicate"; path: string; remote: RemoteFile; keeper: RemoteFile; mode: "trash" | "rename"; newName: string };

export type ActionType = Action["type"];

/**
 * Which version a conflict copy holds:
 * - "local-copy": this device's version, saved next to the Drive version that
 *   stays in place (the usual conflict);
 * - "recovered": another device's version that an upload from this device
 *   replaced on Drive, recovered from Drive's history (K2) and saved next to
 *   this device's version.
 */
export type ConflictKind = "local-copy" | "recovered";

/** A conflict copy made (or found already in place) by a cycle. */
export interface ConflictRecord {
	/** The file the copy belongs to. */
	path: string;
	/** Where the other version was saved. */
	copy: string;
	kind: ConflictKind;
}

export type SyncableRemote = RemoteFile & { md5: string };

export type PlanWarning =
	| { type: "unsafe-remote-name"; id: string; name: string; reason: string }
	| { type: "duplicate-remote"; path: string; keptId: string; ignoredId: string }
	| { type: "case-collision"; path: string; otherPath: string }
	| { type: "rename-target-taken"; path: string; target: string }
	/**
	 * Work on `path` waits for `target` to be vacated or taken this cycle (a
	 * rename chain, or a remote file whose path is in motion); done next cycle.
	 */
	| { type: "rename-deferred"; path: string; target: string }
	| { type: "duplicate-base-id"; id: string; kept: string; dropped: string }
	| { type: "unsyncable-remote"; path: string; id: string }
	| { type: "deletion-unconfirmed"; path: string };

export interface Plan {
	actions: Action[];
	warnings: PlanWarning[];
}

/**
 * Reasons the sync itself puts into `SyncError.reason`, next to the reasons
 * Google reports (e.g. "userRateLimitExceeded"). Control flow depends on them
 * (a deferral versus a failure with backoff), so producers and consumers use
 * these constants and predicates instead of repeating string literals: a typo
 * or a rename then fails to compile instead of silently turning a quiet retry
 * into a recorded failure (adv-quality#12).
 */
export const SyncReason = {
	/** Local: the file changed since it was read or planned (VaultPort compare-and-swap); retried next cycle. */
	changed: "changed",
	/** Local: a folder holds the name a file should be written to. */
	folderInTheWay: "folder-in-the-way",
	/** Drive: a file with the client-generated id already exists (409): an earlier attempt of this create landed. */
	idExists: ID_EXISTS_REASON,
} as const;

export type SyncReason = (typeof SyncReason)[keyof typeof SyncReason];

/** Structural view of a SyncError, so this module needs no runtime import. */
interface ReasonCarrier {
	kind: string;
	reason?: string | undefined;
}

/** The vault's compare-and-swap failed: something changed the file meanwhile (not a failure). */
export function isLocalChange(error: ReasonCarrier): boolean {
	return error.kind === "local" && error.reason === SyncReason.changed;
}

/** A folder sits where a file should be written. */
export function isFolderInTheWay(error: ReasonCarrier): boolean {
	return error.kind === "local" && error.reason === SyncReason.folderInTheWay;
}

/** A create with a client-generated id found that id taken: an earlier attempt already created the file. */
export function isIdExists(error: ReasonCarrier): boolean {
	return error.reason === SyncReason.idExists;
}
