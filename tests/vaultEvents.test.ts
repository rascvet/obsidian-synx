import { describe, expect, it } from "vitest";
import { EXPECTED_EVENT_MS, EditorFocus, ExpectedEvents, HOT_MS, HotPaths, outermostFolders } from "../src/obsidian/vaultEvents";

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
	let t = start;
	return { now: () => t, advance: (ms) => (t += ms) };
}

describe("ExpectedEvents", () => {
	it("absorbs exactly one event per expectation, so a real edit right after a download is seen", () => {
		const c = clock();
		const expected = new ExpectedEvents(c.now);
		expected.expect("Note.md");
		// The download's own modify event…
		expect(expected.consume("Note.md")).toBe(true);
		// …and the user's save a moment later is a real change.
		c.advance(500);
		expect(expected.consume("Note.md")).toBe(false);
	});

	it("lapses when no event came (the write failed), so later events count", () => {
		const c = clock();
		const expected = new ExpectedEvents(c.now);
		expected.expect("Note.md");
		c.advance(EXPECTED_EVENT_MS);
		expect(expected.has("Note.md")).toBe(false);
		expect(expected.consume("Note.md")).toBe(false);
		expect(expected.size).toBe(0);
	});

	it("is unaffected by other paths", () => {
		const expected = new ExpectedEvents(clock().now);
		expected.expect("a.md");
		expect(expected.consume("b.md")).toBe(false);
		expect(expected.consume("a.md")).toBe(true);
	});

	it("counts repeated expectations for one path", () => {
		const expected = new ExpectedEvents(clock().now);
		expected.expect("tmp");
		expected.expect("tmp");
		expect(expected.consume("tmp")).toBe(true);
		expect(expected.consume("tmp")).toBe(true);
		expect(expected.consume("tmp")).toBe(false);
	});

	it("restarts the count when an expired expectation is renewed", () => {
		const c = clock();
		const expected = new ExpectedEvents(c.now);
		expected.expect("a.md");
		c.advance(EXPECTED_EVENT_MS + 1);
		expected.expect("a.md");
		expect(expected.consume("a.md")).toBe(true);
		expect(expected.consume("a.md")).toBe(false);
	});

	it("treats a rename as the sync's own only when both paths were expected", () => {
		const expected = new ExpectedEvents(clock().now);
		expected.expect("old.md");
		expect(expected.consumeRename("old.md", "new.md")).toBe(false);
		// Nothing was consumed by the failed match.
		expect(expected.has("old.md")).toBe(true);
		expected.expect("new.md");
		expect(expected.consumeRename("old.md", "new.md")).toBe(true);
		// A user renaming it back right after is a real rename.
		expect(expected.consumeRename("new.md", "old.md")).toBe(false);
	});

	it("absorbs both steps of a case-only rename through a temporary name", () => {
		const expected = new ExpectedEvents(clock().now);
		// The executor announces both names, the adapter the temporary one twice.
		expected.expect("note.md");
		expected.expect("Note.md");
		expected.expect("note.md.sync-rename-x");
		expected.expect("note.md.sync-rename-x");
		expect(expected.consumeRename("note.md", "note.md.sync-rename-x")).toBe(true);
		expect(expected.consumeRename("note.md.sync-rename-x", "Note.md")).toBe(true);
		expect(expected.size).toBe(0);
	});

	it("sweeps expired entries instead of growing with every synced path", () => {
		const c = clock();
		const expected = new ExpectedEvents(c.now);
		for (let i = 0; i < 1000; i++) {
			expected.expect(`f${i}.md`);
			c.advance(EXPECTED_EVENT_MS / 10);
		}
		expect(expected.size).toBeLessThan(100);
	});
});

describe("HotPaths", () => {
	it("is hot for HOT_MS after the last touch", () => {
		const c = clock();
		const hot = new HotPaths(c.now);
		expect(hot.isHot("a.canvas")).toBe(false);
		hot.touch("a.canvas");
		c.advance(HOT_MS - 1);
		expect(hot.isHot("a.canvas")).toBe(true);
		hot.touch("a.canvas");
		c.advance(HOT_MS - 1);
		expect(hot.isHot("a.canvas")).toBe(true);
		c.advance(1);
		expect(hot.isHot("a.canvas")).toBe(false);
		expect(hot.size).toBe(0);
	});

	it("tracks paths independently", () => {
		const hot = new HotPaths(clock().now);
		hot.touch("a.md");
		expect(hot.isHot("b.md")).toBe(false);
		expect(hot.isHot("a.md")).toBe(true);
	});

	it("sweeps paths that cooled down", () => {
		const c = clock();
		const hot = new HotPaths(c.now);
		for (let i = 0; i < 1000; i++) {
			hot.touch(`f${i}.md`);
			c.advance(HOT_MS / 10);
		}
		expect(hot.size).toBeLessThan(100);
	});
});

describe("EditorFocus", () => {
	it("reports the editor the focus left, so its pending save is covered", () => {
		const focus = new EditorFocus();
		expect(focus.focus("Board.canvas")).toBeNull();
		// Still there (a re-focus, or the file-open event after the leaf change).
		expect(focus.focus("Board.canvas")).toBeNull();
		// Into a Markdown note: the canvas lost the focus.
		expect(focus.focus(null)).toBe("Board.canvas");
		expect(focus.focus(null)).toBeNull();
		expect(focus.focus("a.base")).toBeNull();
		expect(focus.focus("b.canvas")).toBe("a.base");
	});

	it("together with HotPaths keeps a just-left canvas from being overwritten", () => {
		const c = clock();
		const hot = new HotPaths(c.now);
		const focus = new EditorFocus();
		focus.focus("Board.canvas");
		const left = focus.focus(null);
		if (left) hot.touch(left);
		// Obsidian writes a view's edits about 2 s after the last change.
		c.advance(2_000);
		expect(hot.isHot("Board.canvas")).toBe(true);
	});
});

describe("outermostFolders", () => {
	it("keeps only the folders that are not inside another deleted one", () => {
		expect(outermostFolders(["a/b", "a", "a/b/c", "a b", "a b/c", "x/y", "x/yz"])).toEqual(["a", "a b", "x/y", "x/yz"]);
	});

	it("does not mistake a name prefix for a parent folder", () => {
		expect(outermostFolders(["Notes", "Notes 2024"])).toEqual(["Notes", "Notes 2024"]);
	});

	it("drops duplicates", () => {
		expect(outermostFolders(["a", "a"])).toEqual(["a"]);
		expect(outermostFolders([])).toEqual([]);
	});
});
