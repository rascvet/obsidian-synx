/**
 * Removes the `lastSync:` property that Google Drive Sync 0.9.x injected into
 * every note's frontmatter. Returns null when the content has nothing to strip.
 *
 * Only the frontmatter block at the very start of the note is touched. If the
 * block becomes empty (the legacy plugin created `---\nlastSync: …\n---\n` for
 * notes that had no frontmatter) the whole block is removed.
 */
export function stripLegacyLastSync(content: string): string | null {
	const match = /^---(\r?\n)([\s\S]*?)\r?\n---(\r?\n|$)/.exec(content);
	if (!match) return null;
	const [block, eol = "\n", body = "", after = ""] = match;
	const lines = body.split(/\r?\n/);
	const kept = lines.filter((line) => !/^lastSync:/.test(line));
	if (kept.length === lines.length) return null;
	const rest = content.slice(block.length);
	if (kept.every((line) => line.trim() === "")) return rest;
	return `---${eol}${kept.join(eol)}${eol}---${after}${rest}`;
}

/**
 * Strict UTF-8: invalid bytes throw instead of becoming U+FFFD (two different
 * versions in a legacy encoding would otherwise decode to the same text), and
 * a byte order mark is kept (with and without it are different files).
 */
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeStrict(data: ArrayBuffer): string | null {
	try {
		return strictUtf8.decode(data);
	} catch {
		return null;
	}
}

/**
 * Whether two versions of a note are the same apart from the old plugin's
 * `lastSync` line. Only then: versions that are not valid UTF-8, or where
 * neither side carries the line, are different whatever they decode to, so a
 * caller never treats a real edit as "equal" and drops it.
 */
export function equalIgnoringLegacyLastSync(a: ArrayBuffer, b: ArrayBuffer): boolean {
	const ta = decodeStrict(a);
	const tb = decodeStrict(b);
	if (ta === null || tb === null) return false;
	const sa = stripLegacyLastSync(ta);
	const sb = stripLegacyLastSync(tb);
	if (sa === null && sb === null) return false;
	return (sa ?? ta) === (sb ?? tb);
}
