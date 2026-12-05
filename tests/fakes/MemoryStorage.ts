import type { StoragePort } from "../../src/vault/VaultPort";

/** In-memory StoragePort (plugin folder files such as the sync-state slots). */
export class MemoryStorage implements StoragePort {
	readonly files = new Map<string, string>();

	read(path: string): Promise<string | null> {
		return Promise.resolve(this.files.get(path) ?? null);
	}

	write(path: string, data: string): Promise<void> {
		this.files.set(path, data);
		return Promise.resolve();
	}

	remove(path: string): Promise<void> {
		this.files.delete(path);
		return Promise.resolve();
	}

	/** Like Obsidian's DataAdapter: does not overwrite an existing target. */
	rename(from: string, to: string): Promise<void> {
		const data = this.files.get(from);
		if (data === undefined) return Promise.reject(new Error(`${from} does not exist`));
		if (this.files.has(to)) return Promise.reject(new Error(`${to} already exists`));
		this.files.delete(from);
		this.files.set(to, data);
		return Promise.resolve();
	}

	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.files.has(path));
	}

	/** What is on "disk" right now. */
	snapshot(): Map<string, string> {
		return new Map(this.files);
	}

	/** Puts the disk back to an earlier snapshot (simulates a crash before the next flush). */
	restore(snapshot: ReadonlyMap<string, string>): void {
		this.files.clear();
		for (const [path, data] of snapshot) this.files.set(path, data);
	}

	clone(): MemoryStorage {
		const copy = new MemoryStorage();
		copy.restore(this.files);
		return copy;
	}
}
