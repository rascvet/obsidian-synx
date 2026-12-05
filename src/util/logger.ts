export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
	time: number;
	level: LogLevel;
	message: string;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

// Google OAuth access tokens ("ya29.") and refresh tokens ("1//"), plus bearer headers.
const TOKEN_PATTERNS: RegExp[] = [/ya29\.[\w.-]+/g, /\b1\/\/[\w.-]{10,}/g, /(Bearer\s+)[\w.-]+/gi];

/**
 * How many short-lived secrets (access tokens) are redacted literally. A new
 * one arrives every hour for as long as Obsidian runs; an expired token is
 * worthless, and Google's own tokens are caught by TOKEN_PATTERNS anyway.
 */
const TEMPORARY_SECRETS = 4;

interface Stored {
	/** Order of arrival across both rings, for merging them back. */
	seq: number;
	entry: LogEntry;
}

/**
 * Small logger with an in-memory ring buffer. Nothing is ever written into the
 * vault; the user can copy the buffer to the clipboard for bug reports.
 * Secrets are redacted before an entry is stored or printed.
 *
 * Warnings and errors have a ring of their own, so a burst of debug lines (a
 * vault with hundreds of repeated plan warnings, every cycle) cannot push the
 * entries a bug report needs most out of the log.
 */
export class Logger {
	private readonly chatter: Stored[] = [];
	private readonly important: Stored[] = [];
	private readonly importantCapacity: number;
	private seq = 0;
	/** Long-lived secrets (refresh tokens): kept for the whole session. */
	private readonly secrets = new Set<string>();
	/** Short-lived secrets (access tokens), oldest first: only the last few. */
	private readonly temporary: string[] = [];
	private consoleLevel: LogLevel = "warn";

	constructor(
		private readonly prefix: string,
		/** Entries of level debug and info kept; warn and error get a quarter of that on top (at least 50). */
		private readonly capacity = 1000,
		private readonly now: () => number = Date.now,
	) {
		this.importantCapacity = Math.max(50, Math.ceil(capacity / 4));
	}

	setDebug(enabled: boolean): void {
		this.consoleLevel = enabled ? "debug" : "warn";
	}

	/** Registers a literal secret (e.g. the refresh token) for redaction for the rest of the session. */
	addSecret(secret: string | null | undefined): void {
		if (secret && secret.length >= 8) this.secrets.add(secret);
	}

	/**
	 * Registers a short-lived secret (an access token) for redaction. Only the
	 * last few are kept: the redaction cost of each log line must not grow with
	 * uptime.
	 */
	addTemporarySecret(secret: string | null | undefined): void {
		if (!secret || secret.length < 8) return;
		const known = this.temporary.indexOf(secret);
		if (known >= 0) this.temporary.splice(known, 1);
		this.temporary.push(secret);
		if (this.temporary.length > TEMPORARY_SECRETS) this.temporary.splice(0, this.temporary.length - TEMPORARY_SECRETS);
	}

	debug(message: string, ...details: unknown[]): void {
		this.log("debug", message, details);
	}
	info(message: string, ...details: unknown[]): void {
		this.log("info", message, details);
	}
	warn(message: string, ...details: unknown[]): void {
		this.log("warn", message, details);
	}
	error(message: string, ...details: unknown[]): void {
		this.log("error", message, details);
	}

	/** Every kept entry, oldest first. */
	getEntries(): readonly LogEntry[] {
		const out: LogEntry[] = [];
		let a = 0;
		let b = 0;
		while (a < this.chatter.length || b < this.important.length) {
			const left = this.chatter[a];
			const right = this.important[b];
			if (right === undefined || (left !== undefined && left.seq < right.seq)) {
				if (left) out.push(left.entry);
				a++;
			} else {
				out.push(right.entry);
				b++;
			}
		}
		return out;
	}

	format(): string {
		return this.getEntries()
			.map((e) => `${new Date(e.time).toISOString()} ${e.level.toUpperCase().padEnd(5)} ${e.message}`)
			.join("\n");
	}

	redact(text: string): string {
		let out = text;
		for (const secret of this.secrets) out = out.split(secret).join("[redacted]");
		for (const secret of this.temporary) out = out.split(secret).join("[redacted]");
		for (const pattern of TOKEN_PATTERNS) {
			out = out.replace(pattern, (match, bearer: unknown) =>
				typeof bearer === "string" && /^Bearer/i.test(bearer) ? `${bearer}[redacted]` : "[redacted]",
			);
		}
		return out;
	}

	private log(level: LogLevel, message: string, details: unknown[]): void {
		const text = this.redact(details.length ? `${message} ${details.map(stringify).join(" ")}` : message);
		const important = LEVEL_ORDER[level] >= LEVEL_ORDER.warn;
		const ring = important ? this.important : this.chatter;
		const capacity = important ? this.importantCapacity : this.capacity;
		ring.push({ seq: this.seq++, entry: { time: this.now(), level, message: text } });
		if (ring.length > capacity) ring.splice(0, ring.length - capacity);
		if (LEVEL_ORDER[level] >= LEVEL_ORDER[this.consoleLevel]) {
			const line = `[${this.prefix}] ${text}`;
			if (level === "error") console.error(line);
			else if (level === "warn") console.warn(line);
			else console.debug(line);
		}
	}
}

function stringify(value: unknown): string {
	if (value instanceof Error) {
		const cause = (value as { cause?: unknown }).cause;
		return `${value.name}: ${value.message}${cause !== undefined ? ` (cause: ${stringify(cause)})` : ""}`;
	}
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}
