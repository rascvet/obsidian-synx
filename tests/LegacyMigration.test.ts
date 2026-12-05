import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LEGACY_TOKEN_REFUSED, LegacyMigration, markLegacyRefusals, type LegacyMigrationDeps } from "../src/app/LegacyMigration";
import { LEGACY_REFRESH_URL, LEGACY_SIGN_IN_URL } from "../src/auth/legacyServer";
import type { DriveClient } from "../src/drive/DriveClient";
import { SCOPE_REASON, SyncError } from "../src/net/errors";
import { MAX_IMPORT_DETAILS, defaultSettings, type PluginSettings } from "../src/settings/types";
import type { LegacyImportDeps, LegacyImportResult } from "../src/sync/LegacyImport";
import { Logger } from "../src/util/logger";
import type { VaultPort } from "../src/vault/VaultPort";

function result(patch: Partial<LegacyImportResult> = {}): LegacyImportResult {
	return {
		folders: 1,
		total: 3,
		added: 1,
		addedPaths: ["new.md"],
		identical: 1,
		stubs: 0,
		keptBoth: [{ path: "diff.md", copy: "diff (conflict 2026-12-01 abcdef).md" }],
		skipped: [],
		failed: [],
		stopped: false,
		...patch,
	};
}

interface World {
	migration: LegacyMigration;
	settings: PluginSettings;
	token: () => string;
	calls: { imports: LegacyImportDeps[]; drives: { refreshToken: string; url: string }[]; saves: Partial<PluginSettings>[]; forgets: number };
	setPluginEnabled: (enabled: boolean) => void;
	setUnloaded: (unloaded: boolean) => void;
	answer: (next: () => Promise<LegacyImportResult>) => void;
}

function setup(initial: Partial<PluginSettings> = {}, token = "1//old-token"): World {
	const settings: PluginSettings = { ...defaultSettings(false), legacyImport: "pending", ...initial };
	let stored = token;
	let pluginEnabled = false;
	let unloaded = false;
	let next: () => Promise<LegacyImportResult> = () => Promise.resolve(result());
	const calls: World["calls"] = { imports: [], drives: [], saves: [], forgets: 0 };
	const deps: LegacyMigrationDeps = {
		logger: new Logger("test"),
		tokens: {
			get: () => stored,
			set: (value) => {
				stored = value;
			},
		},
		settings: () => settings,
		saveSettings: (patch) => {
			calls.saves.push(patch);
			Object.assign(settings, patch);
			return Promise.resolve();
		},
		runExclusive: (task) => task(),
		isUnloaded: () => unloaded,
		isLegacyPluginEnabled: () => Promise.resolve(pluginEnabled),
		legacyPluginEnabledNow: () => pluginEnabled,
		hasSynced: () => true,
		makeDrive: (refreshToken, url) => {
			calls.drives.push({ refreshToken, url });
			return {} as DriveClient;
		},
		importOptions: () => ({
			vault: {} as VaultPort,
			vaultName: "Notes",
			folderIdHint: "",
			isExcluded: () => false,
			maxFileSize: 1024,
			windowsPaths: false,
		}),
		onChange: () => undefined,
		forgetPluginToken: () => {
			calls.forgets++;
			return Promise.resolve();
		},
		importFiles: (d) => {
			calls.imports.push(d);
			return next();
		},
		now: () => Date.UTC(2026, 11, 5),
	};
	return {
		migration: new LegacyMigration(deps),
		settings,
		token: () => stored,
		calls,
		setPluginEnabled: (enabled) => (pluginEnabled = enabled),
		setUnloaded: (value) => (unloaded = value),
		answer: (fn) => (next = fn),
	};
}

beforeEach(() => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("LegacyMigration.run", () => {
	it("marks the import done and drops the old sign-in only when nothing was left behind", async () => {
		const w = setup();
		expect(await w.migration.run(null, () => undefined)).toMatchObject({ ok: true, complete: true });
		expect(w.settings.legacyImport).toBe("done");
		expect(w.token()).toBe("");
		// The old plugin's own copy of the sign-in goes too.
		expect(w.calls.forgets).toBe(1);
		expect(w.settings.legacyImportSummary).toContain("3 files found, 1 added, 1 kept next to yours as conflict copies, 1 already here");
		// The added files are listed for review, after the copies.
		expect(w.settings.legacyImportDetails).toEqual(['diff.md: kept both – the old version is "diff (conflict 2026-12-01 abcdef).md"', "new.md: added"]);
	});

	it.each(["too-large", "excluded", "invalid-chars", "too-long", "name-taken"] as const)(
		"stays pending and keeps the old sign-in when a file was skipped as %s (the user can still bring it over)",
		async (reason) => {
			const w = setup();
			w.answer(() => Promise.resolve(result({ skipped: [{ path: "big.mp4", reason }] })));
			expect(await w.migration.run(null, () => undefined)).toMatchObject({ ok: true, complete: false });
			expect(w.settings.legacyImport).toBe("pending");
			expect(w.token()).toBe("1//old-token");
			expect(w.calls.forgets).toBe(0);
			expect(w.settings.legacyImportSummary).toContain("1 not brought over");
			expect(w.settings.legacyImportSummary).toContain("Keep the old Google Drive folder");
			// What needs the user comes first in the stored list.
			expect(w.settings.legacyImportDetails[0]).toMatch(/^big\.mp4: not brought over – /);
		},
	);

	it.each(["unsyncable", "internal", "hidden", "traversal"] as const)("completes despite a %s skip (nothing to bring over)", async (reason) => {
		const w = setup();
		w.answer(() => Promise.resolve(result({ skipped: [{ path: "x", reason }] })));
		expect(await w.migration.run(null, () => undefined)).toMatchObject({ ok: true, complete: true });
		expect(w.settings.legacyImport).toBe("done");
		expect(w.settings.legacyImportDetails).toContain(`x: skipped – ${reason === "internal" ? "the old plugin's own sync journal" : reason === "unsyncable" ? "Google Docs file or no checksum" : reason === "hidden" ? "hidden file" : "unsafe name"}`);
	});

	it("stays pending after failures or a stop", async () => {
		const w = setup();
		w.answer(() => Promise.resolve(result({ failed: [{ path: "bad.md", message: "checksum" }] })));
		expect(await w.migration.run(null, () => undefined)).toMatchObject({ ok: true, complete: false });
		expect(w.settings.legacyImport).toBe("pending");
		expect(w.settings.legacyImportDetails[0]).toBe("bad.md: failed – checksum");
		w.answer(() => Promise.resolve(result({ stopped: true })));
		expect(await w.migration.run(null, () => undefined)).toMatchObject({ ok: true, complete: false });
		expect(w.settings.legacyImportSummary).toContain("run it again to finish");
	});

	it("keeps the stored list within bounds", async () => {
		const w = setup();
		const many = Array.from({ length: MAX_IMPORT_DETAILS + 50 }, (_, i) => `f${i}.md`);
		w.answer(() => Promise.resolve(result({ added: many.length, addedPaths: many })));
		await w.migration.run(null, () => undefined);
		expect(w.settings.legacyImportDetails).toHaveLength(MAX_IMPORT_DETAILS);
		expect(w.settings.legacyImportDetails.at(-1)).toMatch(/^…and \d+ more$/);
	});

	it("refuses while the old plugin is enabled and changes nothing", async () => {
		const w = setup();
		w.setPluginEnabled(true);
		const outcome = await w.migration.run("1//pasted", () => undefined);
		expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining("Disable Google Drive Sync first") as string });
		expect(w.calls.imports).toHaveLength(0);
		expect(w.calls.saves).toHaveLength(0);
		expect(w.settings.legacyImport).toBe("pending");
		expect(w.token()).toBe("1//old-token");
		expect(w.migration.info().pluginEnabled).toBe(true);
	});

	it("checks again when the task really starts", async () => {
		const w = setup();
		let checks = 0;
		const migration = new LegacyMigration({
			...(w.migration as unknown as { deps: LegacyMigrationDeps }).deps,
			isLegacyPluginEnabled: () => Promise.resolve(++checks > 1),
		});
		const outcome = await migration.run(null, () => undefined);
		expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining("Disable Google Drive Sync first") as string });
		expect(w.calls.imports).toHaveLength(0);
	});

	it("sends the old sign-in to the old plugin's own server, never to the default one in its place", async () => {
		const w = setup({ legacyRefreshUrl: "http://192.168.1.5:3000/refresh" });
		await w.migration.run(null, () => undefined);
		expect(w.calls.drives).toEqual([{ refreshToken: "1//old-token", url: "http://192.168.1.5:3000/refresh" }]);
		const unusable = setup({ legacyRefreshUrl: "not a url" });
		const outcome = await unusable.migration.run(null, () => undefined);
		expect(outcome.ok).toBe(false);
		expect(unusable.calls.drives).toEqual([]);
	});

	it("uses the default server when the old plugin did", async () => {
		const w = setup();
		await w.migration.run(null, () => undefined);
		expect(w.calls.drives).toEqual([{ refreshToken: "1//old-token", url: LEGACY_REFRESH_URL }]);
	});

	it("stores a pasted token (outside the settings) and uses it", async () => {
		const w = setup({}, "");
		expect(await w.migration.run(null, () => undefined)).toEqual({ ok: false, message: "Paste the old sign-in token first." });
		await w.migration.run("  1//pasted \n", () => undefined);
		expect(w.calls.drives[0]?.refreshToken).toBe("1//pasted");
		expect(JSON.stringify(w.settings)).not.toContain("1//pasted");
	});

	it("drops an old sign-in the old server refused and points to the old plugin's own sign-in page", async () => {
		const w = setup({ legacySignInUrl: "https://auth.example.org/login" });
		w.answer(() => Promise.reject(new SyncError("auth", "Old sign-in server: HTTP 401", { reason: LEGACY_TOKEN_REFUSED })));
		const outcome = await w.migration.run(null, () => undefined);
		expect(outcome).toEqual({ ok: false, message: "The old sign-in no longer works. Get a new token from the old plugin's sign-in page (auth.example.org) and paste it." });
		expect(w.token()).toBe("");
		expect(w.settings.legacyImport).toBe("pending");
		expect(w.migration.info().tokenRefused).toBe(false);
	});

	it.each([
		["a 401 from Google Drive", new SyncError("auth", "Drive: HTTP 401", { status: 401 }), "Google Drive did not accept the old sign-in"],
		["a missing permission", new SyncError("auth", "Drive: HTTP 403 insufficientScopes", { status: 403, reason: SCOPE_REASON }), "allow access to Google Drive"],
	])("keeps the old sign-in when Google Drive refuses it (%s) and offers to paste another", async (_name, error, text) => {
		const w = setup();
		w.answer(() => Promise.reject(error));
		const outcome = await w.migration.run(null, () => undefined);
		expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining(text) as string });
		expect(w.token()).toBe("1//old-token");
		expect(w.migration.info()).toMatchObject({ hasToken: true, tokenRefused: true });
		// A pasted token replaces it, and the offer goes away.
		w.answer(() => Promise.resolve(result()));
		await w.migration.run("1//pasted", () => undefined);
		expect(w.calls.drives.at(-1)?.refreshToken).toBe("1//pasted");
		expect(w.migration.info().tokenRefused).toBe(false);
	});

	it("marks only the old server's own refusals", async () => {
		const refused = markLegacyRefusals(() => Promise.reject(new SyncError("auth", "Old sign-in server: HTTP 401", { status: 401 })));
		await expect(refused("t")).rejects.toMatchObject({ kind: "auth", reason: LEGACY_TOKEN_REFUSED, status: 401 });
		const down = markLegacyRefusals(() => Promise.reject(new SyncError("server", "HTTP 503")));
		await expect(down("t")).rejects.toMatchObject({ kind: "server", reason: undefined });
		const ok = markLegacyRefusals(() => Promise.resolve({ accessToken: "a" }));
		await expect(ok("t")).resolves.toEqual({ accessToken: "a" });
	});

	it("saves nothing and keeps the old sign-in when Synx was unloaded during the import", async () => {
		const w = setup();
		w.answer(() => {
			w.setUnloaded(true);
			return Promise.resolve(result({ stopped: false }));
		});
		const outcome = await w.migration.run(null, () => undefined);
		expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining("Run it again") as string });
		expect(w.calls.saves).toHaveLength(0);
		expect(w.token()).toBe("1//old-token");
		expect(w.calls.forgets).toBe(0);
		// The same when the import fails because sync stopped.
		const failed = setup();
		failed.answer(() => {
			failed.setUnloaded(true);
			return Promise.reject(new SyncError("auth", "x", { reason: LEGACY_TOKEN_REFUSED }));
		});
		await failed.migration.run(null, () => undefined);
		expect(failed.token()).toBe("1//old-token");
	});

	it.each(["network", "timeout", "server", "rate-limit"] as const)("keeps the sign-in on a %s error and names the server", async (kind) => {
		const w = setup();
		w.answer(() => Promise.reject(new SyncError(kind, "x")));
		const outcome = await w.migration.run(null, () => undefined);
		expect(outcome).toEqual({ ok: false, message: `Could not reach Google Drive or the old sign-in server (${new URL(LEGACY_REFRESH_URL).host}). Try again later.` });
		expect(w.token()).toBe("1//old-token");
	});

	it("says so when no folder of the old plugin was found", async () => {
		const w = setup();
		w.answer(() => Promise.resolve(result({ folders: 0 })));
		const outcome = await w.migration.run(null, () => undefined);
		expect(outcome).toMatchObject({ ok: false, message: expect.stringContaining('No folder "Notes"') as string });
		expect(w.settings.legacyImport).toBe("pending");
	});
});

describe("LegacyMigration.info and dismiss", () => {
	it("shows where the token goes and the sign-in page", () => {
		const w = setup();
		const info = w.migration.info();
		expect(info.server).toMatchObject({ ok: true, host: new URL(LEGACY_REFRESH_URL).host, custom: false });
		expect(info.signInUrl).toBe(LEGACY_SIGN_IN_URL);
		expect(info.hasToken).toBe(true);
		expect(info.synced).toBe(true);
		expect(setup({ legacySignInUrl: "javascript:alert(1)" }).migration.info().signInUrl).toBeNull();
	});

	it("dismissing drops the old sign-in, also the old plugin's own copy", async () => {
		const w = setup();
		await w.migration.dismiss();
		expect(w.settings.legacyImport).toBe("dismissed");
		expect(w.token()).toBe("");
		expect(w.migration.pending()).toBe(false);
		expect(w.calls.forgets).toBe(1);
	});
});
