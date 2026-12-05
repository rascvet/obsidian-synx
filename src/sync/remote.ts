import type { DriveClient, DriveFile } from "../drive/DriveClient";
import { SyncError, type ErrorKind } from "../net/errors";
import { EMPTY_MD5 } from "../util/md5";

/*
 * Rules about Drive files that several parts of the sync apply (executor,
 * engine, remote index, legacy import). One definition each, so a change to a
 * rule cannot reach one caller and silently miss another (legacy-dead-code#9).
 */

/**
 * Errors that make the rest of a cycle (or an import) pointless: every
 * remaining request would fail the same way. They never count against a file.
 * "config" is never about one file either: the build's OAuth client refused
 * when the access token is refreshed mid-cycle, or the vault folder is gone;
 * charging it per file would list every remaining file as failing (adv-auth#3).
 * A full Drive ("quota") is not among them: it stops uploads only, while
 * downloads, renames and deletions (which may free space) go on.
 */
export const ABORT_KINDS: ReadonlySet<ErrorKind> = new Set<ErrorKind>(["network", "timeout", "auth", "rate-limit", "config"]);

/**
 * Content MD5 of a Drive file (lowercase). Drive may omit the checksum of an
 * empty file; that is the MD5 of zero bytes. Null when unknown (Google Docs,
 * shortcuts, a file whose checksum is not computed yet).
 */
export function md5Of(file: DriveFile): string | null {
	const md5 = file.md5Checksum?.toLowerCase();
	if (md5) return md5;
	return file.size !== undefined && Number(file.size) === 0 ? EMPTY_MD5 : null;
}

/**
 * Whether a file looked up by id is alive (not trashed) and directly inside
 * the vault folder. A file without parents (orphaned, or moved somewhere this
 * app cannot see) is not in the folder: the folder listing never shows it
 * either, so treating it as present would defer a decision that no listing can
 * ever confirm (adv-core#3).
 */
export function isLiveIn(file: DriveFile | null, folderId: string): file is DriveFile {
	return file !== null && file.trashed !== true && file.parents?.includes(folderId) === true;
}

/** Drive's RFC 3339 time in ms since the epoch; 0 when missing or unreadable. */
export function driveTime(value: string | undefined): number {
	const t = value ? Date.parse(value) : NaN;
	return Number.isFinite(t) ? t : 0;
}

/**
 * Whether a failed request may still have been carried out by Drive: no
 * answer arrived (network error, our own timeout), or the server failed
 * after possibly committing (5xx). A create that ends like this may have made
 * the file anyway.
 */
export function isOutcomeUnknown(error: SyncError): boolean {
	return error.kind === "timeout" || error.kind === "network" || error.kind === "server";
}

/** How many ids one generateIds request fetches. */
const ID_BATCH = 20;

/**
 * Client-generated file ids for creates (files.generateIds). A create that
 * carries its own id can be recognised later when its answer is lost: the
 * file either exists under that id or it does not (CONCURRENCY-03). Ids are
 * fetched in batches and handed out once each; concurrent takers share one
 * request.
 */
export class IdPool {
	private ids: string[] = [];
	private refill: Promise<void> | null = null;

	constructor(
		private readonly drive: Pick<DriveClient, "generateIds">,
		private readonly batch = ID_BATCH,
	) {}

	async take(): Promise<string> {
		// A refill shared with other takers may have been used up by them: fetch again, but
		// not forever (an answer without ids would otherwise loop).
		for (let round = 0; round < 3; round++) {
			const id = this.ids.pop();
			if (id !== undefined) return id;
			this.refill ??= this.drive.generateIds(this.batch).then(
				(ids) => {
					this.ids.push(...ids.filter((value) => typeof value === "string" && value.length > 0));
					this.refill = null;
				},
				(error: unknown) => {
					this.refill = null;
					throw error;
				},
			);
			await this.refill;
		}
		throw new SyncError("server", "generateIds: Google Drive returned no file ids");
	}
}
