import { errorMessage } from "../net/errors";

/** The file operations reading data.json needs (Obsidian's DataAdapter has them). */
export interface SettingsFileAdapter {
	exists(path: string): Promise<boolean>;
	read(path: string): Promise<string>;
	write(path: string, data: string): Promise<void>;
}

export type SettingsFileRead =
	/** No data.json yet: a first start. */
	| { kind: "missing" }
	| { kind: "ok"; data: unknown }
	/**
	 * data.json exists but cannot be used. It must not be overwritten: it may
	 * hold the user's exclusion rules and folder name. `backup` is the copy
	 * made of it, when it could be read.
	 */
	| { kind: "corrupt"; error: string; backup: string | null };

/** "data.json" → "data.corrupt-2026-12-05T10-00-00-000Z.json" (no characters Windows forbids). */
export function corruptBackupPath(path: string, now: number): string {
	const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
	const dot = path.lastIndexOf(".");
	const slash = path.lastIndexOf("/");
	return dot > slash ? `${path.slice(0, dot)}.corrupt-${stamp}${path.slice(dot)}` : `${path}.corrupt-${stamp}`;
}

/**
 * Reads data.json, telling "there is none" apart from "it does not parse".
 * Obsidian's `loadData()` returns nothing in both cases (it logs the parse
 * error and moves on), and treating a broken file as a first start would save
 * defaults over it: the exclusion rules would be gone and the next sync would
 * upload what they kept out.
 */
export async function readSettingsFile(
	loadData: () => Promise<unknown>,
	adapter: SettingsFileAdapter,
	path: string,
	now: () => number = Date.now,
): Promise<SettingsFileRead> {
	let loadError: unknown = null;
	try {
		const data: unknown = await loadData();
		if (data !== null && data !== undefined) return { kind: "ok", data };
	} catch (error) {
		loadError = error;
	}
	let text: string;
	try {
		if (!(await adapter.exists(path))) return loadError === null ? { kind: "missing" } : { kind: "corrupt", error: errorMessage(loadError), backup: null };
		text = await adapter.read(path);
	} catch (error) {
		return { kind: "corrupt", error: errorMessage(loadError ?? error), backup: null };
	}
	let parseError: string;
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed !== null && typeof parsed === "object") return { kind: "ok", data: parsed };
		parseError = "it does not hold settings";
	} catch (error) {
		parseError = text.trim() ? errorMessage(error) : "the file is empty";
	}
	if (!text.trim()) return { kind: "corrupt", error: parseError, backup: null };
	const backup = corruptBackupPath(path, now());
	try {
		await adapter.write(backup, text);
	} catch {
		return { kind: "corrupt", error: parseError, backup: null };
	}
	return { kind: "corrupt", error: parseError, backup };
}

/**
 * What the panel and settings say while data.json cannot be used. At
 * `startup` sync waits (it would otherwise run with default settings, without
 * the user's exclusion rules). When the file breaks while sync is `running`,
 * sync goes on with the settings it already uses (they were valid), but no
 * change to them can be saved until the file is fixed.
 */
export function settingsProblemMessage(read: Extract<SettingsFileRead, { kind: "corrupt" }>, context: "startup" | "running"): string {
	const copy = read.backup ? ` A copy of it was saved as ${read.backup.slice(read.backup.lastIndexOf("/") + 1)}.` : "";
	const effect =
		context === "startup"
			? "Sync waits, so that nothing is synced with default settings."
			: "Sync goes on with the settings in use, but changes to the settings cannot be saved until the file is fixed.";
	return `Synx could not read its settings file (data.json: ${read.error}).${copy} ${effect} Fix the file and reload it, or reset the settings.`;
}
