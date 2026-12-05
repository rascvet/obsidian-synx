import { afterEach, describe, expect, it, vi } from "vitest";
import { Logger } from "../src/util/logger";

function clock(start = Date.parse("2026-06-01T10:00:00.000Z")): { now: () => number; tick: () => void } {
	let time = start;
	return { now: () => time, tick: () => void (time += 1000) };
}

describe("Logger redaction", () => {
	it("redacts registered secrets and Google token shapes", () => {
		const logger = new Logger("t");
		logger.addSecret("my-refresh-secret");
		expect(logger.redact("a my-refresh-secret b")).toBe("a [redacted] b");
		expect(logger.redact("ya29.abc-DEF_1.2")).toBe("[redacted]");
		expect(logger.redact("token 1//0abcdefghijkl")).toBe("token [redacted]");
		expect(logger.redact("Authorization: Bearer abc.def")).toBe("Authorization: Bearer [redacted]");
	});

	it("ignores secrets too short to be real (they would mangle ordinary text)", () => {
		const logger = new Logger("t");
		logger.addSecret("short");
		logger.addTemporarySecret("tiny");
		logger.addSecret(null);
		logger.addTemporarySecret(undefined);
		expect(logger.redact("short tiny")).toBe("short tiny");
	});

	// adv-quality#8: one access token an hour must not make every log line slower forever.
	it("keeps only the last four temporary secrets (access tokens)", () => {
		const logger = new Logger("t");
		for (let i = 1; i <= 6; i++) logger.addTemporarySecret(`access-token-${i}`);
		expect(logger.redact("access-token-1 access-token-2")).toBe("access-token-1 access-token-2");
		expect(logger.redact("access-token-3 access-token-4 access-token-5 access-token-6")).toBe(
			"[redacted] [redacted] [redacted] [redacted]",
		);
	});

	it("re-registering a temporary secret makes it the newest", () => {
		const logger = new Logger("t");
		for (let i = 1; i <= 4; i++) logger.addTemporarySecret(`access-token-${i}`);
		logger.addTemporarySecret("access-token-1");
		logger.addTemporarySecret("access-token-5");
		expect(logger.redact("access-token-1")).toBe("[redacted]");
		expect(logger.redact("access-token-2")).toBe("access-token-2");
	});

	it("keeps permanent secrets however many temporary ones follow", () => {
		const logger = new Logger("t");
		logger.addSecret("refresh-token-value");
		for (let i = 0; i < 20; i++) logger.addTemporarySecret(`access-token-${i}`);
		expect(logger.redact("refresh-token-value")).toBe("[redacted]");
	});

	it("redacts before storing an entry", () => {
		const logger = new Logger("t");
		logger.addTemporarySecret("access-token-1");
		logger.info("got access-token-1", { token: "access-token-1" });
		expect(logger.getEntries()[0]?.message).toBe('got [redacted] {"token":"[redacted]"}');
	});
});

describe("Logger buffer", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("returns the entries oldest first with their level and time", () => {
		const time = clock();
		const logger = new Logger("t", 100, time.now);
		logger.debug("one");
		time.tick();
		logger.warn("two");
		time.tick();
		logger.info("three");
		time.tick();
		logger.error("four", new Error("boom"));
		expect(logger.getEntries().map((e) => `${e.level}:${e.message}`)).toEqual([
			"debug:one",
			"warn:two",
			"info:three",
			"error:four Error: boom",
		]);
		expect(logger.getEntries()[1]?.time).toBe(time.now() - 2000);
		expect(logger.format().split("\n")[3]).toBe("2026-06-01T10:00:03.000Z ERROR four Error: boom");
	});

	// adv-quality#8: per-cycle debug noise must not evict the warnings and errors of a bug report.
	it("keeps warnings and errors when a flood of debug lines fills the buffer", () => {
		const logger = new Logger("t", 10);
		logger.error("the error that matters");
		logger.warn("an earlier warning");
		for (let i = 0; i < 500; i++) logger.debug(`Plan warning ${i}`);

		const entries = logger.getEntries();
		expect(entries.filter((e) => e.level === "debug")).toHaveLength(10);
		expect(entries.at(-1)?.message).toBe("Plan warning 499");
		expect(entries.slice(0, 2).map((e) => e.message)).toEqual(["the error that matters", "an earlier warning"]);
	});

	it("bounds warnings and errors too (a quarter of the capacity, at least 50)", () => {
		const small = new Logger("t", 10);
		for (let i = 0; i < 80; i++) small.warn(`w${i}`);
		expect(small.getEntries()).toHaveLength(50);
		expect(small.getEntries()[0]?.message).toBe("w30");

		const large = new Logger("t", 1000);
		for (let i = 0; i < 300; i++) large.error(`e${i}`);
		expect(large.getEntries()).toHaveLength(250);
	});

	it("prints warnings to the console always, debug lines only with debug logging on", () => {
		const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const logger = new Logger("Synx");
		logger.debug("quiet");
		logger.warn("loud");
		expect(debug).not.toHaveBeenCalled();
		expect(warn).toHaveBeenCalledWith("[Synx] loud");
		logger.setDebug(true);
		logger.debug("now shown");
		expect(debug).toHaveBeenCalledWith("[Synx] now shown");
	});
});
