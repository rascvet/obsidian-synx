import { MarkdownView, Platform, Plugin, TFile, TFolder, TextFileView, apiVersion, normalizePath, requireApiVersion, type TAbstractFile, type WorkspaceLeaf } from "obsidian";
import { AccountSession } from "./app/AccountSession";
import { LegacyMigration, markLegacyRefusals, type LegacyImportInfo, type LegacyImportOutcome } from "./app/LegacyMigration";
import { MoveFlow } from "./app/MoveFlow";
import { SignInFlow, type SignInState } from "./app/SignInFlow";
import { PathAnonymizer } from "./app/debugLog";
import { readSettingsFile, settingsProblemMessage } from "./app/settingsFile";
import { registerShutdown, shutdownRegistry } from "./app/shutdown";
import { BUILT_IN_CLIENT } from "./auth/client";
import { GoogleOAuth } from "./auth/google";
import { legacyServerRefresher } from "./auth/legacyServer";
import { TokenProvider } from "./auth/TokenProvider";
import { DriveClient, type DriveAbout } from "./drive/DriveClient";
import { FOLDER_MIME } from "./drive/mime";
import { errorMessage, toSyncError } from "./net/errors";
import { ObsidianHttpClient } from "./net/obsidianHttp";
import { cleanLegacyFiles, removeLegacyLastSync, type LastSyncRemoval } from "./obsidian/legacyCleanup";
import {
	LEGACY_PLUGIN_ID,
	LEGACY_PLUGIN_NAME,
	clearLegacyPluginToken,
	disableLegacyPlugin,
	isLegacyPluginEnabled,
	isLegacyPluginInstalled,
	readLegacySettings,
	uninstallLegacyPlugin,
} from "./obsidian/legacyPlugin";
import { ObsidianVault, PluginStorage } from "./obsidian/ObsidianVault";
import { RefreshTokenStore, getInstallId, secretIdFor, type TokenStorageKind } from "./obsidian/secrets";
import { EditorFocus, ExpectedEvents, HotPaths, outermostFolders } from "./obsidian/vaultEvents";
import { migrateSettings, type MigrationResult } from "./settings/migrate";
import { defaultSettings, type PluginSettings } from "./settings/types";
import { effectiveRemoteName, excludedAsAttachment, maxFileSizeBytes, settingsEffects } from "./settings/values";
import { compileExclusions, isBuiltinExcluded, type PathMatcher } from "./sync/exclusions";
import { LocalScanner } from "./sync/LocalScanner";
import { RemoteIndex } from "./sync/RemoteIndex";
import { StateStore, type RemoteBinding } from "./sync/StateStore";
import { SyncController, type SyncStatus } from "./sync/SyncController";
import { JoinCheckPending, ROOT_FOLDER_NAME, SyncEngine, type EngineConfig, type RemoteInspection } from "./sync/SyncEngine";
import { sleep } from "./util/async";
import { Logger } from "./util/logger";
import type { SettingsFocus, StatusListener } from "./ui/host";
import { DeletionReviewModal } from "./ui/modals";
import { MoveModal } from "./ui/MoveModal";
import { SyncSettingsTab, type ActionResult, type SettingsHost } from "./ui/SettingsTab";
import { StatusIndicator } from "./ui/StatusIndicator";
import { SYNC_VIEW_TYPE, SyncView } from "./ui/SyncView";

/** Opening files triggers a remote check at most this often. */
const FILE_OPEN_SYNC_MS = 15_000;
/** While the old plugin is enabled, check this often whether it has been disabled. */
const LEGACY_CHECK_MS = 3_000;
const SETTINGS_LOCKED =
	"The settings file could not be read, so nothing is saved over it. Fix it and reload it, or reset the settings (Settings → Synx).";
const UNLOADED = "Synx was turned off or reloaded, so this was not saved. Open the settings again and retry.";

/**
 * The file of a view that keeps edits in memory and writes them a moment
 * later (canvas, bases, plugin views such as Excalidraw or Kanban). Markdown
 * editors are not: they report every keystroke.
 */
function fileEditorPath(view: unknown): string | null {
	return view instanceof TextFileView && !(view instanceof MarkdownView) ? (view.file?.path ?? null) : null;
}

/**
 * Composition root and lifecycle: builds the services, starts and stops sync,
 * bridges Obsidian's events and implements the host interface the UI uses.
 * Signing in (app/SignInFlow), the import from the old plugin
 * (app/LegacyMigration) and the settings rules (settings/values) live in
 * their own modules.
 */
export default class SynxPlugin extends Plugin implements SettingsHost {
	override settings: PluginSettings = defaultSettings(Platform.isMobile);
	controller!: SyncController;
	private readonly logger = new Logger("Synx");
	private installId = "";
	private engine!: SyncEngine;
	private state!: StateStore;
	private drive!: DriveClient;
	private oauth!: GoogleOAuth;
	private tokens!: TokenProvider;
	private tokenStore!: RefreshTokenStore;
	/** This device's sign-in and the one the running sync uses (they differ only while a switch waits for a cycle). */
	private signInSession!: AccountSession;
	/** The old plugin's sign-in, kept only to import its files. */
	private legacyTokenStore!: RefreshTokenStore;
	private signIn!: SignInFlow;
	private legacy!: LegacyMigration;
	private vaultPort!: ObsidianVault;
	private indicator: StatusIndicator | null = null;
	private settingsTab: SyncSettingsTab | null = null;
	private readonly listeners = new Set<StatusListener>();
	/** Files the user is working on: never overwritten under their hands (I12). */
	private readonly hot = new HotPaths();
	private readonly editorFocus = new EditorFocus();
	/** Vault events the sync itself is about to cause. */
	private readonly expected = new ExpectedEvents();
	/** Folders deleted in the current burst of delete events. */
	private readonly deletedFolders: string[] = [];
	private readonly anonymizer = new PathAnonymizer();
	private userExclusions: PathMatcher = () => false;
	private lastFileOpenSync = 0;
	private eventsRegistered = false;
	/** The services exist: onunload has something to stop. */
	private built = false;
	/** Everything is registered: the indicator opens the panel. */
	private ready = false;
	private syncStarted = false;
	private starting = false;
	private unloaded = false;
	/** Why sync could not start, while that is the case. */
	private startupError: string | null = null;
	/** Why data.json cannot be used, while that is the case: nothing is saved over it then. */
	private settingsProblemText: string | null = null;
	/** Settings changes run one after another, so none is lost to a concurrent one. */
	private settingsQueue: Promise<void> = Promise.resolve();
	/** The folder link last recorded in the settings (see `recordBinding`). */
	private bindingRecorded: string | null = null;
	/** Last known answer of `isLegacyPluginEnabled`. */
	private legacyPluginActive = false;
	private legacyCheckedAt = 0;
	private pendingFocus: SettingsFocus | null = null;
	/** The move from Google Drive Sync of this session, once opened (it outlives its window). */
	private move: MoveFlow | null = null;
	private moveModal: MoveModal | null = null;
	/** The move is offered once per start, at most. */
	private moveOffered = false;
	private markStateLoaded: () => void = () => undefined;
	/** Settles once the sync state is read (startSync): the move offer depends on it. */
	private readonly stateLoaded = new Promise<void>((resolve) => {
		this.markStateLoaded = resolve;
	});

	get vaultName(): string {
		return this.app.vault.getName();
	}

	override async onload(): Promise<void> {
		// First, so that a failure below is shown somewhere other than the console.
		const ribbon = this.addRibbonIcon("cloud", "Synx", () => this.openPanel());
		const bar = Platform.isMobile ? null : this.addStatusBarItem();
		this.indicator = new StatusIndicator(ribbon, bar);
		if (bar) {
			this.registerDomEvent(bar, "click", () => this.openPanel());
			this.registerDomEvent(bar, "keydown", (event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				event.preventDefault();
				this.openPanel();
			});
		}

		try {
			this.installId = getInstallId(this.app);
			const loaded = await this.loadSettings();
			if (this.unloaded) return;
			this.buildServices();
			this.built = true;
			await this.takeOverTokens(loaded.tokens, loaded.save);
			if (this.unloaded) return;
		} catch (error) {
			this.logger.error("Synx could not start", error);
			this.indicator.showFailure(`Synx could not start: ${errorMessage(error)}. Reload it in Community plugins.`);
			return;
		}

		this.registerView(SYNC_VIEW_TYPE, (leaf) => new SyncView(leaf, this));
		this.settingsTab = new SyncSettingsTab(this, this);
		this.addSettingTab(this.settingsTab);
		this.addCommands();
		this.paintIndicator(this.controller.getStatus());
		this.ready = true;
		this.app.workspace.onLayoutReady(() => {
			this.launch();
			void this.offerMove();
		});
	}

	override onunload(): void {
		this.unloaded = true;
		// onload failed (or never got this far): nothing to stop.
		if (!this.built) return;
		this.signIn.cancel();
		const own = this.controller
			.stop()
			.then(() => this.state.dispose())
			.catch((error: unknown) => this.logger.error("Stopping sync failed", error));
		// Chained, never replaced: an instance that stopped at once must not hide one still syncing.
		void registerShutdown(shutdownRegistry(), this.vaultName, own);
	}

	/** data.json changed outside this instance (another device through Obsidian Sync, or by hand). */
	override async onExternalSettingsChange(): Promise<void> {
		if (!this.ready || this.unloaded) return;
		try {
			const read = await readSettingsFile(() => this.loadData(), this.app.vault.adapter, this.dataPath());
			if (this.unloaded) return;
			if (read.kind === "corrupt") {
				// The settings in use stay (they were valid); the file is not written over.
				this.settingsProblemText = settingsProblemMessage(read, this.settingsContext());
				this.logger.warn(`The changed settings file cannot be used: ${read.error}`);
				this.notifyHost();
				return;
			}
			// Deleted: the settings in use are written back with the next change.
			if (read.kind === "missing") return;
			await this.adoptSettings(read.data, false);
			this.launch();
		} catch (error) {
			this.logger.warn(`Reading the changed settings file failed: ${errorMessage(error)}`);
		}
	}

	// ------------------------------------------------------------------ setup

	private dataPath(): string {
		const dir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		return normalizePath(`${dir}/data.json`);
	}

	/**
	 * Reads (and, on the first start, imports) the settings. A data.json that
	 * cannot be used is not a first start: defaults are used in memory only,
	 * the file is never written over and sync waits (see settingsFile.ts).
	 */
	private async loadSettings(): Promise<{ tokens: MigrationResult["tokens"]; save: boolean }> {
		const read = await readSettingsFile(() => this.loadData(), this.app.vault.adapter, this.dataPath());
		let data: unknown = null;
		let imported = false;
		if (read.kind === "corrupt") {
			this.settingsProblemText = settingsProblemMessage(read, "startup");
			this.logger.error(`The settings file cannot be used: ${read.error}`);
		} else if (read.kind === "missing") {
			// First start: take over the settings (and sign-in) of the plugin Synx replaces.
			data = await readLegacySettings(this.app);
			imported = data !== null;
		} else {
			data = read.data;
		}
		const migrated = migrateSettings(data, { mobile: Platform.isMobile });
		this.settings = migrated.settings;
		if (imported && migrated.fromLegacy) this.logger.info(`Imported the settings of ${LEGACY_PLUGIN_NAME} (${LEGACY_PLUGIN_ID})`);
		this.logger.setDebug(this.settings.debugLogging);
		this.compileExclusions();
		return { tokens: migrated.tokens, save: read.kind !== "corrupt" && (migrated.changed || imported) };
	}

	/**
	 * Moves sign-ins found in data.json (the old plugin's, or an earlier
	 * version's on Obsidian before 1.11.4) to this device's token storage and
	 * saves data.json without them.
	 */
	private async takeOverTokens(tokens: MigrationResult["tokens"], save: boolean): Promise<void> {
		const moved = this.tokenStore.migrate(tokens.refreshToken);
		const movedLegacy = this.legacyTokenStore.migrate(tokens.legacyRefreshToken);
		if (moved) this.logger.info(`Moved the sign-in to this device's ${this.tokenStore.kind}`);
		if (movedLegacy) this.logger.info(`Moved the old plugin's sign-in to this device's ${this.legacyTokenStore.kind}`);
		this.logger.addSecret(this.tokenStore.get());
		this.logger.addSecret(this.legacyTokenStore.get());
		if (!save && !moved && !movedLegacy) return;
		if (this.settingsProblemText !== null) return;
		try {
			await this.persist();
		} catch (error) {
			this.logger.warn(`Could not save the settings (a sign-in may still be in data.json): ${errorMessage(error)}`);
		}
	}

	private buildServices(): void {
		const http = new ObsidianHttpClient();
		const secretId = secretIdFor(this.installId);
		this.tokenStore = new RefreshTokenStore(this.app, secretId);
		this.legacyTokenStore = new RefreshTokenStore(this.app, `${secretId}-legacy`);
		this.oauth = new GoogleOAuth({ http, client: BUILT_IN_CLIENT, logger: this.logger });
		this.signInSession = new AccountSession({
			store: this.tokenStore,
			invalidateAccess: () => this.tokens.invalidate(),
			runExclusive: (task) => this.controller.runExclusive(task),
			resetSession: () => this.engine.resetSession(),
			isUnloaded: () => this.unloaded,
			logger: this.logger,
			onChange: (switched) => {
				// Signed out: the running cycle stops now and the indicator says so at once. A new
				// sign-in starts a cycle once the session uses it.
				if (switched || !this.isLoggedIn()) this.controller.settingsChanged();
				this.notifyHost();
			},
		});
		this.tokens = new TokenProvider({
			getRefreshToken: () => this.signInSession.sessionToken(),
			refresh: this.oauth.refresher,
			logger: this.logger,
		});
		this.drive = new DriveClient({
			http,
			getToken: () => this.tokens.getToken(),
			invalidateToken: () => this.tokens.invalidate(),
			logger: this.logger,
			// A cycle asked to stop (pause, unload, sign-out) gives up retrying at
			// once. Outside a cycle (creating the folder) retries go on as usual.
			isCancelled: () => this.unloaded || (this.controller.isRunning() && this.engine.stopRequested),
		});
		this.vaultPort = new ObsidianVault(this.app, {
			expectEvent: (path) => this.expected.expect(path),
			warn: (message) => this.logger.warn(message),
		});
		const pluginDir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
		this.state = new StateStore(new PluginStorage(this.app, pluginDir), "sync-state", this.logger);
		this.engine = new SyncEngine({
			vault: this.vaultPort,
			drive: this.drive,
			state: this.state,
			remote: new RemoteIndex(this.drive, this.logger),
			scanner: new LocalScanner(this.vaultPort, this.logger),
			logger: this.logger,
			installId: this.installId,
			isHot: (path) => this.isHot(path),
			expectEvent: (path) => this.expected.expect(path),
		});
		this.controller = new SyncController({
			engine: this.engine,
			state: this.state,
			logger: this.logger,
			getConfig: () => this.engineConfig(),
			isAutoSync: () => this.settings.autoSync,
			pollIntervalMs: () => this.settings.pollIntervalSec * 1000,
			isLoggedIn: () => this.isLoggedIn(),
			onStatus: (status) => this.emit(status),
			timers: {
				setTimeout: (fn, ms) => window.setTimeout(fn, ms),
				clearTimeout: (id) => window.clearTimeout(id),
			},
		});
		this.signIn = new SignInFlow({
			oauth: this.oauth,
			replaceToken: (token) => this.replaceToken(token),
			currentToken: () => this.tokenStore.get(),
			isUnloaded: () => this.unloaded,
			logger: this.logger,
			onChange: () => this.notifyHost(),
		});
		this.legacy = new LegacyMigration({
			logger: this.logger,
			tokens: this.legacyTokenStore,
			settings: () => this.settings,
			saveSettings: (patch) => this.updateSettings(patch),
			runExclusive: (task) => this.controller.runExclusive(task),
			isUnloaded: () => this.unloaded,
			isLegacyPluginEnabled: () => this.checkLegacyPlugin(),
			legacyPluginEnabledNow: () => this.legacyPluginEnabled(),
			hasSynced: () => this.state.size > 0,
			makeDrive: (refreshToken, refreshUrl) => this.legacyDrive(refreshToken, refreshUrl),
			importOptions: () => ({
				vault: this.vaultPort,
				vaultName: this.vaultName,
				folderIdHint: this.settings.legacyVaultFolderId,
				isExcluded: this.isExcluded,
				maxFileSize: maxFileSizeBytes(this.settings),
				windowsPaths: Platform.isWin,
			}),
			onChange: () => this.notifyHost(),
			forgetPluginToken: () => this.forgetLegacyPluginToken(),
		});
	}

	/** A Drive client signed in through the old plugin's token server: only it sees the old plugin's files. */
	private legacyDrive(refreshToken: string, refreshUrl: string): DriveClient {
		const http = new ObsidianHttpClient();
		const tokens = new TokenProvider({
			getRefreshToken: () => refreshToken,
			// The server's own refusals are told apart from Drive's: only they delete the old sign-in.
			refresh: markLegacyRefusals(legacyServerRefresher(http, refreshUrl)),
			logger: this.logger,
		});
		return new DriveClient({
			http,
			getToken: () => tokens.getToken(),
			invalidateToken: () => tokens.invalidate(),
			logger: this.logger,
			isCancelled: () => this.unloaded,
		});
	}

	/**
	 * Starts sync; a failure is shown in the panel and the indicator (with a
	 * way to try again) instead of only in the console.
	 */
	private launch(): void {
		if (this.starting || this.unloaded || this.syncStarted || !this.built) return;
		this.starting = true;
		void this.startSync()
			.then(() => {
				this.startupError = null;
			})
			.catch((error: unknown) => {
				this.logger.error("Starting sync failed", error);
				if (this.unloaded) return;
				this.startupError = errorMessage(error);
				this.controller.block(`Sync could not start: ${this.startupError}`);
			})
			.finally(() => {
				this.starting = false;
				if (!this.unloaded) this.notifyHost();
			});
	}

	/**
	 * Every await is followed by a check: an instance that was unloaded
	 * meanwhile must not start syncing next to its successor.
	 */
	private async startSync(): Promise<void> {
		if (this.holdForSettingsProblem()) return;
		const previous = shutdownRegistry().get(this.vaultName);
		if (previous) await previous;
		if (this.unloaded) return;
		await this.state.load();
		this.markStateLoaded();
		if (this.unloaded) return;
		if (!(await this.waitForLegacyPluginDisabled()) || this.unloaded) return;
		// The import may have been finished or declined while the old plugin was still enabled.
		void this.forgetLegacyPluginToken();
		const recovered = await this.vaultPort.recoverInterruptedRenames();
		if (this.unloaded) return;
		if (recovered) this.logger.info(`Restored ${recovered} files left under a temporary name by an interrupted rename`);
		if (this.holdForSettingsProblem()) return;
		this.registerVaultEvents();
		this.controller.start();
		this.syncStarted = true;
	}

	/** Nothing syncs with default settings in place of the user's unreadable ones. */
	private holdForSettingsProblem(): boolean {
		if (this.settingsProblemText === null) return false;
		this.startupError = null;
		this.controller.block(this.settingsProblemText);
		return true;
	}

	/**
	 * Two sync plugins on one vault overwrite each other, and the old one also
	 * stamps `lastSync` into notes. Holds sync (visibly, in the panel) until the
	 * old plugin is disabled. Resolves false when this plugin unloads meanwhile.
	 */
	private async waitForLegacyPluginDisabled(): Promise<boolean> {
		if (!(await this.checkLegacyPlugin())) return true;
		if (this.unloaded) return false;
		this.logger.warn(`${LEGACY_PLUGIN_NAME} (${LEGACY_PLUGIN_ID}) is enabled; not syncing until it is disabled`);
		// The block is about the old plugin now (a retried startup got this far).
		this.startupError = null;
		this.controller.block(`The old ${LEGACY_PLUGIN_NAME} plugin is enabled. Disable or uninstall it: two sync plugins would overwrite each other's changes.`);
		while (!this.unloaded) {
			await sleep(LEGACY_CHECK_MS);
			if (this.unloaded) return false;
			if (!(await this.checkLegacyPlugin())) {
				this.logger.info(`${LEGACY_PLUGIN_NAME} was disabled; starting sync`);
				return !this.unloaded;
			}
		}
		return false;
	}

	/**
	 * Once the import is complete or not needed, the old plugin's sign-in is
	 * not left in plain text in its data.json, inside the vault. Never while
	 * the old plugin is enabled: it would write the token back, or stop
	 * working under the user. Never throws.
	 */
	private async forgetLegacyPluginToken(): Promise<void> {
		if (this.unloaded || this.settings.legacyImport === "pending" || this.settingsProblemText !== null) return;
		try {
			if (await this.checkLegacyPlugin()) return;
			if (this.unloaded) return;
			if (await clearLegacyPluginToken(this.app)) this.logger.info(`Removed the old sign-in from ${LEGACY_PLUGIN_NAME}'s settings file`);
		} catch (error) {
			this.logger.warn(`Could not remove the old sign-in from ${LEGACY_PLUGIN_NAME}'s settings file: ${errorMessage(error)}`);
		}
	}

	/** Asks Obsidian whether the old plugin is enabled and tells the UI when that changed. */
	private async checkLegacyPlugin(): Promise<boolean> {
		this.legacyCheckedAt = Date.now();
		const enabled = await isLegacyPluginEnabled(this.app);
		if (enabled !== this.legacyPluginActive && !this.unloaded) {
			this.legacyPluginActive = enabled;
			this.notifyHost();
		}
		return enabled;
	}

	/**
	 * Events the sync caused itself are matched one by one (each expectation
	 * absorbs a single event), so a real edit right after a download is never
	 * mistaken for the download. Even an absorbed event marks the vault dirty:
	 * the next cycle then scans, and a self-caused change is a no-op there.
	 */
	private registerVaultEvents(): void {
		if (this.eventsRegistered) return;
		this.eventsRegistered = true;
		const { vault, workspace } = this.app;
		this.registerEvent(
			vault.on("create", (file) => {
				if (!(file instanceof TFile)) return;
				if (this.expected.consume(file.path)) this.engine.markLocalDirty();
				else this.controller.noteLocalChange();
			}),
		);
		this.registerEvent(
			vault.on("modify", (file) => {
				if (this.expected.consume(file.path)) {
					this.engine.markLocalDirty();
					return;
				}
				// A save in any view (canvas, bases, plugin views, external editors), not only the Markdown editor.
				this.hot.touch(file.path);
				this.controller.noteLocalChange();
			}),
		);
		this.registerEvent(vault.on("delete", (file) => this.onDelete(file)));
		this.registerEvent(
			vault.on("rename", (file, oldPath) => {
				if (this.expected.consumeRename(oldPath, file.path)) this.engine.markLocalDirty();
				else this.controller.noteLocalRename(oldPath, file.path, file instanceof TFolder);
			}),
		);
		this.registerEvent(
			workspace.on("editor-change", (_editor, info) => {
				if (info.file) this.hot.touch(info.file.path);
			}),
		);
		this.registerEvent(workspace.on("active-leaf-change", (leaf) => this.trackEditorFocus(leaf?.view)));
		this.registerEvent(
			workspace.on("file-open", (file) => {
				// Before the check below: it may start a cycle while the editor just left still has a save pending.
				this.trackEditorFocus(workspace.getActiveViewOfType(TextFileView));
				if (!file) return;
				const now = Date.now();
				if (now - this.lastFileOpenSync < FILE_OPEN_SYNC_MS) return;
				this.lastFileOpenSync = now;
				// The controller decides whether a check is allowed now (backoff, sign-in needed, paused…).
				this.controller.request("open");
			}),
		);
		// The main window's document: popout windows share its visibility, and
		// a popout's document would stop reporting once that window closes.
		const mainDocument = window.document;
		this.registerDomEvent(mainDocument, "visibilitychange", () => {
			if (mainDocument.visibilityState === "visible") this.controller.request("visible");
		});
		this.registerDomEvent(window, "online", () => this.controller.request("online"));
	}

	/**
	 * A canvas, base or plugin editor writes its last edits about two seconds
	 * after them, also when the focus has moved on: it stays hot for a while
	 * after the user leaves it (I12).
	 */
	private trackEditorFocus(view: unknown): void {
		const left = this.editorFocus.focus(fileEditorPath(view));
		if (left) this.hot.touch(left);
	}

	private onDelete(file: TAbstractFile): void {
		if (this.expected.consume(file.path)) {
			this.engine.markLocalDirty();
			return;
		}
		if (file instanceof TFolder) {
			// Obsidian reports every folder of a deleted tree: look the tracked files up once, for the outermost ones.
			this.deletedFolders.push(file.path);
			if (this.deletedFolders.length === 1) queueMicrotask(() => this.flushFolderDeletes());
			return;
		}
		this.controller.noteLocalDelete(file.path);
	}

	private flushFolderDeletes(): void {
		const folders = outermostFolders(this.deletedFolders.splice(0));
		if (this.unloaded) return;
		for (const folder of folders) for (const path of this.state.pathsUnder(folder)) this.controller.noteLocalDelete(path);
	}

	private addCommands(): void {
		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			checkCallback: (checking) => {
				if (!this.isLoggedIn()) return false;
				if (!checking) void this.controller.syncNow();
				return true;
			},
		});
		this.addCommand({
			id: "toggle-pause",
			name: "Pause or resume sync",
			callback: () => (this.controller.isPaused() ? this.controller.resume() : this.controller.pause()),
		});
		this.addCommand({
			id: "open-panel",
			name: "Open sync panel",
			callback: () => void this.activateView(),
		});
		this.addCommand({
			id: "move-from-google-drive-sync",
			name: "Move from Google Drive Sync",
			checkCallback: (checking) => {
				if (!this.moveWanted() && !this.moveActive()) return false;
				if (!checking) this.openMove();
				return true;
			},
		});
		this.addCommand({
			id: "review-deletions",
			name: "Review held deletions",
			checkCallback: (checking) => {
				if (!this.controller.getStatus().heldDeletions.length) return false;
				if (!checking) this.reviewDeletions();
				return true;
			},
		});
		this.addCommand({
			id: "copy-debug-log",
			name: "Copy debug log (file names hidden)",
			callback: async () => {
				const ok = await this.copyDebugLog();
				await this.showInPanel(ok ? "Debug log copied, with file and folder names replaced by short codes." : "The clipboard is not available.");
			},
		});
		this.addCommand({
			id: "copy-debug-log-with-names",
			name: "Copy debug log with file names",
			callback: async () => {
				const ok = await this.copyDebugLog(true);
				await this.showInPanel(ok ? "Debug log copied, with file names. Check it before sharing it." : "The clipboard is not available.");
			},
		});
	}

	// ------------------------------------------------------------------ settings

	private compileExclusions(): void {
		this.userExclusions = compileExclusions(this.settings.excludedPaths);
	}

	private isExcluded = (path: string): boolean =>
		isBuiltinExcluded(path) || this.userExclusions(path) || excludedAsAttachment(path, this.settings);

	/** The Google Drive folder the settings lead to: the linked one wins over the vault name. */
	private remoteName(): string {
		return effectiveRemoteName(this.settings.remoteVaultName, this.vaultName, this.state.getBinding()?.vaultFolderName ?? null);
	}

	private engineConfig(): EngineConfig {
		return {
			vaultName: this.vaultName,
			remoteVaultName: this.remoteName(),
			isExcluded: this.isExcluded,
			maxFileSize: maxFileSizeBytes(this.settings),
			confirmMassDeletion: this.settings.confirmMassDeletion,
			windowsPaths: Platform.isWin,
			clientId: BUILT_IN_CLIENT.id,
			// Only an approval this install gave counts: one copied with data.json into another
			// vault or onto another device must not merge that vault into the folder unasked.
			joinApprovedFolderId: this.settings.joinApprovedBy === this.installId ? this.settings.joinApprovedFolderId : null,
		};
	}

	/**
	 * Writes the settings. Refuses while data.json could not be read, so it is
	 * never written over, and once this instance was unloaded: a newer instance
	 * may have read the file already, and stale settings must not replace it.
	 */
	private async persist(settings: PluginSettings = this.settings): Promise<void> {
		this.refuseWhenUnloaded();
		if (this.settingsProblemText !== null) throw new Error(SETTINGS_LOCKED);
		await this.saveData(settings);
	}

	private refuseWhenUnloaded(): void {
		if (!this.unloaded) return;
		this.logger.info("Not saving the settings: this instance of Synx was unloaded");
		throw new Error(UNLOADED);
	}

	/** Settings changes run one after another; none starts once this instance was unloaded. */
	private enqueueSettings(task: () => Promise<void>): Promise<void> {
		const run = this.settingsQueue.then(() => {
			this.refuseWhenUnloaded();
			return task();
		});
		this.settingsQueue = run.catch(() => undefined);
		return run;
	}

	updateSettings(patch: Partial<PluginSettings>): Promise<void> {
		return this.enqueueSettings(async () => {
			const before = this.settings;
			const after: PluginSettings = { ...before, ...patch };
			// Saved first: when that fails nothing changes, so the tab, the disk and the running sync agree.
			await this.persist(after);
			this.settings = after;
			await this.applySettings(before, after);
		});
	}

	/** Puts new settings into effect: logging, exclusions, the folder, a cycle. */
	private async applySettings(before: PluginSettings, after: PluginSettings): Promise<void> {
		const binding = this.state.getBinding();
		const effects = settingsEffects(before, after, {
			vaultName: this.vaultName,
			linkedName: binding?.vaultFolderName ?? null,
			linkedId: binding?.vaultFolderId ?? null,
		});
		if (effects.logging) this.logger.setDebug(after.debugLogging);
		if (effects.exclusions) this.compileExclusions();
		if (effects.scope) this.engine.markLocalDirty();
		if (effects.remoteFolder && !this.unloaded) {
			// Between cycles: a running cycle must not keep writing into the old folder's state.
			await this.controller.runExclusive(() => {
				this.engine.resetBinding();
				return Promise.resolve();
			});
		}
		if (effects.sync) this.controller.settingsChanged();
		this.notifyHost();
	}

	/** Uses settings read from data.json (changed elsewhere, or fixed by the user). */
	private adoptSettings(data: unknown, adoptTokens: boolean): Promise<void> {
		const migrated = migrateSettings(data, { mobile: Platform.isMobile });
		return this.enqueueSettings(async () => {
			const before = this.settings;
			this.settingsProblemText = null;
			this.settings = migrated.settings;
			const { refreshToken, legacyRefreshToken } = migrated.tokens;
			if (adoptTokens) {
				this.tokenStore.migrate(refreshToken);
				this.legacyTokenStore.migrate(legacyRefreshToken);
			}
			await this.applySettings(before, migrated.settings);
			// An older format, or a token in the file: written back in the current form, without it.
			if (migrated.changed || refreshToken || legacyRefreshToken) await this.persist();
		});
	}

	/**
	 * Once this device is linked to a folder, the link goes into the settings:
	 * - the folder's name (after the first link only, while the name is
	 *   empty): from then on renaming the vault, or resetting the sync state
	 *   (which forgets the link), never moves this device to another folder;
	 * - the folder's id as approved to join (K7), for this install only: a
	 *   device that loses the link (Reset sync state, an unreadable state file,
	 *   an older Synx) links again to the folder it already synced with,
	 *   without asking. A folder this install was never linked to is still
	 *   asked about, also when data.json came from another vault or device.
	 */
	private recordBinding(): void {
		if (this.unloaded || this.settingsProblemText !== null) return;
		const binding = this.state.getBinding();
		if (!binding) return;
		const patch: Partial<PluginSettings> = {};
		if (this.settings.remoteVaultName === "") patch.remoteVaultName = binding.vaultFolderName;
		if (this.settings.joinApprovedFolderId !== binding.vaultFolderId || this.settings.joinApprovedBy !== this.installId) {
			patch.joinApprovedFolderId = binding.vaultFolderId;
			patch.joinApprovedBy = this.installId;
		}
		if (!Object.keys(patch).length) return;
		// Once per link and session: status changes while the save runs must not save again,
		// and a failed save is not retried on every progress tick.
		const key = `${binding.vaultFolderId}/${binding.vaultFolderName}`;
		if (this.bindingRecorded === key) return;
		this.bindingRecorded = key;
		this.updateSettings(patch).catch((error: unknown) =>
			this.logger.warn(`Could not record the linked folder in the settings: ${errorMessage(error)}`),
		);
	}

	// ------------------------------------------------------------------ helpers

	private isHot(path: string): boolean {
		return this.hot.isHot(path) || this.isInFileEditor(path);
	}

	/**
	 * Whether `path` is open in a canvas, base or plugin editor the user is in:
	 * the tab in front, or the focused view (also in a sidebar, which
	 * `getMostRecentLeaf` skips). Those views keep unsaved changes in memory and
	 * report no keystrokes, so a download could replace the file under them.
	 * Views open elsewhere are not counted: they would never get updates.
	 */
	private isInFileEditor(path: string): boolean {
		const { workspace } = this.app;
		return fileEditorPath(workspace.getMostRecentLeaf()?.view) === path || fileEditorPath(workspace.getActiveViewOfType(TextFileView)) === path;
	}

	private emit(status: SyncStatus): void {
		this.paintIndicator(status);
		for (const listener of this.listeners) listener(status, false);
		this.recordBinding();
	}

	/** Something besides the status changed (sign-in, import, settings): views rebuild. */
	private notifyHost(): void {
		if (!this.built) return;
		const status = this.controller.getStatus();
		this.paintIndicator(status);
		for (const listener of this.listeners) listener(status, true);
	}

	/** An unreadable settings file needs the user also while sync goes on: it counts for the badge. */
	private paintIndicator(status: SyncStatus): void {
		this.indicator?.update(status, this.settingsProblemText !== null);
	}

	/** Whether a settings problem found now stops sync from starting or comes up while it runs. */
	private settingsContext(): "startup" | "running" {
		return this.syncStarted ? "running" : "startup";
	}

	private openPanel(): void {
		if (this.ready) void this.activateView();
	}

	private async activateView(): Promise<SyncView | null> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(SYNC_VIEW_TYPE)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (!leaf) return null;
			await leaf.setViewState({ type: SYNC_VIEW_TYPE, active: true });
		}
		// Since Obsidian 1.7.2 a view in the background loads only when needed, and revealLeaf
		// resolves once it has loaded. Older versions load every view at once: there it returns nothing.
		if (requireApiVersion("1.7.2")) await workspace.revealLeaf(leaf);
		else (workspace as unknown as { revealLeaf(leaf: WorkspaceLeaf): void }).revealLeaf(leaf);
		return leaf.view instanceof SyncView ? leaf.view : null;
	}

	private async showInPanel(message: string): Promise<void> {
		(await this.activateView())?.showMessage(message);
	}

	/** Every file and folder name the log may mention, for the anonymised copy. */
	private knownPaths(): Set<string> {
		const paths = new Set<string>();
		for (const file of this.app.vault.getAllLoadedFiles()) if (file.path && file.path !== "/") paths.add(file.path);
		for (const path of this.state.snapshot().keys()) paths.add(path);
		const status = this.controller.getStatus();
		for (const deletion of status.heldDeletions) paths.add(deletion.path);
		for (const problem of status.problems) paths.add(problem.path);
		for (const path of status.tooLarge) paths.add(path);
		for (const conflict of status.conflicts) paths.add(conflict.path).add(conflict.copy);
		for (const warning of status.warnings) {
			for (const key of ["path", "name", "otherPath", "target"] as const) {
				const value = (warning as Partial<Record<typeof key, unknown>>)[key];
				if (typeof value === "string" && value) paths.add(value);
			}
		}
		paths.add(this.vaultName).add(this.remoteName());
		const binding = this.state.getBinding();
		if (binding) paths.add(binding.vaultFolderName);
		return paths;
	}

	// ------------------------------------------------------------------ SyncHost / SettingsHost

	getStatus(): SyncStatus {
		return this.controller.getStatus();
	}

	subscribe(listener: StatusListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	account(): DriveAbout | null {
		return this.engine.signedInAs;
	}

	isLoggedIn(): boolean {
		return this.tokenStore.get().trim().length > 0;
	}

	tokenStorage(): TokenStorageKind {
		return this.tokenStore.kind;
	}

	binding(): RemoteBinding | null {
		return this.state.getBinding();
	}

	startupFailed(): boolean {
		return this.startupError !== null;
	}

	retryStartup(): void {
		if (this.startupError !== null) this.launch();
	}

	settingsProblem(): string | null {
		return this.settingsProblemText;
	}

	openSettings(tab?: string, focus?: SettingsFocus): void {
		this.pendingFocus = focus ?? null;
		const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
		setting?.open();
		setting?.openTabById(tab ?? this.manifest.id);
		// When the tab was open already, it was not displayed again.
		if (focus) this.settingsTab?.applyPendingFocus();
	}

	consumeSettingsFocus(): SettingsFocus | null {
		const focus = this.pendingFocus;
		this.pendingFocus = null;
		return focus;
	}

	reviewDeletions(): void {
		const status = this.controller.getStatus();
		// Exactly these are decided: deletions held after the dialog opened stay held.
		const reviewed = status.heldDeletions;
		if (!reviewed.length) return;
		new DeletionReviewModal(this.app, reviewed, status.holdReason, (decision) => {
			if (decision === "delete") this.controller.approveHeldDeletions(reviewed);
			else if (decision === "restore") this.controller.restoreHeldDeletions(reviewed);
		}).open();
	}

	/**
	 * Copies the debug log. File and folder names are replaced by short codes
	 * unless `withFileNames`: the default copy goes into public bug reports.
	 */
	async copyDebugLog(withFileNames = false): Promise<boolean> {
		const status = this.controller.getStatus();
		const s = this.settings;
		// Never anonymised: a vault named like a word in it would hide that word.
		const version = `${this.manifest.name} ${this.manifest.version} · Obsidian ${apiVersion} · ${Platform.isMobile ? "mobile" : "desktop"}${Platform.isWin ? " (Windows)" : ""}`;
		const body = [
			`Phase: ${status.phase}${status.reason ? ` (${status.reason})` : ""} – ${status.message}`,
			`Auto sync: ${s.autoSync}, poll ${s.pollIntervalSec} s, attachments ${s.syncAttachments}, max ${s.maxFileSizeMB} MB, ${s.excludedPaths.length} exclusion rules`,
			`Tracked files: ${this.state.size}, sign-in kept in: ${this.tokenStore.kind}`,
			withFileNames ? "File names: included" : "File names: replaced by short codes (the same name has the same code in this log)",
			"",
			this.logger.format(),
		].join("\n");
		const text = `${version}\n${withFileNames ? body : this.anonymizer.anonymize(body, this.knownPaths())}`;
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			return false;
		}
	}

	signInAvailable(): boolean {
		return this.oauth.configured;
	}

	signInState(): SignInState {
		return this.signIn.state();
	}

	startSignIn(): Promise<void> {
		return this.signIn.start();
	}

	cancelSignIn(): void {
		this.signIn.cancel();
	}

	signOut(): Promise<void> {
		return this.signIn.signOut();
	}

	disconnectGoogle(): Promise<ActionResult> {
		return this.signIn.disconnect();
	}

	/**
	 * Replaces this device's sign-in ("" signs out). Stored at once, so quitting
	 * during a cycle cannot undo it; the session switches between cycles, so no
	 * cycle runs with half of the old session (see AccountSession).
	 */
	private replaceToken(token: string): Promise<void> {
		return this.signInSession.replace(token);
	}

	// ------------------------------------------------------------------ the move from Google Drive Sync

	/**
	 * Offers the move once per start: while the old plugin is enabled, or its
	 * files wait to be imported on a device that has not synced with Synx yet.
	 * After that the Sync panel and settings remind instead of a window.
	 */
	private async offerMove(): Promise<void> {
		if (this.moveOffered || !this.built) return;
		this.moveOffered = true;
		await this.stateLoaded;
		if (this.unloaded || !this.signInAvailable() || this.settingsProblemText !== null) return;
		const pluginOn = await this.checkLegacyPlugin();
		if (this.unloaded) return;
		if (pluginOn || (this.settings.legacyImport === "pending" && this.state.size === 0)) this.openMove();
	}

	/** Something is left to move: the old plugin is on, or its files are not imported. */
	moveWanted(): boolean {
		return this.legacyPluginEnabled() || this.settings.legacyImport === "pending";
	}

	/** A move was started and has not finished (it may have stopped on an error). */
	moveActive(): boolean {
		return this.move?.isActive() ?? false;
	}

	/** Opens the move window: the move under way, or a new one. */
	openMove(): void {
		if (!this.built || this.unloaded || this.moveModal) return;
		if (!this.move || (this.move.state().stage === "done" && this.moveWanted())) this.move = this.createMove();
		const modal = new MoveModal(this.app, this, this.move, () => {
			if (this.moveModal === modal) this.moveModal = null;
			this.notifyHost();
		});
		this.moveModal = modal;
		modal.open();
	}

	private createMove(): MoveFlow {
		return new MoveFlow({
			logger: this.logger,
			isUnloaded: () => this.unloaded,
			isLegacyPluginEnabled: () => this.checkLegacyPlugin(),
			disableLegacyPlugin: () => this.disableOldPlugin(),
			isLoggedIn: () => this.isLoggedIn(),
			signInState: () => this.signIn.state(),
			startSignIn: () => this.startSignIn(),
			inspectRemote: () => this.inspectRemote(),
			linkRemote: (create) => this.linkRemote(create),
			approveJoin: (folderId) => this.approveJoin(folderId),
			hasSynced: () => this.state.size > 0,
			legacyInfo: () => this.legacy.info(),
			importLegacy: (token, onProgress) => this.legacy.run(token, onProgress),
			dismissLegacyImport: () => this.legacy.dismiss(),
			removeLastSync: () => this.removeLegacyLastSync(),
			cleanLegacyFiles: () => this.cleanLegacyFiles(),
			syncOnce: (onProgress) => this.syncOnce(onProgress),
			onChange: () => this.notifyHost(),
		});
	}

	private async disableOldPlugin(): Promise<boolean> {
		const off = await disableLegacyPlugin(this.app);
		if (off) this.logger.info(`Turned off ${LEGACY_PLUGIN_NAME} for the move to Synx`);
		// Tells the views now; the start of sync notices within a few seconds.
		await this.checkLegacyPlugin();
		return off;
	}

	legacyPluginInstalled(): Promise<boolean> {
		return isLegacyPluginInstalled(this.app);
	}

	async uninstallLegacyPlugin(): Promise<boolean> {
		const removed = await uninstallLegacyPlugin(this.app);
		if (removed) this.logger.info(`Uninstalled ${LEGACY_PLUGIN_NAME}`);
		await this.checkLegacyPlugin();
		this.notifyHost();
		return removed;
	}

	/** Where this vault stands on Google Drive, without linking anything. */
	private async inspectRemote(): Promise<RemoteInspection> {
		try {
			return await this.controller.runExclusive(() => this.engine.inspect(this.engineConfig()));
		} catch (thrown) {
			throw new Error(`Could not look on Google Drive: ${errorMessage(toSyncError(thrown, "network"))}`, { cause: thrown });
		}
	}

	/** Links the vault to its folder (`create`: making it when missing), or says what stands in the way. */
	private async linkRemote(create: boolean): Promise<RemoteInspection> {
		const name = effectiveRemoteName(this.settings.remoteVaultName, this.vaultName);
		try {
			await this.controller.runExclusive(() => this.engine.bind(this.engineConfig(), create));
			this.notifyHost();
			return { kind: "linked", name };
		} catch (thrown) {
			if (thrown instanceof JoinCheckPending) return { kind: "checking", name, dueAt: thrown.dueAt };
			const error = toSyncError(thrown, "network");
			if (error.reason === "remote-vault-missing") return { kind: "missing", name };
			const details = error.details;
			if (error.reason === "confirm-join" && details && typeof details.folderId === "string") {
				return {
					kind: "exists",
					name: typeof details.name === "string" ? details.name : name,
					folderId: details.folderId,
					files: typeof details.files === "number" ? details.files : 0,
					createdTime: typeof details.createdTime === "string" ? details.createdTime : "",
				};
			}
			throw new Error(`Could not link the folder on Google Drive: ${errorMessage(error)}`, { cause: thrown });
		}
	}

	/** One sync, with its progress; waits for sync to have started (it waits for the old plugin to be off). */
	private async syncOnce(onProgress: (done: number, total: number) => void): Promise<{ ok: true } | { ok: false; message: string }> {
		for (let waited = 0; !this.syncStarted; waited += 500) {
			if (this.unloaded) return { ok: false, message: "Synx was turned off." };
			if (waited >= 60_000) return { ok: false, message: this.controller.getStatus().message || "Sync has not started." };
			await sleep(500);
		}
		const unsubscribe = this.subscribe((status) => {
			if (status.progress) onProgress(status.progress.done, status.progress.total);
		});
		try {
			if (await this.controller.syncNow()) return { ok: true };
			return { ok: false, message: this.controller.getStatus().message || "Sync did not finish." };
		} finally {
			unsubscribe();
		}
	}

	async approveJoin(folderId: string): Promise<void> {
		await this.updateSettings({ joinApprovedFolderId: folderId, joinApprovedBy: this.installId });
	}

	async createRemoteVault(): Promise<ActionResult> {
		try {
			await this.controller.runExclusive(() => this.engine.bind(this.engineConfig(), true));
			this.notifyHost();
			return { ok: true };
		} catch (thrown) {
			return { ok: false, message: `Could not create the folder: ${errorMessage(toSyncError(thrown))}` };
		}
	}

	async listRemoteVaults(): Promise<{ ok: true; names: string[] } | { ok: false; message: string }> {
		try {
			const all = (await this.drive.findFolders(ROOT_FOLDER_NAME, null)).filter((f) => f.name === ROOT_FOLDER_NAME);
			// A vault folder that happens to be named like the root is not a root.
			const ids = new Set(all.map((f) => f.id));
			const roots = all.filter((f) => !f.parents?.some((p) => ids.has(p)));
			const names = new Set<string>();
			for (const root of roots) {
				for (const child of await this.drive.listFolder(root.id)) {
					if (child.mimeType === FOLDER_MIME && !child.trashed) names.add(child.name);
				}
			}
			return { ok: true, names: [...names].sort((a, b) => a.localeCompare(b)) };
		} catch (thrown) {
			return { ok: false, message: `Could not look on Google Drive: ${errorMessage(toSyncError(thrown, "network"))}` };
		}
	}

	async resetSyncState(): Promise<void> {
		await this.controller.runExclusive(async () => {
			this.state.clear();
			this.engine.resetSession();
			await this.state.flush();
		});
		this.notifyHost();
	}

	async reloadSettingsFile(): Promise<void> {
		this.refuseWhenUnloaded();
		const read = await readSettingsFile(() => this.loadData(), this.app.vault.adapter, this.dataPath());
		if (read.kind === "corrupt") {
			this.settingsProblemText = settingsProblemMessage(read, this.settingsContext());
			this.notifyHost();
			throw new Error(`The settings file still cannot be read: ${read.error}`);
		}
		// The broken file was removed: start from the defaults.
		if (read.kind === "missing") return this.resetSettingsFile();
		await this.adoptSettings(read.data, true);
		this.logger.info("Reloaded the settings file");
		this.launch();
	}

	async resetSettingsFile(): Promise<void> {
		await this.enqueueSettings(async () => {
			const before = this.settings;
			const after = defaultSettings(Platform.isMobile);
			// Written over on purpose: the user chose to replace the unreadable file (the queue
			// refused this already if this instance was unloaded).
			await this.saveData(after);
			this.settingsProblemText = null;
			this.settings = after;
			await this.applySettings(before, after);
		});
		this.logger.info("Reset the settings to the defaults");
		this.launch();
	}

	// ------------------------------------------------------------------ moving from Google Drive Sync 0.9

	legacyImportPending(): boolean {
		return this.legacy.pending();
	}

	legacyImportStarted(): boolean {
		return this.settings.legacyImport === "pending" && this.settings.legacyImportSummary !== "";
	}

	/** The old plugin is enabled (as last checked; checked again every few seconds while asked). */
	legacyPluginEnabled(): boolean {
		if (Date.now() - this.legacyCheckedAt >= LEGACY_CHECK_MS) void this.checkLegacyPlugin();
		return this.legacyPluginActive;
	}

	legacyImportInfo(): LegacyImportInfo {
		return this.legacy.info();
	}

	dismissLegacyImport(): Promise<void> {
		return this.legacy.dismiss();
	}

	importLegacyFiles(token: string | null, onProgress: (done: number, total: number) => void): Promise<LegacyImportOutcome> {
		return this.legacy.run(token, onProgress);
	}

	/** Refuses while the old plugin runs: it would make the cleaned-up files or properties again. */
	private async requireLegacyPluginDisabled(why: string): Promise<void> {
		if (await this.checkLegacyPlugin()) throw new Error(`Disable ${LEGACY_PLUGIN_NAME} first (Settings → Community plugins): ${why}`);
	}

	async cleanLegacyFiles(): Promise<number> {
		await this.requireLegacyPluginDisabled("it still uses these files.");
		return cleanLegacyFiles(this.app, this.vaultPort);
	}

	async removeLegacyLastSync(): Promise<LastSyncRemoval> {
		await this.requireLegacyPluginDisabled("it adds the property again to every note it syncs.");
		return this.controller.runExclusive(() => removeLegacyLastSync(this.app));
	}
}
