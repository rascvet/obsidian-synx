import type { Refresher } from "../auth/TokenProvider";
import type { DriveClient } from "../drive/DriveClient";
import { SCOPE_REASON, SyncError, errorMessage, isSyncError, toSyncError } from "../net/errors";
import { MAX_IMPORT_DETAILS, type LegacyImportState, type PluginSettings } from "../settings/types";
import { isWebUrl, legacyServer, legacySignInUrl } from "../settings/values";
import { importLegacyFiles, type LegacyImportDeps, type LegacyImportResult, type SkipReason } from "../sync/LegacyImport";
import type { Logger } from "../util/logger";

/** Why a file was not brought over, in the user's words. */
export const SKIP_REASON: Record<SkipReason, string> = {
	absolute: "unsafe name",
	empty: "unsafe name",
	traversal: "unsafe name",
	hidden: "hidden file",
	"invalid-chars": "name not allowed on this system",
	"too-long": "name too long",
	"config-dir": "inside the Obsidian config folder",
	internal: "the old plugin's own sync journal",
	excluded: "excluded by your rules on this device",
	"too-large": "larger than the size limit on this device",
	unsyncable: "Google Docs file or no checksum",
	"name-taken": "the name is taken here by a folder or a file Obsidian does not list; the old version was not compared or copied",
};

/**
 * Skips the user can do something about (raise the limit, change a rule,
 * import on another device, free the name). While any remain, the import is
 * not finished: the old sign-in and the reminder stay, and the files are
 * listed, so nobody deletes the old Drive folder while it still holds them.
 */
const OPEN_SKIPS = new Set<SkipReason>(["too-large", "excluded", "invalid-chars", "too-long", "name-taken"]);

export function isOpenSkip(reason: SkipReason): boolean {
	return OPEN_SKIPS.has(reason);
}

const PLUGIN_ENABLED_MESSAGE =
	"Disable Google Drive Sync first (Settings → Community plugins), then import. While it is on, it moves the copies the import makes to the trash.";

/** The reason of an `auth` error that the old plugin's token server gave: it refused the old sign-in itself. */
export const LEGACY_TOKEN_REFUSED = "legacy-token-refused";

/**
 * Marks the old token server's refusals. Only those prove the old sign-in is
 * dead: Google Drive refusing an access token the server just issued (a 401,
 * a missing permission) is an `auth` error too, but the stored token may be
 * the only copy left and may still work, so it is not deleted for that.
 */
export function markLegacyRefusals(refresher: Refresher): Refresher {
	return async (refreshToken) => {
		try {
			return await refresher(refreshToken);
		} catch (thrown) {
			if (!isSyncError(thrown, "auth")) throw thrown;
			throw new SyncError("auth", thrown.message, {
				reason: LEGACY_TOKEN_REFUSED,
				...(thrown.status !== undefined ? { status: thrown.status } : {}),
				cause: thrown,
			});
		}
	};
}

/** How many of the old plugin's files went where in one import. */
export interface ImportCounts {
	/** Files found in the old plugin's folder. */
	found: number;
	added: number;
	/** Different from the file here: saved next to it as a conflict copy. */
	keptBoth: number;
	/** Already here with the same content (or only the old `lastSync` line differs). */
	identical: number;
	/** Not brought over yet: failed, or skipped for a reason the user can fix. */
	left: number;
}

export type LegacyImportOutcome = { ok: true; complete: boolean; counts: ImportCounts } | { ok: false; message: string };

/** What the settings show about the import. */
export interface LegacyImportInfo {
	state: LegacyImportState;
	summary: string;
	details: readonly string[];
	hasToken: boolean;
	/**
	 * Google Drive refused the stored old sign-in in the last attempt (it is
	 * kept: the old server did not refuse it). The settings offer to paste a
	 * new one in its place.
	 */
	tokenRefused: boolean;
	/** The old plugin is still enabled: the import waits, since its sync would trash the copies. */
	pluginEnabled: boolean;
	/** Where the old sign-in token is sent, shown before it is. */
	server: ReturnType<typeof legacyServer>;
	/** The old plugin's sign-in page; null when its configured address is not a web address. */
	signInUrl: string | null;
	/** Synx has synced this vault already: files deleted or renamed since come back with the import. */
	synced: boolean;
}

export interface LegacyMigrationDeps {
	logger: Logger;
	/** The old plugin's sign-in (kept outside data.json). */
	tokens: { get(): string; set(token: string): void };
	settings(): Readonly<PluginSettings>;
	saveSettings(patch: Partial<PluginSettings>): Promise<void>;
	/** Runs between sync cycles. */
	runExclusive<T>(task: () => Promise<T>): Promise<T>;
	isUnloaded(): boolean;
	isLegacyPluginEnabled(): Promise<boolean>;
	/** The last known answer of `isLegacyPluginEnabled`, for rendering. */
	legacyPluginEnabledNow(): boolean;
	hasSynced(): boolean;
	/** A Drive client signed in through the old plugin's token server. */
	makeDrive(refreshToken: string, refreshUrl: string): DriveClient;
	importOptions(): Pick<LegacyImportDeps, "vault" | "vaultName" | "folderIdHint" | "isExcluded" | "maxFileSize" | "windowsPaths">;
	/** Import state changed: the UI re-renders. */
	onChange(): void;
	/**
	 * The import is complete or not needed: removes the old plugin's sign-in
	 * from its own data.json, unless the old plugin is enabled. Never throws.
	 */
	forgetPluginToken?: () => Promise<void>;
	importFiles?: (deps: LegacyImportDeps) => Promise<LegacyImportResult>;
	now?: () => number;
}

/** Bringing over the files Google Drive Sync 0.9.x uploaded, end to end. */
export class LegacyMigration {
	private readonly importFiles: (deps: LegacyImportDeps) => Promise<LegacyImportResult>;
	private readonly now: () => number;
	/** See `LegacyImportInfo.tokenRefused`; for this session only. */
	private tokenRefused = false;

	constructor(private readonly deps: LegacyMigrationDeps) {
		this.importFiles = deps.importFiles ?? importLegacyFiles;
		this.now = deps.now ?? Date.now;
	}

	pending(): boolean {
		return this.deps.settings().legacyImport === "pending";
	}

	info(): LegacyImportInfo {
		const s = this.deps.settings();
		const signIn = legacySignInUrl(s);
		return {
			state: s.legacyImport,
			summary: s.legacyImportSummary,
			details: s.legacyImportDetails,
			hasToken: this.deps.tokens.get().trim().length > 0,
			tokenRefused: this.tokenRefused,
			pluginEnabled: this.deps.legacyPluginEnabledNow(),
			server: legacyServer(s),
			signInUrl: isWebUrl(signIn) ? signIn : null,
			synced: this.deps.hasSynced(),
		};
	}

	/** Not needed (done on another device, or nothing to bring over): the old sign-in is dropped. */
	async dismiss(): Promise<void> {
		await this.deps.saveSettings({ legacyImport: "dismissed" });
		this.deps.tokens.set("");
		this.tokenRefused = false;
		this.deps.onChange();
		await this.deps.forgetPluginToken?.();
	}

	/**
	 * Imports the old plugin's files. `pasted` is a freshly pasted old sign-in
	 * token, if any. Refuses while the old plugin is enabled. Marks the import
	 * done (and drops the old sign-in) only when nothing was left behind that
	 * the user can still bring over.
	 */
	async run(pasted: string | null, onProgress: (done: number, total: number) => void): Promise<LegacyImportOutcome> {
		const { deps } = this;
		if (await deps.isLegacyPluginEnabled()) return { ok: false, message: PLUGIN_ENABLED_MESSAGE };
		const server = legacyServer(deps.settings());
		if (!server.ok) return { ok: false, message: server.message };
		if (pasted?.trim()) {
			deps.logger.addSecret(pasted.trim());
			deps.tokens.set(pasted.trim());
			this.tokenRefused = false;
			deps.onChange();
		}
		const refreshToken = deps.tokens.get().trim();
		if (!refreshToken) return { ok: false, message: "Paste the old sign-in token first." };
		const drive = deps.makeDrive(refreshToken, server.url);

		let result: LegacyImportResult;
		try {
			result = await deps.runExclusive(async () => {
				// Checked again when the task really starts: the old plugin may have been enabled meanwhile.
				if (await deps.isLegacyPluginEnabled()) throw new SyncError("local", PLUGIN_ENABLED_MESSAGE, { reason: "legacy-plugin-enabled" });
				return this.importFiles({ ...deps.importOptions(), drive, logger: deps.logger, shouldStop: () => deps.isUnloaded(), onProgress });
			});
		} catch (thrown) {
			if (deps.isUnloaded()) return this.cutShort();
			return { ok: false, message: this.failureMessage(toSyncError(thrown, "network"), server.host) };
		}
		// Stopped because Synx was unloaded: a newer instance may already have read the
		// settings and the old sign-in. This one writes neither, so the import stays as it
		// was (pending) and the next instance runs it again where it stopped.
		if (deps.isUnloaded()) return this.cutShort();

		if (!result.folders) {
			return {
				ok: false,
				message: `No folder "${deps.importOptions().vaultName}" from the old plugin was found in that Google account. Was the old plugin signed in with another account, or was the vault renamed?`,
			};
		}
		const open = result.skipped.filter((s) => isOpenSkip(s.reason));
		const complete = !result.stopped && result.failed.length === 0 && open.length === 0;
		await deps.saveSettings({
			legacyImport: complete ? "done" : "pending",
			legacyImportSummary: summarize(result, open.length, complete, this.now()),
			legacyImportDetails: details(result),
		});
		this.tokenRefused = false;
		// Kept while files are left behind: importing again needs no new token.
		if (complete) deps.tokens.set("");
		deps.onChange();
		if (complete) await deps.forgetPluginToken?.();
		const counts: ImportCounts = {
			found: result.total,
			added: result.added,
			keptBoth: result.keptBoth.length,
			identical: result.identical,
			left: open.length + result.failed.length,
		};
		return { ok: true, complete, counts };
	}

	private cutShort(): LegacyImportOutcome {
		this.deps.logger.info("The import from Google Drive Sync stopped because Synx was unloaded; nothing was saved");
		return { ok: false, message: "Synx was turned off or reloaded during the import. Run it again to finish." };
	}

	private failureMessage(error: SyncError, host: string): string {
		const { deps } = this;
		if (error.reason === "legacy-plugin-enabled") return PLUGIN_ENABLED_MESSAGE;
		deps.logger.warn(`Import from Google Drive Sync failed: ${error.message}`);
		if (error.kind === "auth") {
			const page = this.info().signInUrl;
			const where = page ? ` from the old plugin's sign-in page (${new URL(page).host})` : "";
			if (error.reason === LEGACY_TOKEN_REFUSED) {
				// The old server refused the token itself: it no longer works. Ask for a fresh one,
				// from the server it belongs to.
				deps.tokens.set("");
				this.tokenRefused = false;
				deps.onChange();
				return `The old sign-in no longer works. Get a new token${where} and paste it.`;
			}
			// Google Drive refused the access the old server handed out. The token is kept (it may
			// be the only copy, and it may work again), and a new one can be pasted in its place.
			this.tokenRefused = true;
			deps.onChange();
			if (error.reason === SCOPE_REASON) {
				return `Google Drive did not let the old sign-in read files. Get a new token${where}, allow access to Google Drive there, and paste it.`;
			}
			return `Google Drive did not accept the old sign-in. Try again later, or get a new token${where} and paste it.`;
		}
		if (error.kind === "network" || error.kind === "timeout" || error.kind === "server" || error.kind === "rate-limit") {
			return `Could not reach Google Drive or the old sign-in server (${host}). Try again later.`;
		}
		return `Import failed: ${errorMessage(error)}`;
	}
}

function summarize(result: LegacyImportResult, open: number, complete: boolean, now: number): string {
	const parts = [
		`${result.total} files found`,
		`${result.added} added`,
		`${result.keptBoth.length} kept next to yours as conflict copies`,
		`${result.identical} already here`,
	];
	if (result.stubs) parts.push(`${result.stubs} empty ignored`);
	if (open) parts.push(`${open} not brought over`);
	const permanent = result.skipped.length - open;
	if (permanent) parts.push(`${permanent} skipped`);
	if (result.failed.length) parts.push(`${result.failed.length} failed`);
	let next: string;
	if (complete) next = "Synx uploads the new files with the next sync. Check the added files in the list below.";
	else if (result.stopped) next = "It stopped before the end: run it again to finish.";
	else
		next =
			"Some files are not here yet (see the list). Fix what it says and import again, or import on another device. " +
			"Keep the old Google Drive folder until then.";
	return `Last import ${new Date(now).toLocaleString()}: ${parts.join(", ")}. ${next}`;
}

/** Per-file lines, what needs the user first; capped, with a line saying how many more there were. */
function details(result: LegacyImportResult): string[] {
	const lines = [
		...result.failed.map((f) => `${f.path}: failed – ${f.message}`),
		...result.skipped.filter((s) => isOpenSkip(s.reason)).map((s) => `${s.path}: not brought over – ${SKIP_REASON[s.reason]}`),
		...result.keptBoth.map((k) => `${k.path}: kept both – the old version is "${k.copy}"`),
		...result.skipped.filter((s) => !isOpenSkip(s.reason)).map((s) => `${s.path}: skipped – ${SKIP_REASON[s.reason]}`),
		...result.addedPaths.map((path) => `${path}: added`),
	];
	if (lines.length <= MAX_IMPORT_DETAILS) return lines;
	const shown = lines.slice(0, MAX_IMPORT_DETAILS - 1);
	shown.push(`…and ${lines.length - shown.length} more`);
	return shown;
}
