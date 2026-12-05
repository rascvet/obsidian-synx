/**
 * Path helpers. Mirrors Obsidian's `normalizePath` so the sync core can run
 * (and be tested) without importing `obsidian`.
 *
 * Every sync cycle runs these over every path of the vault (tens of
 * thousands), most of them unchanged since the last cycle, on the main
 * thread. The pure functions below are therefore memoized by their input
 * string: a cycle after a one-file edit does a map lookup per path instead of
 * regular expressions, Unicode normalization and UTF-8 encoding (adv-quality#2).
 */

/**
 * A string → value cache for pure functions. Bounded: a long session that
 * keeps creating new names (renames, conflict copies) only ever holds about
 * `limit` entries; when full it simply starts over, which costs one cycle of
 * recomputation.
 */
class Memo<T> {
	private readonly map = new Map<string, T>();

	constructor(
		private readonly compute: (key: string) => T,
		private readonly limit = 100_000,
	) {}

	get(key: string): T {
		const hit = this.map.get(key);
		if (hit !== undefined) return hit;
		const value = this.compute(key);
		if (this.map.size >= this.limit) this.map.clear();
		this.map.set(key, value);
		return value;
	}
}

const normalized = new Memo((path) => normalizeNameText(path.replace(/[\\/]+/g, "/").replace(/^\/+|\/+$/g, "")));

export function normalizeVaultPath(path: string): string {
	return normalized.get(path);
}

/** No-break spaces (U+00A0, U+202F), built from their codes: the characters themselves are invisible in source. */
const NO_BREAK_SPACES = new RegExp(`[${String.fromCharCode(0xa0, 0x202f)}]`, "g");

/** The text part of path normalization: no-break spaces become plain spaces, then NFC. */
export function normalizeNameText(text: string): string {
	return text.replace(NO_BREAK_SPACES, " ").normalize("NFC");
}

export function parentPath(path: string): string {
	const i = path.lastIndexOf("/");
	return i === -1 ? "" : path.slice(0, i);
}

export function baseName(path: string): string {
	const i = path.lastIndexOf("/");
	return i === -1 ? path : path.slice(i + 1);
}

/** Splits "dir/name.ext" into ["dir/name", ".ext"]. Dotfiles have no extension. */
export function splitExtension(path: string): [string, string] {
	const name = baseName(path);
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return [path, ""];
	const cut = path.length - (name.length - dot);
	return [path.slice(0, cut), path.slice(cut)];
}

export function extensionOf(path: string): string {
	return splitExtension(path)[1].slice(1).toLowerCase();
}

/** Locale-independent string order (UTF-16 code units): the same on every device. */
export function byCodeUnit(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export type UnsafeReason =
	| "empty"
	| "absolute"
	| "traversal"
	| "hidden"
	| "config-dir"
	| "invalid-chars"
	| "too-long";

export type RemotePathCheck = { ok: true; path: string } | { ok: false; reason: UnsafeReason };

// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_INVALID_CHARS = /[<>:"|?*]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const ABSOLUTE = /^([a-zA-Z]:|[\\/])/;
/** Most file systems cap a single name at 255 bytes. */
const MAX_SEGMENT_BYTES = 255;

const utf8 = new TextEncoder();

export interface RemotePathRules {
	/** Vault config directory (usually ".obsidian"); never written from remote. */
	configDir: string;
	/** Apply Windows file-name restrictions (only on Windows hosts). */
	windows: boolean;
}

/** Results per rule set (in practice one or two per session), each memoized by raw name. */
const remoteChecks = new Map<string, Memo<RemotePathCheck>>();

/**
 * Validates a path received from Google Drive before it is ever written to the
 * vault. A hostile or corrupted remote name must not escape the vault, touch the
 * config directory (plugins = code execution) or create hidden files.
 *
 * Pure in (name, rules), so the verdict is cached: a cycle checks every remote
 * name, and almost all of them are the same as in the previous cycle. The
 * returned object is shared between calls and must not be modified.
 */
export function checkRemotePath(rawName: string, rules: RemotePathRules): RemotePathCheck {
	const key = `${rules.windows ? "w" : "p"}:${rules.configDir}`;
	let memo = remoteChecks.get(key);
	if (!memo) {
		// configDir is normalized once per rule set, not once per name.
		const config = normalizeVaultPath(rules.configDir).toLowerCase();
		memo = new Memo((name) => computeRemotePath(name, config, rules.windows));
		if (remoteChecks.size >= 8) remoteChecks.clear();
		remoteChecks.set(key, memo);
	}
	return memo.get(rawName);
}

function computeRemotePath(rawName: string, config: string, windows: boolean): RemotePathCheck {
	if (ABSOLUTE.test(rawName)) return { ok: false, reason: "absolute" };
	const path = normalizeVaultPath(rawName);
	if (path === "") return { ok: false, reason: "empty" };
	if (path.length > 1024) return { ok: false, reason: "too-long" };
	for (const segment of path.split("/")) {
		if (segment === "" || segment === "." || segment === "..") return { ok: false, reason: "traversal" };
		if (segment.startsWith(".")) return { ok: false, reason: "hidden" };
		if (CONTROL_CHARS.test(segment)) return { ok: false, reason: "invalid-chars" };
		// A UTF-16 code unit is at most 3 UTF-8 bytes: only long names need encoding.
		if (segment.length * 3 > MAX_SEGMENT_BYTES && utf8.encode(segment).length > MAX_SEGMENT_BYTES) {
			return { ok: false, reason: "too-long" };
		}
		if (windows) {
			if (WINDOWS_INVALID_CHARS.test(segment) || /[. ]$/.test(segment) || WINDOWS_RESERVED.test(segment)) {
				return { ok: false, reason: "invalid-chars" };
			}
		}
	}
	// configDir always starts with "." in practice and is caught by the hidden rule above,
	// but a custom config dir name might not.
	const lower = path.toLowerCase();
	if (config && (lower === config || lower.startsWith(config + "/"))) return { ok: false, reason: "config-dir" };
	return { ok: true, path };
}

const folded = new Memo((path) => path.normalize("NFC").toLowerCase());

/** Case-insensitive key for detecting collisions on case-insensitive file systems. */
export function foldCase(path: string): string {
	return folded.get(path);
}
