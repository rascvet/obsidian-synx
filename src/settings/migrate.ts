import { LEGACY_REFRESH_URL, LEGACY_SIGN_IN_URL } from "../auth/legacyServer";
import { migrateLegacyBlacklist } from "../sync/exclusions";
import {
	LEGACY_IMPORT_STATES,
	MAX_FILE_SIZE_MB,
	MAX_IMPORT_DETAILS,
	POLL_INTERVAL,
	defaultSettings,
	type LegacyImportState,
	type PluginSettings,
} from "./types";

export interface MigrationResult {
	settings: PluginSettings;
	/** True when the stored data was not already a valid v2 object (caller should save). */
	changed: boolean;
	/** True when the data came from Google Drive Sync 0.9.x, the plugin Synx replaces. */
	fromLegacy: boolean;
	/**
	 * Tokens found in the data (the old plugin kept its token there, and so did
	 * Synx on Obsidian before 1.11.4). They are not part of the settings: the
	 * caller moves them to this device's token storage before saving the
	 * settings without them. Empty strings when absent.
	 */
	tokens: { refreshToken: string; legacyRefreshToken: string };
}

type Raw = Record<string, unknown>;

/** Drive ids: letters, digits, "-" and "_". */
const DRIVE_ID = /^[A-Za-z0-9_-]{10,}$/;
/** Install ids (random UUIDs, see getInstallId), with room for other printable forms. */
const INSTALL_ID = /^[\x21-\x7e]{16,200}$/;

function str(raw: Raw, key: string): string | undefined {
	const v = raw[key];
	return typeof v === "string" ? v : undefined;
}

function bool(raw: Raw, key: string): boolean | undefined {
	const v = raw[key];
	return typeof v === "boolean" ? v : undefined;
}

export function clampInt(value: unknown, bounds: { min: number; max: number; default: number }): number {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number.parseInt(value, 10) : NaN;
	if (!Number.isFinite(n)) return bounds.default;
	return Math.min(bounds.max, Math.max(bounds.min, Math.round(n)));
}

/**
 * One of the old plugin's server addresses, kept exactly as it was configured
 * (trimmed). Null when it was the default, so the default is resolved at use
 * time and never pinned in data.json. A configured value that is not a valid
 * address is kept too: the import then refuses to send the token, instead of
 * silently sending it to the default server the user had chosen not to use.
 */
function serverUrl(raw: Raw, key: string, defaultUrl: string): string | null {
	const value = str(raw, key)?.trim();
	if (!value || value === defaultUrl) return null;
	return value;
}

/**
 * Turns whatever `loadData()` returned (nothing, Google Drive Sync 0.9.x settings, v2 settings,
 * or garbage) into valid v2 settings. Pure; never throws.
 */
export function migrateSettings(data: unknown, options: { mobile: boolean } = { mobile: false }): MigrationResult {
	const defaults = defaultSettings(options.mobile);
	const raw: Raw = data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Raw) : {};
	const fromLegacy = raw.schemaVersion === undefined && Object.keys(raw).length > 0;

	let excluded: string[] = [];
	if (Array.isArray(raw.excludedPaths)) {
		excluded = raw.excludedPaths.filter((p): p is string => typeof p === "string").map((p) => p.trim()).filter(Boolean);
	} else if (Array.isArray(raw.blacklistPaths)) {
		// Google Drive Sync entries matched as substrings: keep that meaning (minus the empty-entry bug).
		excluded = migrateLegacyBlacklist(raw.blacklistPaths.filter((p): p is string => typeof p === "string"));
	}

	let pollIntervalSec = clampInt(raw.pollIntervalSec ?? raw.refreshTime, POLL_INTERVAL);
	// Google Drive Sync polled every 5 s by default; that listing load is what the change feed replaces.
	if (fromLegacy && pollIntervalSec < POLL_INTERVAL.default) pollIntervalSec = POLL_INTERVAL.default;

	const legacyId = str(raw, "legacyVaultFolderId") ?? str(raw, "vaultId") ?? "";
	const joinId = fromLegacy ? undefined : str(raw, "joinApprovedFolderId");
	const joinApprovedFolderId = joinId && DRIVE_ID.test(joinId) ? joinId : null;
	const joinBy = str(raw, "joinApprovedBy");

	// The old plugin's token belongs to its Google client: it can read the files
	// that plugin uploaded (the import), but it cannot be Synx's own sign-in.
	const token = str(raw, "refreshToken")?.trim() ?? "";
	const legacyToken = fromLegacy ? token : (str(raw, "legacyRefreshToken")?.trim() ?? "");
	const storedState = str(raw, "legacyImport");
	const legacyImport: LegacyImportState =
		!fromLegacy && storedState && (LEGACY_IMPORT_STATES as readonly string[]).includes(storedState)
			? (storedState as LegacyImportState)
			: legacyToken
				? "pending"
				: "none";
	const details = !fromLegacy && Array.isArray(raw.legacyImportDetails) ? raw.legacyImportDetails : [];

	const settings: PluginSettings = {
		schemaVersion: 2,
		autoSync: bool(raw, "autoSync") ?? defaults.autoSync,
		pollIntervalSec,
		syncAttachments: bool(raw, "syncAttachments") ?? defaults.syncAttachments,
		maxFileSizeMB: clampInt(raw.maxFileSizeMB, { ...MAX_FILE_SIZE_MB, default: defaults.maxFileSizeMB }),
		excludedPaths: excluded,
		remoteVaultName: str(raw, "remoteVaultName")?.trim() ?? "",
		joinApprovedFolderId,
		// Only with an approval to go with; an install id is at least 16 characters (getInstallId).
		joinApprovedBy: joinApprovedFolderId !== null && joinBy !== undefined && INSTALL_ID.test(joinBy) ? joinBy : null,
		confirmMassDeletion: bool(raw, "confirmMassDeletion") ?? defaults.confirmMassDeletion,
		debugLogging: bool(raw, "debugLogging") ?? bool(raw, "verboseLoggingToFile") ?? defaults.debugLogging,
		legacyRefreshUrl: serverUrl(raw, fromLegacy ? "refreshAccessTokenURL" : "legacyRefreshUrl", LEGACY_REFRESH_URL),
		legacySignInUrl: serverUrl(raw, fromLegacy ? "fetchRefreshTokenURL" : "legacySignInUrl", LEGACY_SIGN_IN_URL),
		legacyVaultFolderId: DRIVE_ID.test(legacyId) ? legacyId : "",
		legacyImport,
		legacyImportSummary: fromLegacy ? "" : (str(raw, "legacyImportSummary") ?? ""),
		legacyImportDetails: details.filter((d): d is string => typeof d === "string").slice(0, MAX_IMPORT_DETAILS),
	};

	const changed = JSON.stringify(sortKeys(raw)) !== JSON.stringify(sortKeys(settings as unknown as Raw));
	return {
		settings,
		changed,
		fromLegacy,
		tokens: { refreshToken: fromLegacy ? "" : token, legacyRefreshToken: legacyToken },
	};
}

function sortKeys(obj: Raw): Raw {
	const out: Raw = {};
	for (const key of Object.keys(obj).sort()) out[key] = obj[key];
	return out;
}
