import type { App } from "obsidian";
import { describe, expect, it } from "vitest";
import { LEGACY_PLUGIN_ID, clearLegacyPluginToken, isLegacyPluginEnabled, readLegacySettings } from "../src/obsidian/legacyPlugin";

const MANIFEST = `.obsidian/plugins/${LEGACY_PLUGIN_ID}/manifest.json`;
const LIST = ".obsidian/community-plugins.json";
const DATA = `.obsidian/plugins/${LEGACY_PLUGIN_ID}/data.json`;

function fakeApp(files: Record<string, string>, plugins?: Record<string, unknown>): App {
	const app: Record<string, unknown> = {
		vault: {
			configDir: ".obsidian",
			adapter: {
				exists: (path: string) => Promise.resolve(path in files),
				read: (path: string) => (path in files ? Promise.resolve(files[path] as string) : Promise.reject(new Error("ENOENT"))),
				write: (path: string, data: string) => {
					files[path] = data;
					return Promise.resolve();
				},
			},
		},
	};
	if (plugins) app.plugins = plugins;
	return app as unknown as App;
}

const listed = JSON.stringify(["dataview", LEGACY_PLUGIN_ID]);

describe("isLegacyPluginEnabled", () => {
	it("is true when the old plugin is enabled and installed", async () => {
		expect(await isLegacyPluginEnabled(fakeApp({ [LIST]: listed, [MANIFEST]: "{}" }))).toBe(true);
	});

	it("is false when it is only a stale entry on the list (plugin folder deleted by hand)", async () => {
		expect(await isLegacyPluginEnabled(fakeApp({ [LIST]: listed }))).toBe(false);
	});

	it("is false when it is installed but not enabled", async () => {
		expect(await isLegacyPluginEnabled(fakeApp({ [LIST]: JSON.stringify(["dataview"]), [MANIFEST]: "{}" }))).toBe(false);
	});

	it("is false without a list, or with an unreadable one", async () => {
		expect(await isLegacyPluginEnabled(fakeApp({ [MANIFEST]: "{}" }))).toBe(false);
		expect(await isLegacyPluginEnabled(fakeApp({ [LIST]: "{not json", [MANIFEST]: "{}" }))).toBe(false);
		expect(await isLegacyPluginEnabled(fakeApp({ [LIST]: JSON.stringify({ id: LEGACY_PLUGIN_ID }), [MANIFEST]: "{}" }))).toBe(false);
	});

	it("is true while Obsidian has it loaded, whatever the files say", async () => {
		expect(await isLegacyPluginEnabled(fakeApp({}, { plugins: { [LEGACY_PLUGIN_ID]: {} } }))).toBe(true);
	});

	it("prefers Obsidian's enabled set over the saved list", async () => {
		const files = { [LIST]: listed, [MANIFEST]: "{}" };
		expect(await isLegacyPluginEnabled(fakeApp(files, { plugins: {}, enabledPlugins: new Set<string>() }))).toBe(false);
		expect(await isLegacyPluginEnabled(fakeApp({}, { plugins: {}, enabledPlugins: new Set([LEGACY_PLUGIN_ID]), manifests: { [LEGACY_PLUGIN_ID]: {} } }))).toBe(
			true,
		);
	});

	it("counts a plugin Obsidian knows no manifest for, and whose folder is gone, as not installed", async () => {
		const app = fakeApp({}, { plugins: {}, enabledPlugins: new Set([LEGACY_PLUGIN_ID]), manifests: {} });
		expect(await isLegacyPluginEnabled(app)).toBe(false);
	});
});

describe("readLegacySettings", () => {
	it("reads the old plugin's data.json", async () => {
		const app = fakeApp({ [`.obsidian/plugins/${LEGACY_PLUGIN_ID}/data.json`]: JSON.stringify({ refreshToken: "x" }) });
		expect(await readLegacySettings(app)).toEqual({ refreshToken: "x" });
	});

	it("is null when absent or unreadable", async () => {
		expect(await readLegacySettings(fakeApp({}))).toBeNull();
		expect(await readLegacySettings(fakeApp({ [`.obsidian/plugins/${LEGACY_PLUGIN_ID}/data.json`]: "{oops" }))).toBeNull();
	});
});

describe("clearLegacyPluginToken", () => {
	it("blanks the old plugin's sign-in and keeps every other setting", async () => {
		const files: Record<string, string> = {
			[DATA]: JSON.stringify({ refreshToken: "1//secret", accessToken: "ya29.x", refreshTime: "5", blacklistPaths: ["a"] }),
		};
		expect(await clearLegacyPluginToken(fakeApp(files))).toBe(true);
		expect(JSON.parse(files[DATA] ?? "")).toEqual({ refreshToken: "", accessToken: "", refreshTime: "5", blacklistPaths: ["a"] });
		expect(files[DATA]).not.toContain("1//secret");
		// Nothing left to remove: the file is not written again.
		const before = files[DATA];
		expect(await clearLegacyPluginToken(fakeApp(files))).toBe(false);
		expect(files[DATA]).toBe(before);
	});

	it("leaves a missing file alone and fails on one it cannot read", async () => {
		const files: Record<string, string> = {};
		expect(await clearLegacyPluginToken(fakeApp(files))).toBe(false);
		expect(Object.keys(files)).toEqual([]);
		await expect(clearLegacyPluginToken(fakeApp({ [DATA]: "{oops" }))).rejects.toThrow();
	});
});
