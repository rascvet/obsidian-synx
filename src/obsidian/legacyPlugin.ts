import { normalizePath, type App } from "obsidian";

/**
 * The plugin Synx replaces: Google Drive Sync 0.9.x by stravo1. It lives in
 * its own plugin folder, so Obsidian treats the two as different plugins.
 */
export const LEGACY_PLUGIN_ID = "obsidian-gdrive-sync";
export const LEGACY_PLUGIN_NAME = "Google Drive Sync";

/** Obsidian's plugin manager (not public API: every member is feature-detected). */
interface PluginRegistry {
	plugins?: Record<string, unknown>;
	manifests?: Record<string, unknown>;
	enabledPlugins?: unknown;
	/** Turns a plugin off and saves the list of enabled plugins, like the switch in Community plugins. */
	disablePluginAndSave?: (id: string) => Promise<unknown>;
	/** Turns a plugin off and deletes its folder, like Uninstall in Community plugins. */
	uninstallPlugin?: (id: string) => Promise<unknown>;
}

function registry(app: App): PluginRegistry | null {
	const { plugins } = app as App & { plugins?: PluginRegistry | null };
	return plugins !== null && typeof plugins === "object" ? plugins : null;
}

async function readJson(app: App, path: string): Promise<unknown> {
	const adapter = app.vault.adapter;
	const normalized = normalizePath(path);
	if (!(await adapter.exists(normalized))) return null;
	return JSON.parse(await adapter.read(normalized)) as unknown;
}

/** Whether the old plugin is on the list Obsidian saves when a plugin is toggled. */
async function isListedAsEnabled(app: App, plugins: PluginRegistry | null): Promise<boolean> {
	if (plugins?.enabledPlugins instanceof Set) return plugins.enabledPlugins.has(LEGACY_PLUGIN_ID);
	try {
		const enabled = await readJson(app, `${app.vault.configDir}/community-plugins.json`);
		return Array.isArray(enabled) && enabled.includes(LEGACY_PLUGIN_ID);
	} catch {
		return false;
	}
}

/** Whether the old plugin is installed: Obsidian knows its manifest, or its folder has one. */
async function isInstalled(app: App, plugins: PluginRegistry | null): Promise<boolean> {
	const manifests = plugins?.manifests;
	if (manifests && typeof manifests === "object" && manifests[LEGACY_PLUGIN_ID] !== undefined) return true;
	try {
		return await app.vault.adapter.exists(normalizePath(`${app.vault.configDir}/plugins/${LEGACY_PLUGIN_ID}/manifest.json`));
	} catch {
		return false;
	}
}

/**
 * Whether the old plugin is enabled in this vault. Both plugins would write the
 * same files (and the old one stamps `lastSync` into notes), so Synx does not
 * sync while it is.
 *
 * Running counts; otherwise it must be both on the enabled list and installed.
 * The list alone is not enough: Obsidian keeps an id there when the plugin
 * folder was deleted by hand, and such a plugin cannot be toggled off in
 * Community plugins, so sync would wait forever.
 */
export async function isLegacyPluginEnabled(app: App): Promise<boolean> {
	const plugins = registry(app);
	const loaded = plugins?.plugins;
	if (loaded && typeof loaded === "object" && loaded[LEGACY_PLUGIN_ID] !== undefined) return true;
	if (!(await isListedAsEnabled(app, plugins))) return false;
	return isInstalled(app, plugins);
}

/** Whether the old plugin is installed in this vault, enabled or not. */
export async function isLegacyPluginInstalled(app: App): Promise<boolean> {
	return isInstalled(app, registry(app));
}

/**
 * Turns the old plugin off the way its switch in Community plugins does, for
 * the move to Synx the user started. False when this Obsidian offers no way
 * to (then the user turns it off), or it is still on afterwards.
 */
export async function disableLegacyPlugin(app: App): Promise<boolean> {
	const plugins = registry(app);
	if (typeof plugins?.disablePluginAndSave !== "function") return false;
	await plugins.disablePluginAndSave.call(plugins, LEGACY_PLUGIN_ID);
	return !(await isLegacyPluginEnabled(app));
}

/**
 * Uninstalls the old plugin (deletes its folder, its settings with it) when
 * the user asks to, after the move. Never while it is enabled. False when this
 * Obsidian offers no way to, or it is still installed afterwards.
 */
export async function uninstallLegacyPlugin(app: App): Promise<boolean> {
	const plugins = registry(app);
	if (typeof plugins?.uninstallPlugin !== "function") return false;
	if (await isLegacyPluginEnabled(app)) return false;
	await plugins.uninstallPlugin.call(plugins, LEGACY_PLUGIN_ID);
	return !(await isInstalled(app, registry(app)));
}

function legacyDataPath(app: App): string {
	return `${app.vault.configDir}/plugins/${LEGACY_PLUGIN_ID}/data.json`;
}

/** The old plugin's saved settings, imported on the first start of Synx. Null when absent or unreadable. */
export async function readLegacySettings(app: App): Promise<unknown> {
	try {
		return await readJson(app, legacyDataPath(app));
	} catch {
		return null;
	}
}

/** The old plugin's sign-in fields: its refresh token, and the access token it got with it. */
const LEGACY_TOKEN_FIELDS = ["refreshToken", "accessToken"] as const;

/**
 * Blanks the old plugin's sign-in in its data.json, keeping every other
 * setting. The old plugin kept it there in plain text, inside the vault, where
 * backups and sync tools copy it, and its token server refreshes it without
 * any other secret. Call only once the import is complete or not needed, and
 * never while the old plugin is enabled (it would write it back, or stop
 * working under the user). Returns true when there was a token to remove.
 */
export async function clearLegacyPluginToken(app: App): Promise<boolean> {
	const path = normalizePath(legacyDataPath(app));
	const data = await readJson(app, path);
	if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
	const settings = data as Record<string, unknown>;
	if (!LEGACY_TOKEN_FIELDS.some((field) => typeof settings[field] === "string" && settings[field] !== "")) return false;
	for (const field of LEGACY_TOKEN_FIELDS) if (typeof settings[field] === "string") settings[field] = "";
	await app.vault.adapter.write(path, JSON.stringify(settings, null, 2));
	return true;
}
