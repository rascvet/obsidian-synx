/**
 * Bookkeeping for Obsidian's vault events. Pure (no Obsidian imports) so it
 * can be unit-tested.
 */

/** An expectation that nobody consumed (the write failed, no event came) lapses after this long. */
export const EXPECTED_EVENT_MS = 5_000;
/** A file the user changed this recently is never overwritten, renamed or deleted by the sync. */
export const HOT_MS = 10_000;
/** Expired entries are swept once a map grows past this, so it never grows with every synced path. */
const SWEEP_AT = 64;

/**
 * Vault events the sync itself is about to cause (a download, a trash, a
 * rename). Each expectation is consumed by the first matching event and
 * lapses quickly, so a real edit that follows a plugin write is never
 * mistaken for it: only the one event the write produces is absorbed.
 * A path can be expected more than once (a case-only rename passes through
 * a temporary name twice).
 */
export class ExpectedEvents {
	private readonly pending = new Map<string, { count: number; until: number }>();

	constructor(
		private readonly now: () => number = Date.now,
		private readonly ttlMs: number = EXPECTED_EVENT_MS,
	) {}

	/** The sync is about to cause one event for `path`. */
	expect(path: string): void {
		const now = this.now();
		if (this.pending.size >= SWEEP_AT) this.sweep(now);
		const current = this.pending.get(path);
		const count = current && current.until > now ? current.count + 1 : 1;
		this.pending.set(path, { count, until: now + this.ttlMs });
	}

	/** Whether an unexpired expectation exists for `path` (does not consume it). */
	has(path: string): boolean {
		const entry = this.pending.get(path);
		if (!entry) return false;
		if (entry.until > this.now()) return true;
		this.pending.delete(path);
		return false;
	}

	/** Consumes one expectation for `path`; true when the event was caused by the sync. */
	consume(path: string): boolean {
		if (!this.has(path)) return false;
		const entry = this.pending.get(path);
		if (!entry) return false;
		if (entry.count <= 1) this.pending.delete(path);
		else entry.count--;
		return true;
	}

	/** A rename is the sync's own only when both of its paths were expected; then both are consumed. */
	consumeRename(from: string, to: string): boolean {
		if (!this.has(from) || !this.has(to)) return false;
		this.consume(from);
		this.consume(to);
		return true;
	}

	get size(): number {
		return this.pending.size;
	}

	private sweep(now: number): void {
		for (const [path, entry] of this.pending) if (entry.until <= now) this.pending.delete(path);
	}
}

/**
 * Files the user is working on. A download, rename or deletion of a hot file
 * is deferred to a later cycle, so nothing is replaced under the user's hands
 * (I12). A path becomes hot on every keystroke in the editor and on every save
 * the sync did not cause, which covers views without an editor (canvas, bases,
 * plugin views) and external editors alike.
 */
export class HotPaths {
	private readonly touched = new Map<string, number>();

	constructor(
		private readonly now: () => number = Date.now,
		private readonly hotMs: number = HOT_MS,
	) {}

	touch(path: string): void {
		const now = this.now();
		if (this.touched.size >= SWEEP_AT) {
			for (const [p, at] of this.touched) if (now - at >= this.hotMs) this.touched.delete(p);
		}
		this.touched.set(path, now);
	}

	isHot(path: string): boolean {
		const at = this.touched.get(path);
		if (at === undefined) return false;
		if (this.now() - at < this.hotMs) return true;
		this.touched.delete(path);
		return false;
	}

	get size(): number {
		return this.touched.size;
	}
}

/**
 * The canvas, base or plugin editor the user is in: views that keep edits in
 * memory and write them a moment later (TextFileView.requestSave). When the
 * focus leaves one, its last edits may still be on their way to disk, and a
 * download must not land in between (I12): the caller marks it hot.
 */
export class EditorFocus {
	private current: string | null = null;

	/** The editor of that kind now focused (null: none); returns the file of the one that lost the focus. */
	focus(path: string | null): string | null {
		const left = this.current !== null && this.current !== path ? this.current : null;
		this.current = path;
		return left;
	}
}

/**
 * The deleted folders that are not inside another one of them. Obsidian
 * reports every nested folder of a deleted tree on its own; only the outer
 * ones need their tracked files looked up.
 */
export function outermostFolders(folders: Iterable<string>): string[] {
	const sorted = [...new Set(folders)].sort();
	const outer: string[] = [];
	for (const folder of sorted) {
		if (!outer.some((o) => folder.startsWith(`${o}/`))) outer.push(folder);
	}
	return outer;
}
