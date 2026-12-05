import type { DriveClient, DriveFile } from "../drive/DriveClient";
import { FOLDER_MIME } from "../drive/mime";
import { SyncError, errorMessage, toSyncError } from "../net/errors";
import { mapPool } from "../util/async";
import type { Logger } from "../util/logger";
import { md5HexAsync } from "../util/md5";
import { byCodeUnit, checkRemotePath, extensionOf, foldCase, type UnsafeReason } from "../util/paths";
import type { VaultPort } from "../vault/VaultPort";
import { placeConflictCopy } from "./conflict";
import { isBuiltinExcluded } from "./exclusions";
import { equalIgnoringLegacyLastSync, stripLegacyLastSync } from "./legacy";
import { ABORT_KINDS } from "./remote";
import { toRemoteFile } from "./RemoteIndex";
import { isFolderInTheWay, isLocalChange } from "./types";

/** Root folder Google Drive Sync 0.9.x kept vault folders in. */
export const LEGACY_ROOT_FOLDER = "obsidian";
const CONCURRENCY = 4;
/**
 * Notes up to this size are read before deciding which version becomes the
 * file: the old plugin left stubs holding only its `lastSync` block when an
 * upload failed half-way, and such a stub must not win over real content.
 */
const STUB_CHECK_BYTES = 512;

export interface LegacyImportDeps {
	/** Authenticated with the old plugin's Google client: only it can see those files. */
	drive: DriveClient;
	vault: VaultPort;
	logger: Logger;
	/** The old plugin named the Drive folder after the vault. */
	vaultName: string;
	/** Folder id the old plugin recorded in its settings, if any. */
	folderIdHint: string;
	isExcluded: (path: string) => boolean;
	maxFileSize: number;
	windowsPaths: boolean;
	shouldStop: () => boolean;
	onProgress: (done: number, total: number) => void;
}

/**
 * Why an old version was not brought over. `internal`: the old plugin's own
 * journal and log files, never synced. The rest is explained to the user in
 * app/LegacyMigration.ts, which also decides which reasons leave the import
 * unfinished.
 */
export type SkipReason = UnsafeReason | "internal" | "excluded" | "too-large" | "unsyncable" | "name-taken";

export interface LegacyImportResult {
	/** Vault folders of the old plugin that were read (duplicates included). */
	folders: number;
	/** Files found in them. */
	total: number;
	/** Missing here, now added. */
	added: number;
	/** The files added, for the user to review (a late import brings back files removed since). */
	addedPaths: string[];
	/**
	 * Already here with the same content (also when they differ only by the
	 * old plugin's `lastSync` line), or the same as another old version of
	 * the same name that was already handled.
	 */
	identical: number;
	/** Empty, or only the old plugin's `lastSync` block, while the file here has content: nothing to keep. */
	stubs: number;
	/** Different from the file here: saved next to it as a conflict copy. */
	keptBoth: { path: string; copy: string }[];
	skipped: { path: string; reason: SkipReason }[];
	failed: { path: string; message: string }[];
	/** Stopped before the end (plugin unloaded or cancelled); running it again continues. */
	stopped: boolean;
}

interface Version {
	path: string;
	file: DriveFile;
	md5: string;
	size: number;
	modifiedTime: number;
	/** Already downloaded (and verified) while checking for a stub. */
	data?: ArrayBuffer;
	/** Holds nothing worth keeping (see `isStub`). */
	stub: boolean;
}

/** What one run knows beyond each version. */
interface RunContext {
	/** Files here by case-folded path: finds the file a name in another letter case stands for. */
	byFoldedPath: Map<string, string>;
}

/** What was already handled among the versions of one name. */
interface GroupMemory {
	md5: Set<string>;
	/** Note text without the `lastSync` block: versions differing only by their stamps are one version. */
	texts: Set<string>;
}

/**
 * Copies the files Google Drive Sync 0.9.x uploaded into this vault, once,
 * so switching to Synx (which has its own Google client and cannot see them)
 * loses nothing. Never overwrites or deletes anything here:
 *
 * - missing files are added;
 * - files with the same content are left alone (also when they differ only
 *   by the old plugin's `lastSync` line);
 * - different versions are saved next to the file here, as conflict copies,
 *   also when the file here has the same name in another letter case;
 * - empty or stamp-only stubs and repeated versions of one name make no
 *   copies.
 *
 * Every folder named after the vault under any "obsidian" folder is read,
 * since the old plugin sometimes created duplicates. Running it again is safe:
 * versions already imported are recognised by content.
 *
 * Throws when Drive or the old sign-in cannot be used at all (offline, token
 * revoked, rate limited): every remaining file would fail the same way.
 */
export async function importLegacyFiles(deps: LegacyImportDeps): Promise<LegacyImportResult> {
	const result: LegacyImportResult = {
		folders: 0,
		total: 0,
		added: 0,
		addedPaths: [],
		identical: 0,
		stubs: 0,
		keptBoth: [],
		skipped: [],
		failed: [],
		stopped: false,
	};
	const folders = await findLegacyFolders(deps);
	result.folders = folders.length;
	if (!folders.length) return result;

	// Versions grouped by collision key: duplicates of one path, and names that differ
	// only in case (one file on a case-insensitive disk), are handled one after another.
	const groups = new Map<string, Version[]>();
	for (const folder of folders) {
		for (const file of await deps.drive.listFolder(folder.id)) {
			if (file.mimeType === FOLDER_MIME || file.trashed) continue;
			result.total++;
			const checked = checkRemotePath(file.name, { configDir: deps.vault.configDir, windows: deps.windowsPaths });
			if (!checked.ok) {
				result.skipped.push({ path: file.name, reason: checked.reason });
				continue;
			}
			const path = checked.path;
			const remote = toRemoteFile(file);
			if (isBuiltinExcluded(path)) {
				result.skipped.push({ path, reason: "internal" });
			} else if (deps.isExcluded(path)) {
				result.skipped.push({ path, reason: "excluded" });
			} else if (!remote || remote.md5 === null) {
				result.skipped.push({ path, reason: "unsyncable" });
			} else if (remote.size > deps.maxFileSize) {
				result.skipped.push({ path, reason: "too-large" });
			} else {
				const key = foldCase(path);
				const list = groups.get(key) ?? [];
				list.push({ path, file, md5: remote.md5, size: remote.size, modifiedTime: remote.modifiedTime, stub: remote.size === 0 });
				groups.set(key, list);
			}
		}
	}

	const context: RunContext = { byFoldedPath: new Map() };
	for (const file of deps.vault.listFiles()) {
		const key = foldCase(file.path);
		if (!context.byFoldedPath.has(key)) context.byFoldedPath.set(key, file.path);
	}

	const keys = [...groups.keys()].sort(byCodeUnit);
	const run: { done: number; abort: SyncError | null } = { done: 0, abort: null };
	deps.onProgress(0, keys.length);
	await mapPool(keys, CONCURRENCY, async (key) => {
		const versions = groups.get(key) ?? [];
		if (run.abort) return;
		try {
			await findStubs(deps, versions);
		} catch (thrown) {
			run.abort ??= toSyncError(thrown);
			return;
		}
		const memory: GroupMemory = { md5: new Set(), texts: new Set() };
		for (const version of ordered(versions)) {
			if (run.abort) return;
			if (deps.shouldStop()) {
				result.stopped = true;
				return;
			}
			try {
				await importVersion(deps, context, memory, version, result);
			} catch (thrown) {
				const error = toSyncError(thrown);
				// Errors that would fail every remaining file the same way: the import stops and
				// reports the error once (running it again continues where it stopped).
				if (ABORT_KINDS.has(error.kind)) {
					run.abort ??= error;
					return;
				}
				deps.logger.warn(`Import of ${version.path} failed: ${error.message}`);
				result.failed.push({ path: version.path, message: errorMessage(error) });
			}
		}
		deps.onProgress(++run.done, keys.length);
	});
	deps.logger.info(
		`Imported from Google Drive Sync: ${result.added} added, ${result.identical} identical, ${result.stubs} stubs, ${result.keptBoth.length} kept both, ` +
			`${result.skipped.length} skipped, ${result.failed.length} failed` +
			`${result.stopped ? " (stopped)" : ""}${run.abort ? ` (aborted: ${run.abort.message})` : ""}`,
	);
	if (run.abort) throw run.abort;
	return result;
}

/**
 * The order versions of one name (in any letter case) are imported in,
 * independent of how Drive listed them: versions with content before stubs,
 * then newest first. The newest real version of a missing file becomes the
 * file; older ones become conflict copies next to it, unless they hold the
 * same content.
 */
function ordered(versions: readonly Version[]): Version[] {
	return [...versions].sort(
		(a, b) =>
			Number(a.stub) - Number(b.stub) ||
			b.modifiedTime - a.modifiedTime ||
			byCodeUnit(a.path, b.path) ||
			byCodeUnit(a.md5, b.md5) ||
			byCodeUnit(a.file.id, b.file.id),
	);
}

/** Note text without the old plugin's `lastSync` block; null for other files and for bytes that are not UTF-8. */
function noteText(path: string, data: ArrayBuffer): string | null {
	if (extensionOf(path) !== "md") return null;
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
	} catch {
		return null;
	}
	return stripLegacyLastSync(text) ?? text;
}

/** Empty, or a note holding nothing but the old plugin's `lastSync` block (or blank lines). */
function isStub(path: string, data: ArrayBuffer): boolean {
	if (data.byteLength === 0) return true;
	return noteText(path, data)?.trim() === "";
}

/**
 * Small notes are read up front, so a stub is recognised before the order is
 * decided. A failed read of one file decides nothing: the version is read
 * again when it is imported, and fails there. Errors that would fail every
 * file (offline, sign-in rejected) are thrown: the import stops.
 */
async function findStubs(deps: LegacyImportDeps, versions: readonly Version[]): Promise<void> {
	for (const version of versions) {
		if (version.stub || version.size > STUB_CHECK_BYTES || extensionOf(version.path) !== "md") continue;
		try {
			version.data = await download(deps, version);
			version.stub = isStub(version.path, version.data);
		} catch (thrown) {
			if (ABORT_KINDS.has(toSyncError(thrown).kind)) throw thrown;
		}
	}
}

/** Marks a version's content as handled for the rest of its group. */
function remember(memory: GroupMemory, path: string, md5: string, data: ArrayBuffer): void {
	memory.md5.add(md5);
	const text = noteText(path, data);
	if (text !== null) memory.texts.add(text);
}

/**
 * The file here that `path` stands for: the file of that exact name, or one
 * whose name differs only in letter case (one file on a case-insensitive disk,
 * and a name collision for every other device on a case-sensitive one).
 */
function localFor(deps: LegacyImportDeps, context: RunContext, path: string): string | null {
	if (deps.vault.stat(path)) return path;
	const variant = context.byFoldedPath.get(foldCase(path));
	return variant !== undefined && variant !== path && deps.vault.stat(variant) ? variant : null;
}

/** Vault folders of the old plugin: the recorded one first, then every same-named folder under an "obsidian" folder. */
async function findLegacyFolders(deps: LegacyImportDeps): Promise<DriveFile[]> {
	const found = new Map<string, DriveFile>();
	if (deps.folderIdHint) {
		const hinted = await deps.drive.getFile(deps.folderIdHint);
		if (hinted && !hinted.trashed && hinted.mimeType === FOLDER_MIME) found.set(hinted.id, hinted);
	}
	for (const root of await deps.drive.findFolders(LEGACY_ROOT_FOLDER, null)) {
		for (const folder of await deps.drive.findFolders(deps.vaultName, root.id)) {
			if (!found.has(folder.id)) found.set(folder.id, folder);
		}
	}
	return [...found.values()];
}

async function importVersion(
	deps: LegacyImportDeps,
	context: RunContext,
	memory: GroupMemory,
	version: Version,
	result: LegacyImportResult,
): Promise<void> {
	const { vault } = deps;
	const { path } = version;
	// The same content as a version of this name handled before (duplicate folders, re-uploads).
	if (memory.md5.has(version.md5)) {
		result.identical++;
		return;
	}
	let local = localFor(deps, context, path);
	if (local === null) {
		// Something the vault index does not list may still be on disk: an evicted iCloud
		// file, a file not indexed yet. Never write over it.
		if (await vault.existsOnDisk(path)) {
			result.skipped.push({ path, reason: "name-taken" });
			return;
		}
		const data = version.data ?? (await download(deps, version));
		try {
			await vault.writeBinary(path, data, null);
			result.added++;
			result.addedPaths.push(path);
			context.byFoldedPath.set(foldCase(path), path);
			remember(memory, path, version.md5, data);
			return;
		} catch (thrown) {
			const error = toSyncError(thrown);
			// A folder holds the name: nothing to import there, and it will not go away on its own.
			if (isFolderInTheWay(error)) {
				result.skipped.push({ path, reason: "name-taken" });
				return;
			}
			if (!isLocalChange(error)) throw error;
			// Something appeared there meanwhile: compare with it, if the index knows it.
			local = vault.stat(path) ? path : null;
			if (local === null) {
				result.skipped.push({ path, reason: "name-taken" });
				return;
			}
		}
	}

	const localData = await vault.readBinary(local);
	if ((await md5HexAsync(localData)) === version.md5) {
		result.identical++;
		remember(memory, path, version.md5, localData);
		return;
	}
	const data = version.data ?? (await download(deps, version));
	if (version.stub || isStub(path, data)) {
		// Nothing in it to keep next to a file with content (A6: an empty side is no conflict).
		result.stubs++;
		memory.md5.add(version.md5);
		return;
	}
	const text = noteText(path, data);
	if ((extensionOf(path) === "md" && equalIgnoringLegacyLastSync(localData, data)) || (text !== null && memory.texts.has(text))) {
		result.identical++;
		remember(memory, path, version.md5, data);
		return;
	}
	// Saved next to the file here, under its name (which may differ from the old one in letter
	// case), named after the old version's date and content: an earlier import that already
	// saved this very version is found instead of making a second copy.
	const copy = await placeConflictCopy(vault, local, { data, hash: version.md5, mtime: version.modifiedTime });
	remember(memory, path, version.md5, data);
	if (copy.created) result.keptBoth.push({ path: local, copy: copy.path });
	else result.identical++;
}

async function download(deps: LegacyImportDeps, version: Version): Promise<ArrayBuffer> {
	const data = await deps.drive.download(version.file.id, version.size);
	if ((await md5HexAsync(data)) !== version.md5) {
		throw new SyncError("integrity", `Downloaded content of ${version.file.name} does not match its checksum`);
	}
	return data;
}
