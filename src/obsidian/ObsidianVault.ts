import { TFile, TFolder, type App } from "obsidian";
import { SyncError, errorMessage } from "../net/errors";
import { SyncReason } from "../sync/types";
import { baseName, foldCase, parentPath } from "../util/paths";
import type { FileStat, StoragePort, VaultPort } from "../vault/VaultPort";

const changed = (path: string): SyncError =>
	new SyncError("local", `${path} changed on disk; will retry`, { reason: SyncReason.changed });

/**
 * A folder sits where a file should go. Not a "changed" deferral: nothing
 * will change on its own, so the action is recorded as a failure (with
 * backoff, and visible in the sync panel) instead of being retried every second.
 */
const folderInTheWay = (path: string): SyncError =>
	new SyncError("local", `"${path}" is a folder on this device, so the file with this name cannot be placed here`, {
		reason: SyncReason.folderInTheWay,
	});

const statOf = (file: TFile): FileStat => ({ path: file.path, size: file.stat.size, mtime: file.stat.mtime });

/** Suffix of the temporary name a case-only rename passes through. */
const TEMP_RENAME = /^(.+)\.sync-rename-[0-9a-z]+$/;

export interface ObsidianVaultOptions {
	/**
	 * Registers a vault event the adapter itself is about to cause, beyond the
	 * ones the executor announces (temporary rename names, pruned folders).
	 */
	expectEvent?: (path: string) => void;
	/** Failures of best-effort cleanup steps, which do not fail the operation themselves. */
	warn?: (message: string) => void;
}

/** VaultPort over Obsidian's Vault API (works on desktop and mobile adapters). */
export class ObsidianVault implements VaultPort {
	private readonly expectEvent: (path: string) => void;
	private readonly warn: (message: string) => void;

	constructor(
		private readonly app: App,
		options: ObsidianVaultOptions = {},
	) {
		this.expectEvent = options.expectEvent ?? (() => {});
		this.warn = options.warn ?? (() => {});
	}

	get configDir(): string {
		return this.app.vault.configDir;
	}

	listFiles(): FileStat[] {
		return this.app.vault.getFiles().map(statOf);
	}

	stat(path: string): FileStat | null {
		const file = this.app.vault.getFileByPath(path);
		return file ? statOf(file) : null;
	}

	async readBinary(path: string): Promise<ArrayBuffer> {
		const file = this.app.vault.getFileByPath(path);
		if (!file) throw new SyncError("local", `${path} no longer exists`, { reason: SyncReason.changed });
		return this.app.vault.readBinary(file);
	}

	async writeBinary(path: string, data: ArrayBuffer, expected: FileStat | null): Promise<FileStat> {
		const { vault } = this.app;
		const file = vault.getFileByPath(path);
		if (expected === null) {
			// Must not exist: not in the index, not on disk under another letter
			// case, and not evicted to an iCloud placeholder (A7).
			const occupant = file ? "file" : await this.occupant(path);
			if (occupant === "folder") throw folderInTheWay(path);
			if (occupant !== null) throw changed(path);
			await this.ensureFolder(parentPath(path));
			return statOf(await vault.createBinary(path, data));
		}
		if (!file || file.stat.size !== expected.size || file.stat.mtime !== expected.mtime) throw changed(path);
		// The index can lag behind the disk by a moment: check the disk too.
		const onDisk = await vault.adapter.stat(path);
		if (!onDisk || onDisk.size !== expected.size || onDisk.mtime !== expected.mtime) throw changed(path);
		await vault.modifyBinary(file, data);
		const after = vault.getFileByPath(path);
		return after ? statOf(after) : { path, size: data.byteLength, mtime: Date.now() };
	}

	/**
	 * Deletions caused by sync always go to a trash (the system trash, else the
	 * vault's .trash folder), whatever the "Deleted files" preference says:
	 * a permanent deletion would leave no copy anywhere when the Drive side is
	 * already gone (I2).
	 */
	async trash(path: string, expected: FileStat): Promise<void> {
		const { vault } = this.app;
		const file = vault.getFileByPath(path);
		if (!file) return;
		if (file.stat.size !== expected.size || file.stat.mtime !== expected.mtime) throw changed(path);
		// The index can lag behind the disk (an external editor just saved): a
		// deletion of content the planner never saw must not happen (I3).
		const onDisk = await vault.adapter.stat(path);
		if (!onDisk) return;
		if (onDisk.size !== expected.size || onDisk.mtime !== expected.mtime) throw changed(path);
		// Not fileManager.trashFile: it follows the "Permanently delete" preference.
		await vault.trash(file, true);
	}

	/** For actions the user asked for (legacy cleanup): honours the "Deleted files" preference. */
	async trashFile(file: TFile | TFolder): Promise<void> {
		const manager = this.app.fileManager as { trashFile?: (file: TFile | TFolder) => Promise<unknown> };
		if (typeof manager.trashFile === "function") await manager.trashFile.call(this.app.fileManager, file);
		// Obsidian < 1.6.6 has no fileManager.trashFile.
		else await this.app.vault.trash(file, true);
	}

	async rename(from: string, to: string): Promise<void> {
		const { vault } = this.app;
		const file = vault.getAbstractFileByPath(from);
		if (!file) throw new SyncError("local", `${from} no longer exists`, { reason: SyncReason.changed });
		await this.ensureFolder(parentPath(to));
		const caseOnly = foldCase(from) === foldCase(to);
		if (!caseOnly) {
			const occupant = await this.occupant(to);
			if (occupant === "folder") throw folderInTheWay(to);
			if (occupant !== null) throw changed(to);
			await vault.rename(file, to);
			return;
		}
		// On a case-sensitive disk the other spelling can be a different file.
		const other = vault.getAbstractFileByPath(to);
		if (other instanceof TFolder) throw folderInTheWay(to);
		if (other && other !== file) throw changed(to);
		// Some disks treat both names as one file: step through a temporary name.
		// Both of its rename events are the sync's own; without this the first one
		// would move the base entry to the temporary name, which could then sync.
		const temp = `${from}.sync-rename-${Date.now().toString(36)}`;
		this.expectEvent(temp);
		this.expectEvent(temp);
		await vault.rename(file, temp);
		try {
			await vault.rename(file, to);
		} catch (error) {
			// Put it back under its old name rather than leave the temporary one.
			this.expectEvent(temp);
			this.expectEvent(from);
			await vault.rename(file, from).catch((revertError: unknown) => {
				// The original error is what the caller reports; the file stays under the
				// temporary name until the next start restores it (recoverInterruptedRenames).
				this.warn(`Could not move "${temp}" back to "${from}" after a failed rename: ${errorMessage(revertError)}`);
			});
			throw error;
		}
	}

	/**
	 * Renames files left under a case-only rename's temporary name (Obsidian
	 * was closed between the two steps) back to their old name. The next sync
	 * then plans the rename again. Returns how many were recovered.
	 */
	async recoverInterruptedRenames(): Promise<number> {
		const { vault } = this.app;
		let recovered = 0;
		for (const file of vault.getFiles()) {
			const original = TEMP_RENAME.exec(file.path)?.[1];
			if (original === undefined || (await this.occupant(original)) !== null) continue;
			this.expectEvent(file.path);
			this.expectEvent(original);
			await vault.rename(file, original);
			recovered++;
		}
		return recovered;
	}

	async existsOnDisk(path: string): Promise<boolean> {
		if (await this.app.vault.adapter.exists(path)) return true;
		// iCloud evicts files to ".name.icloud" placeholders; the file still exists.
		return this.app.vault.adapter.exists(placeholderOf(path));
	}

	async pruneEmptyFolders(folders: readonly string[]): Promise<void> {
		const { vault } = this.app;
		// The given folders and every folder above them: a parent can empty only
		// after the last of its folders is gone. Longest path first, so each
		// folder is looked at once, after everything inside it.
		const candidates = new Set<string>();
		for (const touched of folders) {
			for (let folder = touched; folder; folder = parentPath(folder)) candidates.add(folder);
		}
		for (const folder of [...candidates].sort((a, b) => b.length - a.length)) {
			const node = vault.getFolderByPath(folder);
			if (!node || node.children.length) continue;
			// The index hides dot-files; only remove folders that are really empty.
			const listed = await vault.adapter.list(folder);
			if (listed.files.length || listed.folders.length) continue;
			this.expectEvent(folder);
			// To a trash, like the files (I2). Vault.delete is unfit: unforced, it
			// fails for every folder on desktop; forced (the only kind on mobile),
			// it also removes for good whatever appeared since the listing.
			await vault.trash(node, true);
		}
	}

	/**
	 * What occupies `path` beyond the vault index: a folder, a file (indexed,
	 * not yet indexed, the same name in another letter case on a
	 * case-insensitive disk, or an evicted iCloud placeholder), or nothing.
	 */
	private async occupant(path: string): Promise<"file" | "folder" | null> {
		const { vault } = this.app;
		const indexed = vault.getAbstractFileByPath(path);
		if (indexed instanceof TFolder) return "folder";
		if (indexed) return "file";
		const { adapter } = vault;
		if (await adapter.exists(path)) {
			const stat = await adapter.stat(path);
			return stat?.type === "folder" ? "folder" : "file";
		}
		return (await adapter.exists(placeholderOf(path))) ? "file" : null;
	}

	private async ensureFolder(path: string): Promise<void> {
		if (!path) return;
		const { vault } = this.app;
		const existing = vault.getAbstractFileByPath(path);
		if (existing instanceof TFolder) return;
		if (existing) throw new SyncError("local", `${path} is a file, not a folder`);
		await this.ensureFolder(parentPath(path));
		try {
			await vault.createFolder(path);
		} catch (error) {
			// Created concurrently (another download into the same new folder).
			if (!(vault.getAbstractFileByPath(path) instanceof TFolder)) throw error;
		}
	}
}

/** Where iCloud keeps an evicted file: ".name.icloud" next to it. */
function placeholderOf(path: string): string {
	const dir = parentPath(path);
	return `${dir ? `${dir}/` : ""}.${baseName(path)}.icloud`;
}

/** Plugin-private files (sync state) in the plugin folder, outside the vault index. */
export class PluginStorage implements StoragePort {
	constructor(
		private readonly app: App,
		private readonly dir: string,
	) {}

	private full(path: string): string {
		return `${this.dir}/${path}`;
	}

	async read(path: string): Promise<string | null> {
		const full = this.full(path);
		if (!(await this.app.vault.adapter.exists(full))) return null;
		return this.app.vault.adapter.read(full);
	}

	async write(path: string, data: string): Promise<void> {
		const { adapter } = this.app.vault;
		if (!(await adapter.exists(this.dir))) await adapter.mkdir(this.dir);
		await adapter.write(this.full(path), data);
	}
}
