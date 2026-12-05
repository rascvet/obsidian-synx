import type { App } from "obsidian";
import type { SignInState } from "../app/SignInFlow";
import type { DriveAbout } from "../drive/DriveClient";
import type { SyncController, SyncStatus } from "../sync/SyncController";

/** A settings field the plugin can ask the settings tab to focus when it opens. */
export type SettingsFocus = "folder-name";

/**
 * Called on every status change, and with `hostChanged` true when something
 * outside the status changed (sign-in, account, import state, settings): then
 * a view must rebuild, even if the status looks the same.
 */
export type StatusListener = (status: SyncStatus, hostChanged: boolean) => void;

/** What the UI needs from the plugin (keeps UI modules free of the plugin class). */
export interface SyncHost {
	readonly app: App;
	readonly controller: SyncController;
	getStatus(): SyncStatus;
	/** Subscribes to status and host changes; returns the unsubscribe function. */
	subscribe(listener: StatusListener): () => void;
	account(): DriveAbout | null;
	isLoggedIn(): boolean;
	/** Opens a settings tab: this plugin's by default, optionally focusing a field there. */
	openSettings(tab?: string, focus?: SettingsFocus): void;
	/** Opens the review of the deletions on hold right now. */
	reviewDeletions(): void;
	/**
	 * Copies the debug log; resolves false when the clipboard is unavailable.
	 * File and folder names are replaced by pseudonyms unless `withFileNames`.
	 */
	copyDebugLog(withFileNames?: boolean): Promise<boolean>;
	/** The old plugin's files have not all been brought over yet (see settings). */
	legacyImportPending(): boolean;
	/** The last import left files behind (as opposed to: never run). */
	legacyImportStarted(): boolean;
	/** The old plugin is enabled (the import waits for it to be disabled). */
	legacyPluginEnabled(): boolean;
	/** The user says the import is not needed (e.g. done on another device). */
	dismissLegacyImport(): Promise<void>;
	/** Something is left to move from Google Drive Sync: the old plugin is on, or its files are not imported. */
	moveWanted(): boolean;
	/** A move from Google Drive Sync was started and has not finished. */
	moveActive(): boolean;
	/** Opens the move from Google Drive Sync (the one under way, or a new one). */
	openMove(): void;
	/** Sync could not start (the "blocked" phase is then about that, not the old plugin). */
	startupFailed(): boolean;
	/** Tries to start sync again after `startupFailed()`. */
	retryStartup(): void;
	/** Why the settings file cannot be used, while it cannot (sync is blocked then). */
	settingsProblem(): string | null;
	signInState(): SignInState;
	/** Starts signing in (or joins a start in progress); the code then shows in settings. Never throws. */
	startSignIn(): Promise<void>;
	/** The user agreed to merge this vault into the existing Drive folder `folderId` (first link). */
	approveJoin(folderId: string): Promise<void>;
}
