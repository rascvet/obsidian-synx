import { describe, expect, it } from "vitest";
import { LEGACY_REFRESH_URL, LEGACY_SIGN_IN_URL } from "../src/auth/legacyServer";
import { clampInt, migrateSettings } from "../src/settings/migrate";
import {
	LEGACY_IMPORT_STATES,
	MAX_FILE_SIZE_MB,
	MAX_IMPORT_DETAILS,
	POLL_INTERVAL,
	defaultSettings,
	type LegacyImportState,
	type PluginSettings,
} from "../src/settings/types";

const desktop = { mobile: false };
const mobile = { mobile: true };

const SETTINGS_KEYS: (keyof PluginSettings)[] = [
	"schemaVersion",
	"autoSync",
	"pollIntervalSec",
	"syncAttachments",
	"maxFileSizeMB",
	"excludedPaths",
	"remoteVaultName",
	"joinApprovedFolderId",
	"joinApprovedBy",
	"confirmMassDeletion",
	"debugLogging",
	"legacyRefreshUrl",
	"legacySignInUrl",
	"legacyVaultFolderId",
	"legacyImport",
	"legacyImportSummary",
	"legacyImportDetails",
];

const LEGACY_TOKEN = "1//0gLegacyRefreshToken-abc_123";

/** A data.json as written by Google Drive Sync 0.9.x (see the old driveValues interface). */
function legacyDataJson(): Record<string, unknown> {
	return {
		refreshToken: LEGACY_TOKEN,
		accessToken: "ya29.a0AfB_legacy-access-token",
		accessTokenExpiryTime: "2024-05-01T10:00:00.000Z",
		refreshAccessTokenURL: LEGACY_REFRESH_URL,
		fetchRefreshTokenURL: LEGACY_SIGN_IN_URL,
		validToken: true,
		vaultId: "1AbCdEfGhIjKlMnOpQrStUvWxYz012345",
		vaultInit: true,
		filesList: [
			{ id: "1x", name: "Notes/Idea.md", mimeType: "text/markdown", modifiedTime: "2024-05-01T09:00:00.000Z" },
			{ id: "2y", name: "Attachments/a.png", mimeType: "image/png", modifiedTime: "2024-05-01T09:00:00.000Z" },
		],
		rootFolderId: "0AbCdEfGhIjKlUk9PVA",
		refresh: false,
		refreshTime: "5",
		autoRefreshBinaryFiles: "1",
		errorLoggingToFile: false,
		verboseLoggingToFile: true,
		blacklistPaths: ["Templates", " Private/Journal", "", "Templates "],
		forceFocus: false,
		removeMergeNotifsSettings: true,
	};
}

/** Settings as Synx writes them (what saveData stores), with every field set. */
function v2Custom(): PluginSettings {
	return {
		schemaVersion: 2,
		autoSync: false,
		pollIntervalSec: 10,
		syncAttachments: false,
		maxFileSizeMB: 1024,
		excludedPaths: ["Templates", "# comment", "contains:draft"],
		remoteVaultName: "My Vault",
		joinApprovedFolderId: "1AbCdEfGhIjKlMnOp",
		joinApprovedBy: "0f8c6a52-2a7e-4b1e-9d38-5f0e2c1b7a90",
		confirmMassDeletion: false,
		debugLogging: true,
		legacyRefreshUrl: "https://auth.example.org/refresh",
		legacySignInUrl: "http://192.168.1.5:3000/auth",
		legacyVaultFolderId: "0B_xyz-ABC123",
		legacyImport: "dismissed",
		legacyImportSummary: "Last import: 3 added.",
		legacyImportDetails: ["Notes/a.md: added", "big.bin: not brought over – larger than the size limit"],
	};
}

describe("migrateSettings: empty or garbage input", () => {
	it.each<[string, unknown]>([
		["undefined", undefined],
		["null", null],
		["empty object", {}],
		["number", 42],
		["string", "{\"refreshToken\":\"x\"}"],
		["boolean", true],
		["empty array", []],
		["array", [1, 2, 3]],
		["array of objects", [{ refreshToken: "x" }]],
	])("returns defaults for %s", (_label, input) => {
		const result = migrateSettings(input, desktop);
		expect(result.settings).toStrictEqual(defaultSettings(false));
		expect(result.changed).toBe(true);
		expect(result.fromLegacy).toBe(false);
		expect(result.tokens).toEqual({ refreshToken: "", legacyRefreshToken: "" });
	});

	it("never throws on odd field types", () => {
		const weird = {
			schemaVersion: 2,
			refreshToken: 5,
			autoSync: "yes",
			pollIntervalSec: { n: 1 },
			syncAttachments: 1,
			maxFileSizeMB: [],
			excludedPaths: "Templates",
			blacklistPaths: [1, null, "ok"],
			remoteVaultName: 7,
			joinApprovedFolderId: ["x"],
			joinApprovedBy: 5,
			confirmMassDeletion: "false",
			debugLogging: null,
			legacyRefreshToken: ["x"],
			legacyRefreshUrl: 3,
			legacySignInUrl: {},
			legacyVaultFolderId: 12345678901,
			legacyImport: 1,
			legacyImportSummary: false,
			legacyImportDetails: "x",
		};
		const result = migrateSettings(weird, desktop);
		expect(result.settings).toStrictEqual({ ...defaultSettings(false), excludedPaths: ["contains:ok"] });
		expect(result.tokens).toEqual({ refreshToken: "", legacyRefreshToken: "" });
	});
});

describe("migrateSettings: Google Drive Sync 0.9.x data.json", () => {
	it("converts a realistic legacy file", () => {
		const result = migrateSettings(legacyDataJson(), desktop);
		expect(result.fromLegacy).toBe(true);
		expect(result.changed).toBe(true);
		expect(result.settings).toStrictEqual({
			schemaVersion: 2,
			autoSync: true,
			// "5" seconds was the 0.9.x default; anything below 30 becomes 30 (A15).
			pollIntervalSec: 30,
			syncAttachments: true,
			maxFileSizeMB: 50,
			// Empty entry dropped, entries trimmed and deduplicated, substring semantics kept (A16).
			excludedPaths: ["contains:Templates", "contains:Private/Journal"],
			remoteVaultName: "",
			joinApprovedFolderId: null,
			joinApprovedBy: null,
			confirmMassDeletion: true,
			debugLogging: true,
			// The default servers are resolved when used, never stored.
			legacyRefreshUrl: null,
			legacySignInUrl: null,
			legacyVaultFolderId: "1AbCdEfGhIjKlMnOpQrStUvWxYz012345",
			legacyImport: "pending",
			legacyImportSummary: "",
			legacyImportDetails: [],
		} satisfies PluginSettings);
		// The old token belongs to the old plugin's Google client: it is not Synx's sign-in,
		// it is kept only to import the files the old plugin uploaded (A22), and never in the settings.
		expect(result.tokens).toEqual({ refreshToken: "", legacyRefreshToken: LEGACY_TOKEN });
		expect(JSON.stringify(result.settings)).not.toContain(LEGACY_TOKEN);
	});

	it("drops every legacy-only field", () => {
		const { settings } = migrateSettings(legacyDataJson(), desktop);
		expect(Object.keys(settings).sort()).toEqual([...SETTINGS_KEYS].sort());
		const record = settings as unknown as Record<string, unknown>;
		for (const junk of [
			"accessToken",
			"accessTokenExpiryTime",
			"refreshAccessTokenURL",
			"fetchRefreshTokenURL",
			"validToken",
			"vaultId",
			"vaultInit",
			"filesList",
			"rootFolderId",
			"refresh",
			"refreshTime",
			"autoRefreshBinaryFiles",
			"errorLoggingToFile",
			"verboseLoggingToFile",
			"blacklistPaths",
			"forceFocus",
			"removeMergeNotifsSettings",
		]) {
			expect(record, junk).not.toHaveProperty(junk);
		}
		expect(JSON.stringify(settings)).not.toContain("ya29");
	});

	it("trims the old token", () => {
		const { tokens } = migrateSettings({ ...legacyDataJson(), refreshToken: `  ${LEGACY_TOKEN}\n` }, desktop);
		expect(tokens.legacyRefreshToken).toBe(LEGACY_TOKEN);
		expect(tokens.refreshToken).toBe("");
	});

	it.each<[string, unknown]>([
		["missing", undefined],
		["empty", ""],
		["blank", "  \n"],
		["not a string", 42],
	])("has nothing to import when the old token is %s", (_label, refreshToken) => {
		const { settings, tokens } = migrateSettings({ ...legacyDataJson(), refreshToken }, desktop);
		expect(tokens).toEqual({ refreshToken: "", legacyRefreshToken: "" });
		expect(settings.legacyImport).toBe("none");
	});

	it("ignores Synx-only keys in old data (state, summary and join approval are not taken from the old plugin)", () => {
		const { settings } = migrateSettings(
			{
				...legacyDataJson(),
				legacyImport: "done",
				legacyImportSummary: "x",
				legacyImportDetails: ["y"],
				joinApprovedFolderId: "1AbCdEfGhIjKlMnOp",
				joinApprovedBy: "0f8c6a52-2a7e-4b1e-9d38-5f0e2c1b7a90",
				secretId: "synx-abc",
			},
			desktop,
		);
		expect(settings.legacyImport).toBe("pending");
		expect(settings.legacyImportSummary).toBe("");
		expect(settings.legacyImportDetails).toEqual([]);
		expect(settings.joinApprovedFolderId).toBeNull();
		expect(settings.joinApprovedBy).toBeNull();
		expect(settings).not.toHaveProperty("secretId");
	});

	it.each<[string, unknown, string | null]>([
		["a custom https server", "https://auth.example.org/refresh", "https://auth.example.org/refresh"],
		["a self-hosted local server", "http://localhost:8080/refresh", "http://localhost:8080/refresh"],
		// The old plugin sent its token there already: never silently replaced by the default server.
		["a self-hosted server on the local network", "http://192.168.1.5:3000/refresh", "http://192.168.1.5:3000/refresh"],
		["plain http elsewhere", "http://example.org/refresh", "http://example.org/refresh"],
		["a trimmed URL", "  https://auth.example.org/x \n", "https://auth.example.org/x"],
		// Kept as configured, so the import can refuse instead of sending the token to the default server.
		["garbage", "not a url", "not a url"],
		["the default server", LEGACY_REFRESH_URL, null],
		["an empty value", "", null],
		["a non-string", 123, null],
		["nothing", undefined, null],
	])("takes legacyRefreshUrl from %s", (_label, refreshAccessTokenURL, expected) => {
		const { settings } = migrateSettings({ ...legacyDataJson(), refreshAccessTokenURL }, desktop);
		expect(settings.legacyRefreshUrl).toBe(expected);
	});

	it.each<[string, unknown, string | null]>([
		["a custom https page", "https://auth.example.org/login", "https://auth.example.org/login"],
		["a page on the local network", "http://nas.local:3000/auth", "http://nas.local:3000/auth"],
		["the default page", LEGACY_SIGN_IN_URL, null],
		["an empty value", " ", null],
		["a non-string", false, null],
		["nothing", undefined, null],
	])("takes legacySignInUrl (the old fetchRefreshTokenURL) from %s", (_label, fetchRefreshTokenURL, expected) => {
		const { settings } = migrateSettings({ ...legacyDataJson(), fetchRefreshTokenURL }, desktop);
		expect(settings.legacySignInUrl).toBe(expected);
	});

	it.each<[string, number]>([
		["5", 30],
		["1", 30],
		["0", 30],
		["-10", 30],
		["29", 30],
		["30", 30],
		["45", 45],
		["60", 60],
		["7200", 3600],
		["abc", 30],
		["", 30],
		["12.9", 30],
	])("maps refreshTime %j to pollIntervalSec %i", (refreshTime, expected) => {
		const { settings } = migrateSettings({ ...legacyDataJson(), refreshTime }, desktop);
		expect(settings.pollIntervalSec).toBe(expected);
	});

	it("maps verboseLoggingToFile=false to debugLogging=false", () => {
		const { settings } = migrateSettings({ ...legacyDataJson(), verboseLoggingToFile: false }, desktop);
		expect(settings.debugLogging).toBe(false);
	});

	it.each<[string, unknown, string]>([
		["a Drive folder id", "1AbCdEfGhIjKlMnOpQrStUvWxYz012345", "1AbCdEfGhIjKlMnOpQrStUvWxYz012345"],
		["an id with - and _", "0B_xyz-ABC123", "0B_xyz-ABC123"],
		["an empty id", "", ""],
		["a too short id", "abc123", ""],
		["an id with bad characters", "1AbCdEf/../../x", ""],
		["a non-string id", { id: "1AbCdEfGhIjK" }, ""],
		["a null id", null, ""],
	])("takes legacyVaultFolderId from %s", (_label, vaultId, expected) => {
		const { settings } = migrateSettings({ ...legacyDataJson(), vaultId }, desktop);
		expect(settings.legacyVaultFolderId).toBe(expected);
	});

	it("turns the default legacy blacklist [''] into no rules", () => {
		const { settings } = migrateSettings({ ...legacyDataJson(), blacklistPaths: [""] }, desktop);
		expect(settings.excludedPaths).toEqual([]);
	});

	it("splits comma-joined blacklist entries", () => {
		const { settings } = migrateSettings({ ...legacyDataJson(), blacklistPaths: ["a, b", "c"] }, desktop);
		expect(settings.excludedPaths).toEqual(["contains:a", "contains:b", "contains:c"]);
	});

	it("uses the mobile size default for legacy data on mobile", () => {
		const { settings } = migrateSettings(legacyDataJson(), mobile);
		expect(settings.maxFileSizeMB).toBe(MAX_FILE_SIZE_MB.mobileDefault);
	});

	it("treats any object without schemaVersion as legacy", () => {
		expect(migrateSettings({ refreshToken: "x" }, desktop).fromLegacy).toBe(true);
		expect(migrateSettings({ schemaVersion: 2 }, desktop).fromLegacy).toBe(false);
	});
});

describe("migrateSettings: v2 data", () => {
	const v2 = (): PluginSettings => migrateSettings(legacyDataJson(), desktop).settings;

	it("is idempotent: migrating its own output changes nothing", () => {
		const first = v2();
		const second = migrateSettings(first, desktop);
		expect(second.changed).toBe(false);
		expect(second.fromLegacy).toBe(false);
		expect(second.settings).toStrictEqual(first);
	});

	it("is idempotent after a JSON round trip (what saveData/loadData do)", () => {
		const stored: unknown = JSON.parse(JSON.stringify(v2()));
		const result = migrateSettings(stored, desktop);
		expect(result.changed).toBe(false);
		expect(result.settings).toStrictEqual(v2());
	});

	it("is idempotent for defaults on mobile and desktop", () => {
		for (const opts of [desktop, mobile]) {
			const first = migrateSettings(undefined, opts).settings;
			const second = migrateSettings(first, opts);
			expect(second.changed).toBe(false);
			expect(second.settings).toStrictEqual(first);
		}
	});

	it("keeps a desktop size limit when the data is loaded on mobile", () => {
		const first = migrateSettings({ schemaVersion: 2, maxFileSizeMB: 50 }, desktop).settings;
		const onMobile = migrateSettings(first, mobile);
		expect(onMobile.settings.maxFileSizeMB).toBe(50);
		expect(onMobile.changed).toBe(false);
	});

	it("preserves every user choice", () => {
		const custom = v2Custom();
		const result = migrateSettings(structuredClone(custom), desktop);
		expect(result.settings).toStrictEqual(custom);
		expect(result.changed).toBe(false);
	});

	it("hands out Synx's own token as the sign-in, to be moved out of data.json", () => {
		const result = migrateSettings({ schemaVersion: 2, refreshToken: "synx-token" }, desktop);
		expect(result.tokens).toEqual({ refreshToken: "synx-token", legacyRefreshToken: "" });
		expect(result.settings.legacyImport).toBe("none");
		expect(result.settings).not.toHaveProperty("refreshToken");
		// Saving again writes data.json without it.
		expect(result.changed).toBe(true);
	});

	it("hands out the old plugin's token kept by earlier versions, to be moved out of data.json", () => {
		const result = migrateSettings({ ...v2Custom(), legacyImport: "pending", legacyRefreshToken: "1//old-token" }, desktop);
		expect(result.tokens).toEqual({ refreshToken: "", legacyRefreshToken: "1//old-token" });
		expect(result.settings).not.toHaveProperty("legacyRefreshToken");
		expect(result.changed).toBe(true);
	});

	it("drops unknown keys and reports a change", () => {
		const result = migrateSettings({ ...v2(), filesList: [], accessToken: "ya29.x" }, desktop);
		expect(result.changed).toBe(true);
		expect(result.settings).toStrictEqual(v2());
	});

	it("does not read the old plugin's key names in v2 data", () => {
		const result = migrateSettings(
			{ ...v2(), refreshAccessTokenURL: "https://auth.example.org/refresh", fetchRefreshTokenURL: "https://auth.example.org/auth" },
			desktop,
		);
		expect(result.changed).toBe(true);
		expect(result.settings).toStrictEqual(v2());
	});

	it("does not raise a small v2 poll interval to the legacy minimum", () => {
		const { settings } = migrateSettings({ ...v2(), pollIntervalSec: 12 }, desktop);
		expect(settings.pollIntervalSec).toBe(12);
	});

	it("cleans excludedPaths and prefers it over blacklistPaths", () => {
		const { settings } = migrateSettings(
			{ schemaVersion: 2, excludedPaths: [" a ", "", "  ", 3, null, "b"], blacklistPaths: ["legacy"] },
			desktop,
		);
		expect(settings.excludedPaths).toEqual(["a", "b"]);
	});

	it("trims both tokens and the remote vault name", () => {
		const { settings, tokens } = migrateSettings(
			{ schemaVersion: 2, refreshToken: " tok \n", legacyRefreshToken: "\t1//old ", remoteVaultName: "  Vault " },
			desktop,
		);
		expect(tokens).toEqual({ refreshToken: "tok", legacyRefreshToken: "1//old" });
		expect(settings.remoteVaultName).toBe("Vault");
	});

	it.each<[string, unknown, string | null]>([
		["a Drive id", "1AbCdEfGhIjKlMnOp", "1AbCdEfGhIjKlMnOp"],
		["a short value", "abc", null],
		["bad characters", "1AbCdEf/../../x", null],
		["null", null, null],
		["a number", 12345678901, null],
	])("keeps joinApprovedFolderId only for %s", (_label, joinApprovedFolderId, expected) => {
		expect(migrateSettings({ schemaVersion: 2, joinApprovedFolderId }, desktop).settings.joinApprovedFolderId).toBe(expected);
	});

	it.each<[string, unknown, unknown, string | null]>([
		["an install id with an approval", "1AbCdEfGhIjKlMnOp", "0f8c6a52-2a7e-4b1e-9d38-5f0e2c1b7a90", "0f8c6a52-2a7e-4b1e-9d38-5f0e2c1b7a90"],
		["no approval to go with", null, "0f8c6a52-2a7e-4b1e-9d38-5f0e2c1b7a90", null],
		["a short value", "1AbCdEfGhIjKlMnOp", "abc", null],
		["spaces", "1AbCdEfGhIjKlMnOp", "0f8c6a52 2a7e 4b1e 9d38", null],
		["a number", "1AbCdEfGhIjKlMnOp", 42, null],
	])("keeps who approved the join only for %s", (_label, joinApprovedFolderId, joinApprovedBy, expected) => {
		expect(migrateSettings({ schemaVersion: 2, joinApprovedFolderId, joinApprovedBy }, desktop).settings.joinApprovedBy).toBe(expected);
	});

	it("keeps the import details as strings, at most MAX_IMPORT_DETAILS of them", () => {
		const many = Array.from({ length: MAX_IMPORT_DETAILS + 20 }, (_, i) => `f${i}.md: added`);
		const { settings } = migrateSettings({ schemaVersion: 2, legacyImportDetails: [...many, 3, null] }, desktop);
		expect(settings.legacyImportDetails).toHaveLength(MAX_IMPORT_DETAILS);
		expect(settings.legacyImportDetails[0]).toBe("f0.md: added");
	});
});

describe("migrateSettings: legacyImport", () => {
	it.each(LEGACY_IMPORT_STATES)("keeps the stored state %j", (state) => {
		const stored = { ...v2Custom(), legacyImport: state };
		const result = migrateSettings(stored, desktop);
		expect(result.settings.legacyImport).toBe(state);
		expect(result.changed).toBe(false);
	});

	it("keeps pending without a token in data.json (the token may be in SecretStorage, or still to be pasted)", () => {
		const { settings } = migrateSettings({ schemaVersion: 2, legacyImport: "pending", legacyRefreshToken: "" }, desktop);
		expect(settings.legacyImport).toBe("pending");
	});

	it.each<[string, unknown]>([
		["an unknown word", "maybe"],
		["another case", "Pending"],
		["a number", 1],
		["null", null],
		["missing", undefined],
	])("falls back for %s: pending with an old token, none without", (_label, legacyImport) => {
		const withToken = migrateSettings({ schemaVersion: 2, legacyImport, legacyRefreshToken: "1//old" }, desktop);
		expect(withToken.settings.legacyImport).toBe<LegacyImportState>("pending");
		expect(withToken.changed).toBe(true);
		const without = migrateSettings({ schemaVersion: 2, legacyImport }, desktop);
		expect(without.settings.legacyImport).toBe<LegacyImportState>("none");
	});
});

describe("migrateSettings: old server addresses in v2 data", () => {
	it.each([
		"https://auth.example.org/refresh",
		"HTTPS://Auth.Example.org/x",
		"https://example.org:8443/a?b=c",
		"http://localhost:8080/auth",
		"http://192.168.1.10/auth",
		"not a url",
	])("keeps %j as configured", (value) => {
		const { settings } = migrateSettings({ schemaVersion: 2, legacyRefreshUrl: value, legacySignInUrl: value }, desktop);
		expect(settings.legacyRefreshUrl).toBe(value);
		expect(settings.legacySignInUrl).toBe(value);
	});

	it("stores no default address: one pinned by an earlier version is dropped on the next save", () => {
		const result = migrateSettings({ ...v2Custom(), legacyRefreshUrl: LEGACY_REFRESH_URL, legacySignInUrl: LEGACY_SIGN_IN_URL }, desktop);
		expect(result.settings.legacyRefreshUrl).toBeNull();
		expect(result.settings.legacySignInUrl).toBeNull();
		expect(result.changed).toBe(true);
		expect(JSON.stringify(result.settings)).not.toContain("red-formula");
	});

	it("a fresh install stores no old server address at all", () => {
		expect(JSON.stringify(migrateSettings(undefined, desktop).settings)).not.toContain("red-formula");
	});

	it("is null for non-string or empty values, and trims the others", () => {
		expect(migrateSettings({ schemaVersion: 2, legacyRefreshUrl: 123 }, desktop).settings.legacyRefreshUrl).toBeNull();
		expect(migrateSettings({ schemaVersion: 2, legacyRefreshUrl: "  " }, desktop).settings.legacyRefreshUrl).toBeNull();
		expect(migrateSettings({ schemaVersion: 2, legacyRefreshUrl: "  https://auth.example.org/x \n" }, desktop).settings.legacyRefreshUrl).toBe(
			"https://auth.example.org/x",
		);
	});

	it("does not read the old key names in v2 data", () => {
		const { settings } = migrateSettings(
			{ schemaVersion: 2, refreshAccessTokenURL: "https://auth.example.org/refresh", fetchRefreshTokenURL: "https://auth.example.org/a" },
			desktop,
		);
		expect(settings.legacyRefreshUrl).toBeNull();
		expect(settings.legacySignInUrl).toBeNull();
	});
});

describe("migrateSettings: secretId of pre-release builds", () => {
	it("is dropped like any unknown key (no released build wrote it)", () => {
		const result = migrateSettings({ ...v2Custom(), secretId: "synx-k3j4h5g6f7d8" }, desktop);
		expect(result.settings).toStrictEqual(v2Custom());
		expect(result.settings).not.toHaveProperty("secretId");
		expect(result.changed).toBe(true);
	});
});

describe("migrateSettings: clamping", () => {
	it.each<[unknown, number]>([
		[5, POLL_INTERVAL.min],
		[-1, POLL_INTERVAL.min],
		[0, POLL_INTERVAL.min],
		[10, 10],
		[12.4, 12],
		[12.5, 13],
		["300", 300],
		[100000, POLL_INTERVAL.max],
		[Number.POSITIVE_INFINITY, POLL_INTERVAL.default],
		[Number.NaN, POLL_INTERVAL.default],
		["soon", POLL_INTERVAL.default],
		[null, POLL_INTERVAL.default],
	])("pollIntervalSec %j -> %i", (value, expected) => {
		const { settings } = migrateSettings({ schemaVersion: 2, pollIntervalSec: value }, desktop);
		expect(settings.pollIntervalSec).toBe(expected);
	});

	it.each<[unknown, number, number]>([
		[0, MAX_FILE_SIZE_MB.min, MAX_FILE_SIZE_MB.min],
		[-5, MAX_FILE_SIZE_MB.min, MAX_FILE_SIZE_MB.min],
		[5000, MAX_FILE_SIZE_MB.max, MAX_FILE_SIZE_MB.max],
		["100", 100, 100],
		[7.6, 8, 8],
		[undefined, MAX_FILE_SIZE_MB.default, MAX_FILE_SIZE_MB.mobileDefault],
		["big", MAX_FILE_SIZE_MB.default, MAX_FILE_SIZE_MB.mobileDefault],
		[Number.NaN, MAX_FILE_SIZE_MB.default, MAX_FILE_SIZE_MB.mobileDefault],
	])("maxFileSizeMB %j -> %i on desktop, %i on mobile", (value, onDesktop, onMobile) => {
		expect(migrateSettings({ schemaVersion: 2, maxFileSizeMB: value }, desktop).settings.maxFileSizeMB).toBe(onDesktop);
		expect(migrateSettings({ schemaVersion: 2, maxFileSizeMB: value }, mobile).settings.maxFileSizeMB).toBe(onMobile);
	});

	it("uses 20 MB on mobile and 50 MB on desktop by default", () => {
		expect(migrateSettings(undefined, mobile).settings.maxFileSizeMB).toBe(20);
		expect(migrateSettings(undefined, desktop).settings.maxFileSizeMB).toBe(50);
		expect(migrateSettings(undefined).settings.maxFileSizeMB).toBe(50);
	});
});

describe("clampInt", () => {
	const bounds = { min: 1, max: 10, default: 5 };

	it.each<[unknown, number]>([
		[3, 3],
		["7", 7],
		["8 apples", 8],
		[" 4", 4],
		[0, 1],
		[11, 10],
		[2.5, 3],
		[Number.NEGATIVE_INFINITY, 5],
		[undefined, 5],
		[true, 5],
		[{}, 5],
		["", 5],
	])("%j -> %i", (value, expected) => {
		expect(clampInt(value, bounds)).toBe(expected);
	});
});
