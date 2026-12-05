import { SyncError } from "../net/errors";
import { md5HexAsync } from "../util/md5";
import { splitExtension } from "../util/paths";
import type { VaultPort } from "../vault/VaultPort";

const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));

export function formatConflictDate(date: Date): string {
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Name for the local side of a conflict, derived from the content it keeps:
 * "Notes/Idea.md" → "Notes/Idea (conflict 2026-12-04 1a2b3c).md", where the
 * date is the local version's modification date and the suffix its MD5
 * prefix. Repeating an interrupted conflict resolution yields the same name,
 * so it never leaves two copies of one version. `isTaken` is consulted for
 * names held by other content; " 2", " 3", … are appended then.
 */
export function conflictCopyPath(
	path: string,
	localMtime: number,
	localHash: string,
	isTaken: (candidate: string) => boolean,
): string {
	const [stem, ext] = splitExtension(path);
	const label = `conflict ${formatConflictDate(new Date(localMtime))} ${localHash.slice(0, 6)}`;
	let candidate = `${stem} (${label})${ext}`;
	for (let n = 2; isTaken(candidate); n++) candidate = `${stem} (${label} ${n})${ext}`;
	return candidate;
}

/** One version of a file to keep next to it. */
export interface KeptVersion {
	data: ArrayBuffer;
	/** MD5 of `data`. */
	hash: string;
	/** When this version was made (its date goes into the name). */
	mtime: number;
}

export interface PlaceCopyOptions {
	/** Names that are taken although nothing is on disk there (e.g. tracked by the sync). */
	isTaken?: (candidate: string) => boolean;
	/** Called right before the copy is written (lets the caller expect the vault event). */
	beforeWrite?: (candidate: string) => void;
}

/**
 * Saves `version` next to `path` under its conflict-copy name. The name is
 * derived from the content, so repeating an interrupted attempt finds the copy
 * it already wrote instead of writing a second one (`created` false then).
 * Shared by conflict resolution, the lost-update check and the legacy import.
 */
export async function placeConflictCopy(
	vault: VaultPort,
	path: string,
	version: KeptVersion,
	options: PlaceCopyOptions = {},
): Promise<{ path: string; created: boolean }> {
	const rejected = new Set<string>();
	for (let guard = 0; guard < 100; guard++) {
		const candidate = conflictCopyPath(path, version.mtime, version.hash, (c) => rejected.has(c));
		const existing = vault.stat(candidate);
		if (existing === null && !(options.isTaken?.(candidate) ?? false) && !(await vault.existsOnDisk(candidate))) {
			options.beforeWrite?.(candidate);
			await vault.writeBinary(candidate, version.data, null);
			return { path: candidate, created: true };
		}
		// An earlier, interrupted attempt may already have saved this very version.
		if (existing && existing.size === version.data.byteLength && (await md5HexAsync(await vault.readBinary(candidate))) === version.hash) {
			return { path: candidate, created: false };
		}
		rejected.add(candidate);
	}
	throw new SyncError("local", `No free name for a copy of ${path}`);
}

const CONFLICT_RE = / \(conflict (?:\d{4}-\d{2}-\d{2} [0-9a-f]{6}(?: \d+)?|[A-Za-z0-9]{1,8})\)(?:\.[^/.]*)?$/;

/**
 * Whether a path looks like a conflict copy made by this plugin (either kind:
 * conflictCopyPath above, or the planner's name for a same-name duplicate on
 * Drive). Kept next to the code that builds those names so the two change
 * together; the multi-device tests use it to count conflict copies, and the
 * bundler drops it from the build since nothing at runtime needs it.
 */
export function isConflictCopy(path: string): boolean {
	return CONFLICT_RE.test(path);
}
