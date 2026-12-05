/** Small, pure rules behind the settings fields. Every setting-derived value is worked out here, once. */
import { LEGACY_REFRESH_URL, LEGACY_SIGN_IN_URL } from "../auth/legacyServer";
import { extensionOf } from "../util/paths";
import type { PluginSettings } from "./types";

/** Notes; everything else is an attachment. */
const NOTE_EXTENSIONS = new Set(["md", "canvas", "base"]);

/**
 * The Google Drive folder name a setting stands for: the custom name, else
 * the folder this device is already linked to, else the vault name. The
 * linked folder wins over the vault name so that renaming the vault does not
 * move this device to another folder (and away from the other devices).
 */
export function effectiveRemoteName(name: string, vaultName: string, linkedName: string | null = null): string {
	return name.trim() || linkedName || vaultName;
}

/** Why a folder name cannot be used, or null when it can. */
export function remoteNameProblem(name: string): string | null {
	if (/[/\\]/.test(name)) return "The name cannot contain slashes.";
	if (name.trim() === "." || name.trim() === "..") return "Choose another name.";
	return null;
}

/** A whole number typed into a settings field, or null when it is not one within `bounds`. */
export function parseWholeNumber(value: string, bounds: { min: number; max: number }): number | null {
	const text = value.trim();
	if (!/^[+-]?\d+$/.test(text)) return null;
	const n = Number(text);
	return Number.isSafeInteger(n) && n >= bounds.min && n <= bounds.max ? n : null;
}

/** Notes (Markdown, canvas, bases) sync always; other files only with "Sync attachments". */
export function isNote(path: string): boolean {
	return NOTE_EXTENSIONS.has(extensionOf(path));
}

/** Whether the attachment setting leaves `path` out. */
export function excludedAsAttachment(path: string, settings: Pick<PluginSettings, "syncAttachments">): boolean {
	return !settings.syncAttachments && !isNote(path);
}

export function maxFileSizeBytes(settings: Pick<PluginSettings, "maxFileSizeMB">): number {
	return settings.maxFileSizeMB * 1024 * 1024;
}

/** An absolute http(s) address: what the old plugin accepted for its servers. */
export function isWebUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:";
	} catch {
		return false;
	}
}

/** The old plugin's token server: the one it was configured with, else its default. */
export function legacyRefreshUrl(settings: Pick<PluginSettings, "legacyRefreshUrl">): string {
	return settings.legacyRefreshUrl ?? LEGACY_REFRESH_URL;
}

/** The old plugin's sign-in page: the one it was configured with, else its default. */
export function legacySignInUrl(settings: Pick<PluginSettings, "legacySignInUrl">): string {
	return settings.legacySignInUrl ?? LEGACY_SIGN_IN_URL;
}

/**
 * Where the old sign-in token goes when importing, for the user to see before
 * it is sent: the server's host name and whether the connection is encrypted.
 * A configured value that is not a web address is a problem, never replaced
 * by the default server (the token would go somewhere the user did not choose).
 */
export function legacyServer(
	settings: Pick<PluginSettings, "legacyRefreshUrl">,
): { ok: true; url: string; host: string; encrypted: boolean; custom: boolean } | { ok: false; message: string } {
	const url = legacyRefreshUrl(settings);
	if (!isWebUrl(url)) {
		return {
			ok: false,
			message: `The old plugin was set up with the token server address "${url}", which is not a web address. Synx does not send the old sign-in anywhere else.`,
		};
	}
	const parsed = new URL(url);
	return { ok: true, url, host: parsed.host, encrypted: parsed.protocol === "https:", custom: settings.legacyRefreshUrl !== null };
}

/** Keys whose values differ between two versions of the settings (lists compared by content). */
export function changedSettings(before: Readonly<PluginSettings>, after: Readonly<PluginSettings>): Set<keyof PluginSettings> {
	const changed = new Set<keyof PluginSettings>();
	for (const key of Object.keys(after) as (keyof PluginSettings)[]) {
		const a: unknown = before[key];
		const b: unknown = after[key];
		const same = Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b;
		if (!same) changed.add(key);
	}
	return changed;
}

/** What a settings change means for the running sync. */
export interface SettingsEffects {
	/** Debug logging was switched. */
	logging: boolean;
	/** The exclusion rules changed: compile them again. */
	exclusions: boolean;
	/** Which files are synced changed: the vault is scanned again. */
	scope: boolean;
	/** The settings now lead to another Google Drive folder: it is looked up again before the next cycle. */
	remoteFolder: boolean;
	/** Worth a cycle now. */
	sync: boolean;
}

/** Settings that change which files are synced. */
const SCOPE_SETTINGS = new Set<keyof PluginSettings>(["syncAttachments", "maxFileSizeMB", "excludedPaths"]);
/** Settings the scheduler or a cycle reads, besides the scope, the folder and the join approval. */
const CYCLE_SETTINGS = new Set<keyof PluginSettings>(["autoSync", "pollIntervalSec", "confirmMassDeletion"]);

/**
 * The effects of going from `before` to `after`. A folder name that still
 * leads to the same folder (empty vs. the linked name, say) changes nothing,
 * and neither does approving the folder this device is linked to already:
 * recording the link in the settings must not start a cycle or look the
 * folder up again.
 */
export function settingsEffects(
	before: Readonly<PluginSettings>,
	after: Readonly<PluginSettings>,
	names: { vaultName: string; linkedName: string | null; linkedId?: string | null },
): SettingsEffects {
	const changed = changedSettings(before, after);
	const scope = [...SCOPE_SETTINGS].some((key) => changed.has(key));
	const remoteFolder =
		changed.has("remoteVaultName") &&
		effectiveRemoteName(before.remoteVaultName, names.vaultName, names.linkedName) !==
			effectiveRemoteName(after.remoteVaultName, names.vaultName, names.linkedName);
	// A join the user just approved (also one that only becomes this install's) is worth a
	// cycle; recording the folder already linked is not.
	const joinApproved =
		(changed.has("joinApprovedFolderId") || changed.has("joinApprovedBy")) && after.joinApprovedFolderId !== (names.linkedId ?? null);
	return {
		logging: changed.has("debugLogging"),
		exclusions: changed.has("excludedPaths"),
		scope,
		remoteFolder,
		sync: scope || remoteFolder || joinApproved || [...CYCLE_SETTINGS].some((key) => changed.has(key)),
	};
}
