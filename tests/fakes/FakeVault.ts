import { SyncError } from "../../src/net/errors";
import { SyncReason } from "../../src/sync/types";
import { baseName, foldCase, parentPath } from "../../src/util/paths";
import type { FileStat, VaultPort } from "../../src/vault/VaultPort";
import type { Clock } from "./Clock";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const encode = (text: string): Uint8Array => encoder.encode(text);
export const decode = (data: ArrayBuffer | Uint8Array): string => decoder.decode(data);

/** A fresh ArrayBuffer holding exactly `bytes` (never shares memory with the caller). */
export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return copy.buffer;
}

/** Hidden like Obsidian hides it: any path segment starting with ".". */
export const isHiddenPath = (path: string): boolean => path.split("/").some((segment) => segment.startsWith("."));

interface Entry {
	path: string;
	data: Uint8Array;
	mtime: number;
}

export interface TrashEntry {
	path: string;
	text: string;
	at: number;
	/** Who deleted it: the user, or the sync (VaultPort.trash). */
	by: "user" | "sync";
}

/** Every call the sync made through VaultPort that changed the disk. */
export type SyncOp =
	| { op: "write"; path: string; text: string; created: boolean }
	| { op: "trash"; path: string; text: string }
	| { op: "rename"; path: string; to: string };

export interface FakeVaultOptions {
	/** Disk ignores letter case (Windows, macOS): "a.md" and "A.md" are one file. */
	caseInsensitive?: boolean;
	configDir?: string;
}

const changed = (path: string): SyncError => new SyncError("local", `${path} changed on disk; will retry`, { reason: SyncReason.changed });

/**
 * In-memory vault implementing VaultPort the way ObsidianVault does:
 * compare-and-swap writes, trash instead of delete, renames that never
 * overwrite, hidden files invisible to the index but present on disk.
 *
 * Every write gets a distinct, increasing mtime (≥ the clock), so two versions
 * of a file never share size + mtime by accident of the simulation.
 */
export class FakeVault implements VaultPort {
	readonly configDir: string;
	readonly caseInsensitive: boolean;
	/** Deleted files, by the user or by the sync. */
	readonly trashBin: TrashEntry[] = [];
	/** Disk changes made through VaultPort, i.e. by the sync. */
	readonly syncOps: SyncOp[] = [];
	/** Runs right after readBinary captured the bytes: lets a test change the file mid-read. */
	onRead: ((path: string) => void) | null = null;
	/** Runs when the sync moves a file to the trash (to check invariants at that moment). */
	onSyncTrash: ((path: string, text: string) => void) | null = null;

	private readonly entries = new Map<string, Entry>();
	private lastMtime = 0;

	constructor(
		private readonly clock: Clock,
		options: FakeVaultOptions = {},
	) {
		this.configDir = options.configDir ?? ".obsidian";
		this.caseInsensitive = options.caseInsensitive ?? false;
	}

	// ------------------------------------------------------------------ VaultPort

	listFiles(): FileStat[] {
		const out: FileStat[] = [];
		for (const entry of this.entries.values()) if (!isHiddenPath(entry.path)) out.push(statOf(entry));
		return out;
	}

	stat(path: string): FileStat | null {
		const entry = this.exact(path);
		return entry && !isHiddenPath(path) ? statOf(entry) : null;
	}

	readBinary(path: string): Promise<ArrayBuffer> {
		const entry = this.exact(path);
		if (!entry || isHiddenPath(path)) return Promise.reject(changed(path));
		const data = toArrayBuffer(entry.data);
		this.onRead?.(path);
		return Promise.resolve(data);
	}

	writeBinary(path: string, data: ArrayBuffer, expected: FileStat | null): Promise<FileStat> {
		const current = this.lookup(path);
		if (expected === null) {
			if (current) return Promise.reject(changed(path));
		} else if (!current || current.path !== path || current.data.byteLength !== expected.size || current.mtime !== expected.mtime) {
			return Promise.reject(changed(path));
		}
		const entry = this.put(path, new Uint8Array(toArrayBuffer(new Uint8Array(data))));
		this.syncOps.push({ op: "write", path, text: decode(entry.data), created: expected === null });
		return Promise.resolve(statOf(entry));
	}

	trash(path: string, expected: FileStat): Promise<void> {
		const entry = this.exact(path);
		if (!entry) return Promise.resolve();
		if (entry.data.byteLength !== expected.size || entry.mtime !== expected.mtime) return Promise.reject(changed(path));
		this.entries.delete(this.key(path));
		const text = decode(entry.data);
		this.trashBin.push({ path, text, at: this.clock.now(), by: "sync" });
		this.syncOps.push({ op: "trash", path, text });
		this.onSyncTrash?.(path, text);
		return Promise.resolve();
	}

	rename(from: string, to: string): Promise<void> {
		try {
			this.move(from, to);
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
		this.syncOps.push({ op: "rename", path: from, to });
		return Promise.resolve();
	}

	existsOnDisk(path: string): Promise<boolean> {
		if (this.lookup(path)) return Promise.resolve(true);
		const dir = parentPath(path);
		const placeholder = `${dir ? `${dir}/` : ""}.${baseName(path)}.icloud`;
		return Promise.resolve(this.lookup(placeholder) !== undefined);
	}

	pruneEmptyFolders(): Promise<void> {
		// Folders are implicit in this fake.
		return Promise.resolve();
	}

	// ------------------------------------------------------------------ user actions (not sync)

	/** The user saves `text` to `path` (create or overwrite). Returns the previous content. */
	write(path: string, text: string): string | null {
		const previous = this.read(path);
		this.put(this.lookup(path)?.path ?? path, encode(text));
		return previous;
	}

	writeBytes(path: string, bytes: Uint8Array): void {
		this.put(this.lookup(path)?.path ?? path, new Uint8Array(toArrayBuffer(bytes)));
	}

	read(path: string): string | null {
		const entry = this.lookup(path);
		return entry ? decode(entry.data) : null;
	}

	has(path: string): boolean {
		return this.exact(path) !== undefined;
	}

	/** The user deletes a file; it goes to the trash. Returns its content. */
	delete(path: string): string {
		const entry = this.exact(path);
		if (!entry) throw new Error(`${path} does not exist`);
		this.entries.delete(this.key(path));
		const text = decode(entry.data);
		this.trashBin.push({ path, text, at: this.clock.now(), by: "user" });
		return text;
	}

	/** Renames like the file system: never overwrites; a case-only rename keeps the file. */
	move(from: string, to: string): void {
		const entry = this.exact(from);
		if (!entry) throw changed(from);
		const caseOnly = foldCase(from) === foldCase(to);
		const target = this.lookup(to);
		if (target && !(caseOnly && target === entry)) throw changed(to);
		this.entries.delete(this.key(from));
		entry.path = to;
		this.entries.set(this.key(to), entry);
	}

	/** Paths of all files, hidden ones only on request. */
	paths(options: { hidden?: boolean } = {}): string[] {
		const out: string[] = [];
		for (const entry of this.entries.values()) if (options.hidden || !isHiddenPath(entry.path)) out.push(entry.path);
		return out.sort();
	}

	/** path → text of all files, hidden ones only on request. */
	files(options: { hidden?: boolean } = {}): Map<string, string> {
		const out = new Map<string, string>();
		for (const path of this.paths(options)) out.set(path, this.read(path) ?? "");
		return out;
	}

	/** A byte-for-byte copy of the disk (same mtimes), e.g. a vault copied by a file sync tool. */
	clone(clock: Clock, options: FakeVaultOptions = {}): FakeVault {
		const copy = new FakeVault(clock, { configDir: this.configDir, caseInsensitive: this.caseInsensitive, ...options });
		for (const entry of this.entries.values()) {
			copy.entries.set(copy.key(entry.path), { path: entry.path, data: new Uint8Array(toArrayBuffer(entry.data)), mtime: entry.mtime });
		}
		copy.lastMtime = this.lastMtime;
		return copy;
	}

	// ------------------------------------------------------------------ internals

	private key(path: string): string {
		return this.caseInsensitive ? foldCase(path) : path;
	}

	/** The file at `path`, in any letter case where the disk ignores case. */
	private lookup(path: string): Entry | undefined {
		return this.entries.get(this.key(path));
	}

	/** The file at exactly `path` (Obsidian's index is case-sensitive). */
	private exact(path: string): Entry | undefined {
		const entry = this.lookup(path);
		return entry && entry.path === path ? entry : undefined;
	}

	private put(path: string, data: Uint8Array): Entry {
		this.lastMtime = Math.max(this.clock.now(), this.lastMtime + 1);
		const entry: Entry = { path, data, mtime: this.lastMtime };
		this.entries.set(this.key(path), entry);
		return entry;
	}
}

function statOf(entry: Entry): FileStat {
	return { path: entry.path, size: entry.data.byteLength, mtime: entry.mtime };
}
