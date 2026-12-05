import { mapPool } from "../util/async";
import type { Logger } from "../util/logger";
import { md5HexAsync } from "../util/md5";
import { foldCase } from "../util/paths";
import type { FileStat, VaultPort } from "../vault/VaultPort";
import type { BaseEntry, LocalFile } from "./types";

export interface ScanOptions {
	/** User + built-in exclusions, eligibility (attachments off) included. */
	isExcluded: (path: string) => boolean;
	maxFileSize: number;
	/**
	 * Whether an untracked file must be hashed now: only when a remote file of
	 * the same size could be its counterpart. Otherwise it cannot equal
	 * anything we compare it with and is hashed when uploaded.
	 */
	needsHash: (path: string, size: number, listed: ReadonlySet<string>) => boolean;
}

export interface ScanResult {
	/** Eligible files by path. */
	files: Map<string, LocalFile>;
	/** Exist locally but must not be touched this cycle (too large, unreadable, changing, settling). */
	frozen: Set<string>;
	tooLarge: string[];
	/** Case-folded paths of every file Obsidian lists, excluded ones included. */
	present: Set<string>;
	/** Exact paths of every file Obsidian lists. */
	all: Set<string>;
	/**
	 * Files frozen only because they were written moments ago (see RACY_MS):
	 * they are checked once they are old enough, so a scan within the next
	 * seconds has work to do even if nothing else happens.
	 */
	settling: number;
}

interface CachedHash {
	size: number;
	mtime: number;
	hash: string;
	/** Recorded while the mtime was racy: confirmed by one more read once it no longer is. */
	racy: boolean;
}

/**
 * File systems with coarse timestamps (FAT/exFAT 2 s, HFS+ 1 s, some network
 * shares) give a file rewritten within the same tick the same mtime. A
 * size + mtime match is only trusted for files last modified at least this
 * long before the hash was recorded ("racy" otherwise: hash again next time).
 */
export const RACY_MS = 3000;

/** Whether a size + mtime recorded now could miss a same-size rewrite within the same mtime tick. */
export function isRacy(mtime: number, now: number): boolean {
	return mtime < 0 || now - mtime < RACY_MS;
}

/** Files above this size are held in memory one at a time (adv-quality#5). */
export const LARGE_FILE_BYTES = 8 * 1024 * 1024;

/**
 * Admits one task at a time that holds a large file's bytes, so a window of
 * concurrent transfers or hashes (four by default) never holds several large
 * files in memory at once; small files are not held back. Not reentrant: a
 * task must not wait for the gate again.
 */
export class LargeFileGate {
	private tail: Promise<void> = Promise.resolve();

	async run<T>(bytes: number, task: () => Promise<T>): Promise<T> {
		if (bytes <= LARGE_FILE_BYTES) return task();
		const previous = this.tail;
		let release: () => void = () => undefined;
		this.tail = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await task();
		} finally {
			release();
		}
	}
}

/**
 * Builds the local snapshot. Unchanged files (same size and mtime as their
 * base entry or a cached hash) are not read; changed files are read and hashed
 * with bounded concurrency, yielding between chunks so the UI stays responsive.
 */
export class LocalScanner {
	private readonly cache = new Map<string, CachedHash>();
	private readonly gate = new LargeFileGate();

	constructor(
		private readonly vault: VaultPort,
		private readonly logger: Logger,
		private readonly yieldFn: () => Promise<void> = () => new Promise((resolve) => window.setTimeout(resolve, 0)),
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * Records the hash of content just written or read (the executor knows the
	 * bytes it wrote), so the next scan does not read the file again.
	 */
	remember(path: string, stat: FileStat, hash: string): void {
		this.cacheHash(path, stat, hash);
	}

	/**
	 * A racy stat (see RACY_MS) is kept but marked: a same-size edit within the
	 * same mtime tick would otherwise be taken for the cached content and never
	 * synced (and later overwritten by a download whose compare-and-swap sees
	 * the same size and mtime). While the window lasts the file is left alone
	 * (reading it then could not clear the doubt); afterwards it is read once.
	 */
	private cacheHash(path: string, stat: FileStat, hash: string): void {
		this.cache.set(path, { size: stat.size, mtime: stat.mtime, hash, racy: isRacy(stat.mtime, this.now()) });
	}

	forget(path: string): void {
		this.cache.delete(path);
	}

	async scan(base: ReadonlyMap<string, BaseEntry>, options: ScanOptions): Promise<ScanResult> {
		const files = new Map<string, LocalFile>();
		const frozen = new Set<string>();
		const tooLarge: string[] = [];
		const present = new Set<string>();
		const all = new Set<string>();
		const toHash: FileStat[] = [];
		const now = this.now();
		let settling = 0;

		const listed = this.vault.listFiles();
		for (const { path } of listed) {
			present.add(foldCase(path));
			all.add(path);
		}
		for (const stat of listed) {
			const { path } = stat;
			if (options.isExcluded(path)) continue;
			if (stat.size > options.maxFileSize) {
				frozen.add(path);
				tooLarge.push(path);
				continue;
			}
			const known = base.get(path);
			if (known && known.size === stat.size && known.mtime === stat.mtime) {
				files.set(path, { path, size: stat.size, mtime: stat.mtime, hash: known.hash });
				continue;
			}
			const cached = this.cache.get(path);
			if (cached && cached.size === stat.size && cached.mtime === stat.mtime) {
				if (!cached.racy) {
					files.set(path, { path, size: stat.size, mtime: stat.mtime, hash: cached.hash });
					continue;
				}
				if (isRacy(stat.mtime, now)) {
					if (!known && !options.needsHash(path, stat.size, all)) {
						// Nothing to compare it with: uploading reads and hashes the file anyway.
						files.set(path, { path, size: stat.size, mtime: stat.mtime, hash: null });
						continue;
					}
					// Written moments ago (usually by the sync itself) and unchanged since. A read
					// now could not rule out a same-tick rewrite, so the file waits until it can.
					frozen.add(path);
					settling++;
					continue;
				}
				// Old enough now: read it once more (below) to rule out a same-tick rewrite.
			}
			if (!known && !options.needsHash(path, stat.size, all)) {
				files.set(path, { path, size: stat.size, mtime: stat.mtime, hash: null });
				continue;
			}
			toHash.push(stat);
		}

		for (const path of this.cache.keys()) if (!all.has(path)) this.cache.delete(path);

		const results = await mapPool(toHash, 4, (stat) =>
			this.gate.run(stat.size, async () => {
				const data = await this.vault.readBinary(stat.path);
				const hash = await md5HexAsync(new Uint8Array(data), this.yieldFn);
				// Only trust the hash if the file did not change while we read it.
				const after = this.vault.stat(stat.path);
				if (!after || after.size !== data.byteLength || after.mtime !== stat.mtime) {
					throw new Error("file changed while being read");
				}
				return { stat: after, hash };
			}),
		);
		results.forEach((result, i) => {
			const stat = toHash[i];
			if (!stat) return;
			if (result.status === "fulfilled") {
				const { hash } = result.value;
				files.set(stat.path, { ...result.value.stat, hash });
				this.cacheHash(stat.path, result.value.stat, hash);
			} else {
				frozen.add(stat.path);
				this.logger.debug(`Skipping ${stat.path} this cycle: ${String(result.reason)}`);
			}
		});
		return { files, frozen, tooLarge, present, all, settling };
	}
}
