import { md5Hex } from "../util/md5";
import { splitExtension } from "../util/paths";

/** Characters a path in a log line can start after. */
const BEFORE = new Set([..." \t\r\n\"'`([{<,:=/"]);
/** Characters a path in a log line can end before. */
const AFTER = new Set([..." \t\r\n\"'`)]}>,:;"]);
/** Sentence punctuation right after a path ("… failed for a.md."), as long as nothing but a gap follows. */
const TRAILING = new Set([...".!?"]);
/** Kept as is: says what kind of file it was, not what it is about. */
const EXTENSION = /^\.[A-Za-z0-9]{1,8}$/;
/** Conflict-copy suffix: dates and hashes the plugin made up itself. */
const CONFLICT_SUFFIX = / \(conflict [^)]*\)$/;
/** Shorter known names are left as they are. */
const MIN_KNOWN_LENGTH = 3;

function randomSalt(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Replaces file and folder names in a debug log with short pseudonyms, so the
 * log can be pasted into a public bug report without naming anyone's notes.
 * Each path segment becomes a 6-character hash that is the same everywhere in
 * one session (the structure of the log stays readable: the same file is
 * recognisable from line to line), and differs between sessions. Extensions
 * and the conflict-copy suffix are kept.
 */
export class PathAnonymizer {
	private readonly salt: string;
	private readonly names = new Map<string, string>();
	private readonly encoder = new TextEncoder();

	constructor(salt: string = randomSalt()) {
		this.salt = salt;
	}

	/** The pseudonym of one path. */
	path(path: string): string {
		return path
			.split("/")
			.map((segment) => this.segment(segment))
			.join("/");
	}

	/**
	 * Replaces every occurrence of a known path (and of each folder above it)
	 * that stands on its own in `text`: after a space, quote, bracket, colon,
	 * "=", "," or "/", and before a space, quote, bracket, colon, comma or
	 * sentence end. The longest known path at a position wins.
	 */
	anonymize(text: string, knownPaths: Iterable<string>): string {
		const known = new Set<string>();
		let longest = 0;
		for (const raw of knownPaths) {
			const parts = raw.split("/").filter(Boolean);
			for (let i = 1; i <= parts.length; i++) {
				const path = parts.slice(0, i).join("/");
				// A folder named "a" or "to" says nothing about anyone, but would hide those words everywhere in the log.
				if (path.length < MIN_KNOWN_LENGTH) continue;
				known.add(path);
				longest = Math.max(longest, path.length);
			}
		}
		if (!known.size) return text;
		let out = "";
		let i = 0;
		while (i < text.length) {
			const end = this.matchAt(text, i, known, longest);
			if (end > i) {
				out += this.path(text.slice(i, end));
				i = end;
			} else {
				out += text[i] ?? "";
				i++;
			}
		}
		return out;
	}

	/** End of the longest known path starting at `start`, or `start` when none does. */
	private matchAt(text: string, start: number, known: ReadonlySet<string>, longest: number): number {
		if (start > 0 && !BEFORE.has(text[start - 1] ?? "")) return start;
		for (let end = Math.min(text.length, start + longest); end > start; end--) {
			if (!endsHere(text, end)) continue;
			if (known.has(text.slice(start, end))) return end;
		}
		return start;
	}

	private segment(segment: string): string {
		if (!segment) return segment;
		let name = this.names.get(segment);
		if (name === undefined) {
			const [stem, ext] = splitExtension(segment);
			const keep = EXTENSION.test(ext) ? ext : "";
			const base = keep ? stem : segment;
			const conflict = CONFLICT_SUFFIX.exec(base)?.[0] ?? "";
			const hidden = base.slice(0, base.length - conflict.length);
			name = `${md5Hex(this.encoder.encode(`${this.salt}\u0000${hidden}`)).slice(0, 6)}${conflict}${keep}`;
			this.names.set(segment, name);
		}
		return name;
	}
}

function endsHere(text: string, end: number): boolean {
	if (end >= text.length) return true;
	const next = text[end] ?? "";
	if (AFTER.has(next)) return true;
	if (TRAILING.has(next)) return end + 1 >= text.length || AFTER.has(text[end + 1] ?? "");
	return false;
}
