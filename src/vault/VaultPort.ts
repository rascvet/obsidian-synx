export interface FileStat {
	path: string;
	size: number;
	mtime: number;
}

/**
 * Everything the sync core needs from the vault. Implemented over Obsidian's
 * Vault API in production and by an in-memory fake in tests.
 */
export interface VaultPort {
	/** Vault config directory, e.g. ".obsidian". */
	readonly configDir: string;
	/** All files Obsidian indexes (hidden files are not included). */
	listFiles(): FileStat[];
	stat(path: string): FileStat | null;
	readBinary(path: string): Promise<ArrayBuffer>;
	/**
	 * Creates or overwrites `path`, creating parent folders.
	 * Compare-and-swap: `expected` null means the file must not exist; otherwise
	 * its size and mtime must still match. Throws `SyncError("local", reason "changed")`
	 * when the precondition fails.
	 */
	writeBinary(path: string, data: ArrayBuffer, expected: FileStat | null): Promise<FileStat>;
	/** Moves a file to the trash (system trash if available, else the vault's .trash). */
	trash(path: string, expected: FileStat): Promise<void>;
	/**
	 * Renames without updating links (link updates arrive from the other device
	 * as content changes). Fails if `to` exists, unless it is the same file
	 * (case-only rename on a case-insensitive disk).
	 */
	rename(from: string, to: string): Promise<void>;
	/**
	 * Whether anything exists at `path` on disk, checked directly (not the
	 * vault index): case-insensitively where the disk is, and counting an
	 * evicted iCloud placeholder (`.name.icloud`) as present.
	 */
	existsOnDisk(path: string): Promise<boolean>;
	/** Moves the given folders, and then their parents, to the trash while they are empty. */
	pruneEmptyFolders(folders: readonly string[]): Promise<void>;
}

/**
 * Plain key/value file storage for plugin-private data (sync state), outside
 * the vault index. Reads and whole-file writes only: the state is kept in two
 * alternating slot files (A9), so nothing is ever renamed or removed.
 */
export interface StoragePort {
	/** The file's content, or null when it does not exist. */
	read(path: string): Promise<string | null>;
	write(path: string, data: string): Promise<void>;
}
