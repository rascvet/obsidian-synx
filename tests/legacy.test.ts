import { describe, expect, it } from "vitest";
import { equalIgnoringLegacyLastSync, stripLegacyLastSync } from "../src/sync/legacy";

const STAMP = "lastSync: Mon Jan 01 2024 10:00:00 GMT+0100 (Central European Standard Time)";

describe("stripLegacyLastSync", () => {
	describe("frontmatter that only held lastSync", () => {
		it("removes the whole block (LF)", () => {
			expect(stripLegacyLastSync(`---\n${STAMP}\n---\n# Title\n\nBody\n`)).toBe("# Title\n\nBody\n");
		});

		it("removes the whole block (CRLF)", () => {
			expect(stripLegacyLastSync(`---\r\n${STAMP}\r\n---\r\n# Title\r\nBody`)).toBe("# Title\r\nBody");
		});

		it("removes a block with only blank lines left", () => {
			expect(stripLegacyLastSync(`---\n\n${STAMP}\n\n---\nBody`)).toBe("Body");
		});

		it("handles a note that consisted only of the block", () => {
			expect(stripLegacyLastSync(`---\n${STAMP}\n---\n`)).toBe("");
			expect(stripLegacyLastSync(`---\n${STAMP}\n---`)).toBe("");
		});
	});

	describe("frontmatter with other properties", () => {
		it("keeps the other properties in order (LF)", () => {
			const input = `---\ntitle: Idea\n${STAMP}\ntags:\n  - a\n  - b\n---\nBody\n`;
			expect(stripLegacyLastSync(input)).toBe("---\ntitle: Idea\ntags:\n  - a\n  - b\n---\nBody\n");
		});

		it("keeps the other properties and line endings (CRLF)", () => {
			const input = `---\r\n${STAMP}\r\ntitle: Idea\r\naliases: [x]\r\n---\r\nBody\r\n`;
			expect(stripLegacyLastSync(input)).toBe("---\r\ntitle: Idea\r\naliases: [x]\r\n---\r\nBody\r\n");
		});

		it("removes lastSync wherever it sits in the block", () => {
			expect(stripLegacyLastSync(`---\n${STAMP}\na: 1\n---\nx`)).toBe("---\na: 1\n---\nx");
			expect(stripLegacyLastSync(`---\na: 1\n${STAMP}\n---\nx`)).toBe("---\na: 1\n---\nx");
			expect(stripLegacyLastSync(`---\na: 1\n${STAMP}\nb: 2\n---\nx`)).toBe("---\na: 1\nb: 2\n---\nx");
		});

		it("keeps the frontmatter when the note has no body", () => {
			expect(stripLegacyLastSync(`---\na: 1\n${STAMP}\n---`)).toBe("---\na: 1\n---");
		});

		it("leaves nested or similarly named keys alone", () => {
			const input = `---\n${STAMP}\nlastSyncedBy: me\nmeta:\n  lastSync: nested\n---\nBody`;
			expect(stripLegacyLastSync(input)).toBe("---\nlastSyncedBy: me\nmeta:\n  lastSync: nested\n---\nBody");
		});
	});

	describe("nothing to strip", () => {
		it("returns null without frontmatter", () => {
			expect(stripLegacyLastSync("")).toBeNull();
			expect(stripLegacyLastSync("# Title\n\nBody\n")).toBeNull();
			expect(stripLegacyLastSync("Text\n---\nlastSync: x\n---\n")).toBeNull();
		});

		it("returns null for frontmatter without lastSync", () => {
			expect(stripLegacyLastSync("---\ntitle: Idea\n---\nBody")).toBeNull();
			expect(stripLegacyLastSync("---\r\ntitle: Idea\r\n---\r\nBody")).toBeNull();
		});

		it("does not touch lastSync in the body", () => {
			expect(stripLegacyLastSync(`---\ntitle: Idea\n---\n${STAMP}\n`)).toBeNull();
			expect(stripLegacyLastSync(`# Title\n${STAMP}\n`)).toBeNull();
		});

		it("does not touch a file that starts with a horizontal rule but has no frontmatter", () => {
			expect(stripLegacyLastSync(`---\n\nIntro text\n${STAMP}\n`)).toBeNull();
			expect(stripLegacyLastSync("---\nJust a rule\n")).toBeNull();
			expect(stripLegacyLastSync(`--- \n${STAMP}\n---\nBody`)).toBeNull();
		});

		it("does not touch an empty frontmatter block", () => {
			expect(stripLegacyLastSync("---\n---\nBody")).toBeNull();
		});

		it("does not touch a file with a leading blank line", () => {
			expect(stripLegacyLastSync(`\n---\n${STAMP}\n---\nBody`)).toBeNull();
		});
	});

	describe("notes stamped by 0.9.x that began with a horizontal rule", () => {
		it("restores a note whose rule was not taken for frontmatter (block prepended)", () => {
			// 0.9.x prepended `---\nlastSync: …\n---\n` when it saw no frontmatter.
			const original = "---\nIntro after a rule\n";
			expect(stripLegacyLastSync(`---\n${STAMP}\n---\n${original}`)).toBe(original);
		});

		it("restores a note whose rule pair was taken for frontmatter (line inserted)", () => {
			// 0.9.x inserted the line after the first `---` when /^---\n[\s\S]*---/ matched.
			const original = "---\nIntro\n\n---\nMore text\n";
			const stamped = original.replace(/^---\n/, `---\n${STAMP}\n`);
			expect(stripLegacyLastSync(stamped)).toBe(original);
		});

		it("restores a CRLF note that 0.9.x stamped with LF", () => {
			const original = "---\r\ntitle: Idea\r\n---\r\nBody\r\n";
			expect(stripLegacyLastSync(`---\n${STAMP}\n---\n${original}`)).toBe(original);
		});
	});

	it("is idempotent: a stripped note has nothing left to strip", () => {
		const inputs = [
			`---\n${STAMP}\n---\nBody`,
			`---\na: 1\n${STAMP}\n---\nBody`,
			`---\r\na: 1\r\n${STAMP}\r\n---\r\nBody`,
		];
		for (const input of inputs) {
			const once = stripLegacyLastSync(input);
			expect(once).not.toBeNull();
			expect(stripLegacyLastSync(once ?? "")).toBeNull();
		}
	});
});

describe("equalIgnoringLegacyLastSync", () => {
	const bytes = (text: string): ArrayBuffer => {
		const encoded = new TextEncoder().encode(text);
		return encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
	};
	const raw = (values: number[]): ArrayBuffer => new Uint8Array(values).buffer;

	it("treats versions that differ only by the lastSync line as equal", () => {
		expect(equalIgnoringLegacyLastSync(bytes(`---\n${STAMP}\n---\nBody`), bytes("Body"))).toBe(true);
		expect(equalIgnoringLegacyLastSync(bytes(`---\na: 1\n${STAMP}\n---\nBody`), bytes("---\na: 1\nlastSync: other\n---\nBody"))).toBe(
			true,
		);
	});

	it("is false for different text, with or without the line", () => {
		expect(equalIgnoringLegacyLastSync(bytes(`---\n${STAMP}\n---\nBody`), bytes("Body edited"))).toBe(false);
		expect(equalIgnoringLegacyLastSync(bytes("one"), bytes("two"))).toBe(false);
	});

	it("is false when neither side carries the line (only that line may make versions equal)", () => {
		// A byte order mark is a real difference, although a default decoder drops it.
		const bom = String.fromCharCode(0xfeff);
		expect(new TextDecoder().decode(bytes(`${bom}Body`))).toBe("Body");
		expect(equalIgnoringLegacyLastSync(bytes(`${bom}Body`), bytes("Body"))).toBe(false);
		expect(equalIgnoringLegacyLastSync(bytes(`${bom}---\n${STAMP}\n---\nBody`), bytes("Body"))).toBe(false);
		expect(equalIgnoringLegacyLastSync(bytes("same"), bytes("same"))).toBe(false);
	});

	it("is false for content that is not valid UTF-8 (a legacy encoding), even where a lenient decoder sees equal text", () => {
		// cp1251 "ПРИВЕТ" vs "ПРИВЕД": invalid UTF-8; a lenient decoder turns each byte into U+FFFD.
		const a = raw([0xcf, 0xd0, 0xc8, 0xc2, 0xc5, 0xd2]);
		const b = raw([0xcf, 0xd0, 0xc8, 0xc2, 0xc5, 0xc4]);
		expect(new TextDecoder().decode(a)).toBe(new TextDecoder().decode(b));
		expect(equalIgnoringLegacyLastSync(a, b)).toBe(false);

		// Same with a stamp on one side: the rest still differs byte for byte.
		const stamp = new TextEncoder().encode(`---\n${STAMP}\n---\n`);
		const stamped = new Uint8Array(stamp.byteLength + 6);
		stamped.set(stamp);
		stamped.set(new Uint8Array(a), stamp.byteLength);
		expect(new TextDecoder().decode(stamped).endsWith(new TextDecoder().decode(b))).toBe(true);
		expect(equalIgnoringLegacyLastSync(stamped.buffer, b)).toBe(false);
	});
});
