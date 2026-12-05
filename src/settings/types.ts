export const POLL_INTERVAL = { min: 10, max: 3600, default: 30 } as const;
export const MAX_FILE_SIZE_MB = { min: 1, max: 1024, default: 50, mobileDefault: 20 } as const;
/** Lines kept in the stored import report (a vault can have thousands of files). */
export const MAX_IMPORT_DETAILS = 500;

/**
 * Bringing over the files Google Drive Sync 0.9.x uploaded:
 * - none: nothing to import (no old sign-in known);
 * - pending: the old plugin's sign-in was imported, its files were not yet
 *   (or the last import left files behind that the user can still bring over);
 * - done: imported on this device;
 * - dismissed: the user said it is not needed (e.g. done on another device).
 */
export type LegacyImportState = "none" | "pending" | "done" | "dismissed";
export const LEGACY_IMPORT_STATES: readonly LegacyImportState[] = ["none", "pending", "done", "dismissed"];

/**
 * What Synx keeps in its data.json. Never a token: sign-ins live in
 * Obsidian's secret storage or, on older Obsidian, in its local storage on
 * this device (see obsidian/secrets.ts), never inside the vault.
 */
export interface PluginSettings {
	schemaVersion: 2;

	/** Run sync automatically (on changes and on a timer). */
	autoSync: boolean;
	/** How often to check Google Drive for remote changes, seconds. */
	pollIntervalSec: number;
	/** Sync non-markdown files (attachments). */
	syncAttachments: boolean;
	/** Files larger than this are not synced. */
	maxFileSizeMB: number;
	/** Gitignore-like exclusion patterns. */
	excludedPaths: string[];
	/**
	 * Name of the vault folder on Google Drive. Empty: the linked folder, or
	 * the vault name before the first link. Filled in with the linked folder's
	 * name after the first link, so renaming the vault never moves this device
	 * to another folder.
	 */
	remoteVaultName: string;
	/**
	 * The existing Drive folder the user agreed to merge this vault into on the
	 * first link (it already had files), or the folder this device is linked to
	 * (so losing the link never asks again about the same folder). Null: not
	 * asked yet.
	 */
	joinApprovedFolderId: string | null;
	/**
	 * The install (this device and vault, see getInstallId) the approval above
	 * belongs to. data.json travels with the vault (a copied config folder,
	 * another sync tool): an approval made elsewhere does not count here, so
	 * an unrelated vault is never merged into the folder without asking.
	 */
	joinApprovedBy: string | null;
	/** Hold back cycles that delete many files until the user reviews them. */
	confirmMassDeletion: boolean;
	debugLogging: boolean;

	/**
	 * The old plugin's own token server, exactly as it was configured there.
	 * Null: it used the default server (resolved at use time, never stored).
	 */
	legacyRefreshUrl: string | null;
	/** The old plugin's own sign-in page (its `fetchRefreshTokenURL`); null as above. */
	legacySignInUrl: string | null;
	/** Vault folder id recorded by Google Drive Sync 0.9.x: where the import looks first. */
	legacyVaultFolderId: string;
	legacyImport: LegacyImportState;
	/** One-line outcome of the last import, shown in settings. */
	legacyImportSummary: string;
	/** Per-file notes of the last import (left behind first, then copies made, then files added). */
	legacyImportDetails: string[];
}

export function defaultSettings(mobile: boolean): PluginSettings {
	return {
		schemaVersion: 2,
		autoSync: true,
		pollIntervalSec: POLL_INTERVAL.default,
		syncAttachments: true,
		maxFileSizeMB: mobile ? MAX_FILE_SIZE_MB.mobileDefault : MAX_FILE_SIZE_MB.default,
		excludedPaths: [],
		remoteVaultName: "",
		joinApprovedFolderId: null,
		joinApprovedBy: null,
		confirmMassDeletion: true,
		debugLogging: false,
		legacyRefreshUrl: null,
		legacySignInUrl: null,
		legacyVaultFolderId: "",
		legacyImport: "none",
		legacyImportSummary: "",
		legacyImportDetails: [],
	};
}
