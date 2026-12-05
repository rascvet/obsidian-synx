import { describe, expect, it } from "vitest";
import { PathAnonymizer } from "../src/app/debugLog";

const known = ["Therapy/2026-03 session notes.md", "Finance/tax-return.pdf", "Notes", "Daily/2026-12-05.md", "Idea (conflict 2026-12-04 1a2b3c).md"];

describe("PathAnonymizer", () => {
	it("replaces every segment with a short hash and keeps the extension", () => {
		const a = new PathAnonymizer("salt");
		const out = a.path("Therapy/2026-03 session notes.md");
		expect(out).toMatch(/^[0-9a-f]{6}\/[0-9a-f]{6}\.md$/);
		expect(out).not.toContain("Therapy");
	});

	it("is stable within a session and differs between sessions", () => {
		const a = new PathAnonymizer("one");
		expect(a.path("Finance/x.pdf")).toBe(a.path("Finance/x.pdf"));
		// The same folder gives the same pseudonym in every path.
		expect(a.path("Finance/x.pdf").split("/")[0]).toBe(a.path("Finance/y.pdf").split("/")[0]);
		expect(new PathAnonymizer("two").path("Finance/x.pdf")).not.toBe(a.path("Finance/x.pdf"));
	});

	it("keeps the conflict-copy suffix the plugin made up", () => {
		const out = new PathAnonymizer("s").path("Idea (conflict 2026-12-04 1a2b3c).md");
		expect(out).toMatch(/^[0-9a-f]{6} \(conflict 2026-12-04 1a2b3c\)\.md$/);
	});

	it("anonymises paths in free text, JSON and quotes, and leaves the rest alone", () => {
		const a = new PathAnonymizer("s");
		const log = [
			"2026-12-05T10:00:00.000Z WARN  upload Therapy/2026-03 session notes.md failed: HTTP 500",
			'2026-12-05T10:00:01.000Z INFO  Plan warning: {"type":"case-collision","path":"Finance/tax-return.pdf"}',
			'2026-12-05T10:00:02.000Z INFO  Created remote vault folder "Synx/Notes"',
			"2026-12-05T10:00:03.000Z INFO  Downloaded Daily/2026-12-05.md.",
			"2026-12-05T10:00:04.000Z INFO  Conflict: kept Idea (conflict 2026-12-04 1a2b3c).md",
		].join("\n");
		const out = a.anonymize(log, known);
		for (const secret of ["Therapy", "session notes", "tax-return", "Finance", "2026-12-05.md", "Idea"]) expect(out).not.toContain(secret);
		expect(out).not.toMatch(/Synx\/Notes/);
		expect(out).toContain(`upload ${a.path("Therapy/2026-03 session notes.md")} failed: HTTP 500`);
		expect(out).toContain(`"path":"${a.path("Finance/tax-return.pdf")}"`);
		expect(out).toContain(`"Synx/${a.path("Notes")}"`);
		expect(out).toContain(`Downloaded ${a.path("Daily/2026-12-05.md")}.`);
		// Timestamps, levels and messages are untouched.
		expect(out).toContain("2026-12-05T10:00:00.000Z WARN  upload ");
	});

	it("also hides the folders above a known file", () => {
		const a = new PathAnonymizer("s");
		expect(a.anonymize("renamed folder Therapy to Archive", ["Therapy/a.md"])).toBe(`renamed folder ${a.path("Therapy")} to Archive`);
	});

	it("does not touch a name that is only part of a longer word or path", () => {
		const a = new PathAnonymizer("s");
		expect(a.anonymize("NotesX and xNotes and Notes.mdx", ["Notes"])).toBe("NotesX and xNotes and Notes.mdx");
	});

	it("prefers the longest known path at a position", () => {
		const a = new PathAnonymizer("s");
		expect(a.anonymize("moved a b/c.md", ["a b/c.md", "a"])).toBe(`moved ${a.path("a b/c.md")}`);
	});

	it("leaves one- and two-letter names alone: they would hide ordinary words and reveal nothing", () => {
		const a = new PathAnonymizer("s");
		expect(a.anonymize("moved a file to Inbox", ["a", "to/x.md", "Inbox"])).toBe(`moved a file to ${a.path("Inbox")}`);
		// Inside a longer path they are still replaced, as part of it.
		expect(a.anonymize("wrote to/x.md", ["to/x.md"])).toBe(`wrote ${a.path("to/x.md")}`);
	});

	it("returns the text unchanged without known paths", () => {
		expect(new PathAnonymizer("s").anonymize("nothing here", [])).toBe("nothing here");
	});
});
