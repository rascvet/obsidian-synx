import { describe, expect, it } from "vitest";
import { LEGACY_REFRESH_URL, LEGACY_SIGN_IN_URL } from "../src/auth/legacyServer";
import { defaultSettings } from "../src/settings/types";
import {
	changedSettings,
	effectiveRemoteName,
	excludedAsAttachment,
	isNote,
	isWebUrl,
	legacyRefreshUrl,
	legacyServer,
	legacySignInUrl,
	maxFileSizeBytes,
	parseWholeNumber,
	remoteNameProblem,
	settingsEffects,
} from "../src/settings/values";
import type { SyncStatus } from "../src/sync/SyncController";
import type { FileProblem } from "../src/sync/SyncEngine";
import { attentionNeeded, conflictKind, phaseLabel, phaseSeverity } from "../src/ui/format";

describe("effectiveRemoteName", () => {
	it("is the vault name when no name is set, so both mean the same folder", () => {
		expect(effectiveRemoteName("", "Notes")).toBe("Notes");
		expect(effectiveRemoteName("   ", "Notes")).toBe("Notes");
		expect(effectiveRemoteName("Notes", "Notes")).toBe(effectiveRemoteName("", "Notes"));
	});

	it("is the custom name otherwise, trimmed", () => {
		expect(effectiveRemoteName(" Work ", "Notes")).toBe("Work");
		expect(effectiveRemoteName(" Work ", "Notes", "Linked")).toBe("Work");
	});

	it("keeps the linked folder when no name is set, so renaming the vault does not switch folders", () => {
		expect(effectiveRemoteName("", "Notes 2024", "Notes")).toBe("Notes");
		expect(effectiveRemoteName("", "Notes 2024", null)).toBe("Notes 2024");
	});
});

describe("settingsEffects", () => {
	const base = defaultSettings(false);
	const names = { vaultName: "Notes", linkedName: null };

	it("finds nothing to do when nothing changed, lists compared by content", () => {
		const after = { ...base, excludedPaths: [...base.excludedPaths] };
		expect(changedSettings(base, after).size).toBe(0);
		expect(settingsEffects(base, after, names)).toEqual({ logging: false, exclusions: false, scope: false, remoteFolder: false, sync: false });
	});

	it("rescans and syncs after a scope change", () => {
		expect(settingsEffects(base, { ...base, excludedPaths: ["Private"] }, names)).toMatchObject({ exclusions: true, scope: true, sync: true });
		expect(settingsEffects(base, { ...base, syncAttachments: false }, names)).toMatchObject({ exclusions: false, scope: true, sync: true });
		expect(settingsEffects(base, { ...base, maxFileSizeMB: 5 }, names)).toMatchObject({ scope: true, sync: true });
	});

	it("only switches logging for the debug setting", () => {
		expect(settingsEffects(base, { ...base, debugLogging: true }, names)).toEqual({ logging: true, exclusions: false, scope: false, remoteFolder: false, sync: false });
	});

	it("syncs after a schedule change or an approved join, without a rescan", () => {
		expect(settingsEffects(base, { ...base, pollIntervalSec: 60 }, names)).toMatchObject({ scope: false, sync: true });
		expect(settingsEffects(base, { ...base, joinApprovedFolderId: "folder-id-123" }, names)).toMatchObject({ scope: false, sync: true });
	});

	it("does not sync for recording the folder this device is linked to already as approved", () => {
		const linked = { vaultName: "Notes", linkedName: "Notes", linkedId: "folder-id-123" };
		expect(settingsEffects(base, { ...base, joinApprovedFolderId: "folder-id-123" }, linked)).toMatchObject({ sync: false });
		// Recording the link (name and approval together) changes nothing for the running sync.
		expect(settingsEffects(base, { ...base, remoteVaultName: "Notes", joinApprovedFolderId: "folder-id-123" }, linked)).toEqual({
			logging: false,
			exclusions: false,
			scope: false,
			remoteFolder: false,
			sync: false,
		});
		// Approving another folder still does.
		expect(settingsEffects(base, { ...base, joinApprovedFolderId: "folder-id-456" }, linked)).toMatchObject({ sync: true });
		// So does approving here a folder approved elsewhere (data.json copied from another vault or device).
		const copied = { ...base, joinApprovedFolderId: "folder-id-456", joinApprovedBy: "other-install-0000" };
		expect(settingsEffects(copied, { ...copied, joinApprovedBy: "this-install-00000" }, { ...linked, linkedId: null })).toMatchObject({ sync: true });
	});

	it("looks the folder up again only when the name leads to another folder", () => {
		expect(settingsEffects(base, { ...base, remoteVaultName: "Work" }, names)).toMatchObject({ remoteFolder: true, sync: true });
		// Empty and the vault name are the same folder.
		expect(settingsEffects(base, { ...base, remoteVaultName: "Notes" }, names)).toMatchObject({ remoteFolder: false, sync: false });
		// Recording the linked folder's name after the first link changes nothing either.
		const linked = { vaultName: "Notes 2024", linkedName: "Notes" };
		expect(settingsEffects(base, { ...base, remoteVaultName: "Notes" }, linked)).toMatchObject({ remoteFolder: false, sync: false });
		expect(settingsEffects(base, { ...base, remoteVaultName: "Notes 2024" }, linked)).toMatchObject({ remoteFolder: true, sync: true });
	});

	it("leaves the import bookkeeping out of the sync", () => {
		expect(settingsEffects(base, { ...base, legacyImport: "done", legacyImportSummary: "x", legacyImportDetails: ["a"] }, names).sync).toBe(false);
	});
});

describe("scope rules", () => {
	it.each(["a.md", "Folder/b.MD", "c.canvas", "d.base"])("%j is a note", (path) => {
		expect(isNote(path)).toBe(true);
		expect(excludedAsAttachment(path, { syncAttachments: false })).toBe(false);
	});

	it.each(["a.png", "b.pdf", "Makefile", "c.md.bak"])("%j is an attachment", (path) => {
		expect(isNote(path)).toBe(false);
		expect(excludedAsAttachment(path, { syncAttachments: false })).toBe(true);
		expect(excludedAsAttachment(path, { syncAttachments: true })).toBe(false);
	});

	it("converts the size limit to bytes", () => {
		expect(maxFileSizeBytes({ maxFileSizeMB: 20 })).toBe(20 * 1024 * 1024);
	});
});

describe("old plugin's servers", () => {
	it.each(["https://a.example/x", "http://192.168.1.5:3000/r", "http://localhost/r", "HTTP://NAS.local/r"])("%j is a web address", (url) => {
		expect(isWebUrl(url)).toBe(true);
	});

	it.each(["", "not a url", "javascript:alert(1)", "file:///etc/passwd", "ftp://a.example/x", "//a.example/x"])("%j is not", (url) => {
		expect(isWebUrl(url)).toBe(false);
	});

	it("falls back to the default servers only at use time", () => {
		expect(legacyRefreshUrl({ legacyRefreshUrl: null })).toBe(LEGACY_REFRESH_URL);
		expect(legacySignInUrl({ legacySignInUrl: null })).toBe(LEGACY_SIGN_IN_URL);
		expect(legacyRefreshUrl({ legacyRefreshUrl: "https://own.example/r" })).toBe("https://own.example/r");
		expect(legacySignInUrl({ legacySignInUrl: "https://own.example/s" })).toBe("https://own.example/s");
	});

	it("names the server that receives the old token", () => {
		expect(legacyServer({ legacyRefreshUrl: null })).toMatchObject({ ok: true, host: new URL(LEGACY_REFRESH_URL).host, encrypted: true, custom: false });
		expect(legacyServer({ legacyRefreshUrl: "http://192.168.1.5:3000/refresh" })).toEqual({
			ok: true,
			url: "http://192.168.1.5:3000/refresh",
			host: "192.168.1.5:3000",
			encrypted: false,
			custom: true,
		});
	});

	it("refuses a configured address that is not a web address instead of using the default server", () => {
		const server = legacyServer({ legacyRefreshUrl: "not a url" });
		expect(server.ok).toBe(false);
		expect(JSON.stringify(server)).not.toContain(new URL(LEGACY_REFRESH_URL).host);
	});
});

describe("remoteNameProblem", () => {
	it.each(["a/b", "a\\b", "/", "\\"])("rejects %j", (name) => {
		expect(remoteNameProblem(name)).not.toBeNull();
	});

	it.each([".", ".."])("rejects the special name %j", (name) => {
		expect(remoteNameProblem(name)).not.toBeNull();
	});

	it.each(["", "Notes", "My vault", "Заметки", "a.b"])("accepts %j", (name) => {
		expect(remoteNameProblem(name)).toBeNull();
	});
});

describe("parseWholeNumber", () => {
	const bounds = { min: 10, max: 3600 };

	it.each<[string, number | null]>([
		["30", 30],
		[" 30 ", 30],
		["+45", 45],
		["10", 10],
		["3600", 3600],
		["9", null],
		["3601", null],
		["1", null],
		["10.5", null],
		["1e3", null],
		["", null],
		["abc", null],
		["-30", null],
		["99999999999999999999", null],
	])("%j -> %j", (value, expected) => {
		expect(parseWholeNumber(value, bounds)).toBe(expected);
	});

	it("accepts negative numbers when the bounds do", () => {
		expect(parseWholeNumber("-3", { min: -5, max: 5 })).toBe(-3);
	});
});

const status = (patch: Partial<SyncStatus>): SyncStatus => ({
	phase: "idle",
	message: "",
	reason: null,
	details: null,
	lastSyncAt: null,
	nextSyncAt: null,
	progress: null,
	heldDeletions: [],
	holdReason: null,
	problems: [],
	warnings: [],
	tooLarge: [],
	conflicts: [],
	activity: [],
	...patch,
});

describe("phaseSeverity", () => {
	const problem: FileProblem = { path: "a.md", kind: "failing", count: 1, retryAt: 0, message: "read failed" };

	it("is ok for a clean idle status", () => {
		expect(phaseSeverity(status({ lastSyncAt: 1 }))).toBe("ok");
	});

	it("warns while files are not synced, from the first failure on (ERRORS-LOGGING-21)", () => {
		expect(phaseSeverity(status({ lastSyncAt: 1, message: "Synced, 1 file not synced", problems: [problem] }))).toBe("warning");
	});

	it("warns about held deletions and keeps error phases at error", () => {
		const held = { type: "delete-local", path: "a.md", id: "1", local: { path: "a.md", size: 1, mtime: 1, hash: "h" } } as const;
		expect(phaseSeverity(status({ heldDeletions: [held] }))).toBe("warning");
		expect(phaseSeverity(status({ phase: "error", problems: [problem] }))).toBe("error");
		expect(phaseSeverity(status({ phase: "needs-setup" }))).toBe("error");
	});
});

describe("phaseLabel", () => {
	it("does not claim Synced before any sync finished", () => {
		expect(phaseLabel(status({}))).toBe("Not synced yet");
		expect(phaseLabel(status({ message: "Starting…" }))).toBe("Not synced yet");
	});

	it("says Synced once a sync finished", () => {
		expect(phaseLabel(status({ lastSyncAt: 1 }))).toBe("Synced");
	});

	it("uses the phase label otherwise", () => {
		expect(phaseLabel(status({ phase: "blocked" }))).toBe("Not syncing");
		expect(phaseLabel(status({ phase: "syncing" }))).toBe("Syncing");
	});
});

describe("attentionNeeded", () => {
	it("counts a settings file that cannot be read, also while sync goes on", () => {
		expect(attentionNeeded(status({ lastSyncAt: 1 }), false)).toBe(false);
		expect(attentionNeeded(status({ lastSyncAt: 1 }), true)).toBe(true);
		expect(attentionNeeded(status({ phase: "auth-error" }), false)).toBe(true);
	});
});

describe("conflictKind", () => {
	type Conflict = SyncStatus["conflicts"][number];
	/** Takes any record shape: the kind field is newer than some stored records. */
	const kindOf = (record: object): string => conflictKind(record as Conflict);
	it("reads a record without a kind as this device's copy", () => {
		// Records made before the kind existed.
		expect(kindOf({ path: "a.md", copy: "a (conflict).md", at: 1 })).toBe("local-copy");
		expect(kindOf({ path: "a.md", copy: "a (conflict).md", at: 1, kind: "local-copy" })).toBe("local-copy");
		expect(kindOf({ path: "a.md", copy: "a (conflict).md", at: 1, kind: "recovered" })).toBe("recovered");
	});
});
