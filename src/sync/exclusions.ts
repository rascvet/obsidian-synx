import { normalizeNameText, normalizeVaultPath, splitExtension } from "../util/paths";

/** Files Google Drive Sync 0.9.x (the plugin Synx replaces) wrote into the vault. Never synced. */
export const LEGACY_ARTIFACTS: readonly string[] = [
	"pendingSync-gdrive-plugin",
	"error-log-gdrive-plugin.md",
	"verbose-log-gdrive-plugin.md",
	".attachment-tracking-obsidian-gdrive-sync/",
];

export type PathMatcher = (path: string) => boolean;

/** Prefix of a substring rule (how Google Drive Sync blacklist entries matched). */
export const CONTAINS = "contains:";

/**
 * Compiles user exclusion patterns (gitignore-like, case-insensitive):
 *
 * - `Templates`         — any file or folder segment named "Templates" (or a note "Templates.md")
 * - `Daily/Templates`   — anchored at the vault root: that folder/file and everything under it
 * - `/Templates`        — a leading `/` (or `./`) anchors a single name at the root too
 * - `*.mp4`, `**\/drafts` — `*` matches within one segment, `**` across segments, `?` one char
 * - `contains:text`     — any path containing "text" (how Google Drive Sync blacklist entries behaved)
 * - blank lines and lines starting with `#` are ignored
 */
export function compileExclusions(patterns: readonly string[]): PathMatcher {
	const anchored: RegExp[] = [];
	const segment: RegExp[] = [];
	const contains: string[] = [];
	for (const raw of patterns) {
		let pattern = raw.trim();
		if (!pattern || pattern.startsWith("#")) continue;
		if (pattern.toLowerCase().startsWith(CONTAINS)) {
			const needle = containsNeedle(pattern.slice(CONTAINS.length));
			if (needle) contains.push(needle);
			continue;
		}
		pattern = pattern.replace(/\\/g, "/");
		// gitignore: a leading slash anchors the pattern at the root, even a single name.
		const rooted = /^\.?\//.test(pattern);
		pattern = pattern.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
		if (!pattern) continue;
		pattern = normalizeVaultPath(pattern);
		if (rooted || pattern.includes("/")) {
			// Match the path itself or anything below it.
			anchored.push(new RegExp(`^${globToRegex(pattern)}(?:/.*)?$`, "i"));
		} else {
			segment.push(new RegExp(`^${globToRegex(pattern)}$`, "i"));
		}
	}
	if (!anchored.length && !segment.length && !contains.length) return () => false;
	const match = (path: string): boolean => {
		if (anchored.some((re) => re.test(path))) return true;
		if (contains.length) {
			const lower = path.toLowerCase();
			if (contains.some((needle) => lower.includes(needle))) return true;
		}
		if (!segment.length) return false;
		const parts = path.split("/");
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i] ?? "";
			const isLast = i === parts.length - 1;
			for (const re of segment) {
				if (re.test(part)) return true;
				// "DailyTemplate" also excludes the note "DailyTemplate.md".
				if (isLast && re.test(splitExtension(part)[0])) return true;
			}
		}
		return false;
	};
	// Every cycle asks about every path of the vault, nearly all of them the same as
	// last time: remember the verdicts (bounded; a new rule set compiles a new matcher).
	const verdicts = new Map<string, boolean>();
	return (path: string) => {
		const known = verdicts.get(path);
		if (known !== undefined) return known;
		const verdict = match(path);
		if (verdicts.size >= MATCH_CACHE_LIMIT) verdicts.clear();
		verdicts.set(path, verdict);
		return verdict;
	};
}

const MATCH_CACHE_LIMIT = 100_000;

/**
 * The text a `contains:` rule looks for, compared like vault paths (forward
 * slashes, regular spaces, NFC, any case) but otherwise literal: slashes at
 * either end stay significant, as in Google Drive Sync's `path.includes(entry)`
 * ("Archive/" must not match "Archived ideas.md"). Empty means no rule.
 */
function containsNeedle(text: string): string {
	return normalizeNameText(text.trim().replace(/\\/g, "/")).toLowerCase();
}

function globToRegex(glob: string): string {
	let out = "";
	for (let i = 0; i < glob.length; i++) {
		const ch = glob[i] ?? "";
		if (ch === "*") {
			if (glob[i + 1] === "*") {
				// "**/" matches zero or more directories; a bare "**" matches anything.
				if (glob[i + 2] === "/") {
					out += "(?:.*/)?";
					i += 2;
				} else {
					out += ".*";
					i += 1;
				}
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else {
			out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return out;
}

/** Built-in exclusions that the user cannot turn off. */
export function isBuiltinExcluded(path: string): boolean {
	for (const artifact of LEGACY_ARTIFACTS) {
		if (artifact.endsWith("/") ? path.startsWith(artifact) : path === artifact) return true;
	}
	// Hidden files/folders (".trash", ".git", the config dir…) are never synced: a segment
	// starting with "." is one at the start or right after a slash (no split per call).
	return path.startsWith(".") || path.includes("/.");
}

/** Parses the settings text area: one pattern per line. */
export function parseExclusionText(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/**
 * Converts Google Drive Sync blacklist entries (comma-separated, matched as substrings,
 * an empty entry matching everything) into `contains:` rules with the same
 * meaning, minus the empty-entry bug.
 */
export function migrateLegacyBlacklist(entries: readonly string[]): string[] {
	const out: string[] = [];
	for (const entry of entries.join(",").split(",")) {
		const value = entry.trim();
		if (value && !out.includes(`${CONTAINS}${value}`)) out.push(`${CONTAINS}${value}`);
	}
	return out;
}
