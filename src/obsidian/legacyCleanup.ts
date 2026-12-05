import { FileView, type App } from "obsidian";
import { errorMessage } from "../net/errors";
import { LEGACY_ARTIFACTS } from "../sync/exclusions";
import { stripLegacyLastSync } from "../sync/legacy";
import type { ObsidianVault } from "./ObsidianVault";

/** Removes the journal, log and marker files that Google Drive Sync 0.9.x kept in the vault. Returns how many were removed. */
export async function cleanLegacyFiles(app: App, vault: ObsidianVault): Promise<number> {
	let removed = 0;
	for (const artifact of LEGACY_ARTIFACTS) {
		const path = artifact.replace(/\/$/, "");
		const indexed = app.vault.getAbstractFileByPath(path);
		if (indexed) {
			await vault.trashFile(indexed as Parameters<ObsidianVault["trashFile"]>[0]);
			removed++;
			continue;
		}
		// Hidden folders are not in the vault index.
		const { adapter } = app.vault;
		if (!(await adapter.exists(path))) continue;
		if (!(await adapter.trashSystem(path))) await adapter.trashLocal(path);
		removed++;
	}
	return removed;
}

export interface LastSyncRemoval {
	changed: number;
	/** Open in a view: not rewritten under the user's hands. */
	skipped: string[];
	/** Could not be read or written; the rest was still processed. */
	failed: { path: string; message: string }[];
}

/**
 * Strips `lastSync:` from the frontmatter of every note (Google Drive Sync 0.9.x wrote
 * it). Notes open in any view are skipped, so nothing is rewritten under
 * the cursor; run the command again after closing them. A note that cannot
 * be processed (deleted meanwhile, unreadable) does not stop the others.
 */
export async function removeLegacyLastSync(app: App): Promise<LastSyncRemoval> {
	const open = new Set<string>();
	app.workspace.iterateAllLeaves((leaf) => {
		if (leaf.view instanceof FileView && leaf.view.file) open.add(leaf.view.file.path);
	});
	const result: LastSyncRemoval = { changed: 0, skipped: [], failed: [] };
	for (const file of app.vault.getMarkdownFiles()) {
		try {
			const content = await app.vault.cachedRead(file);
			if (stripLegacyLastSync(content) === null) continue;
			if (open.has(file.path)) {
				result.skipped.push(file.path);
				continue;
			}
			let did = false;
			await app.vault.process(file, (current) => {
				const stripped = stripLegacyLastSync(current);
				did = stripped !== null;
				return stripped ?? current;
			});
			if (did) result.changed++;
		} catch (error) {
			result.failed.push({ path: file.path, message: errorMessage(error) });
		}
	}
	return result;
}
