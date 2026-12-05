import { describe, expect, it } from "vitest";
import {
	CONTAINS,
	LEGACY_ARTIFACTS,
	compileExclusions,
	isBuiltinExcluded,
	migrateLegacyBlacklist,
	parseExclusionText,
} from "../src/sync/exclusions";

/** Asserts which of `paths` the compiled patterns exclude. */
function expectMatches(patterns: string[], excluded: string[], kept: string[]): void {
	const isExcluded = compileExclusions(patterns);
	for (const path of excluded) expect(isExcluded(path), `${JSON.stringify(patterns)} should exclude ${path}`).toBe(true);
	for (const path of kept) expect(isExcluded(path), `${JSON.stringify(patterns)} should keep ${path}`).toBe(false);
}

describe("compileExclusions", () => {
	it("matches nothing without patterns", () => {
		expectMatches([], [], ["a.md", "Templates/x.md", ""]);
		expectMatches(["", "   ", "# just a comment"], [], ["a.md", "# just a comment"]);
	});

	describe("segment patterns (no slash)", () => {
		it("match a file or folder segment with that name at any depth", () => {
			expectMatches(
				["Templates"],
				["Templates", "Templates/a.md", "x/Templates/a.md", "x/y/Templates", "x/Templates/deep/er/file.png"],
				["MyTemplates/a.md", "Templates2/a.md", "x/TemplatesOld/a.md", "Template/a.md", "a.md"],
			);
		});

		it("also match the note named like the pattern (the note-without-extension rule)", () => {
			expectMatches(
				["Templates"],
				["Templates.md", "x/Templates.md", "x/TEMPLATES.MD"],
				["Templates2.md", "Templates.excalidraw.md"],
			);
		});

		it("apply the note rule to the last segment only", () => {
			expectMatches(["Templates"], [], ["Templates.md/child.md", "x/Templates.d/file"]);
		});

		it("are case-insensitive", () => {
			expectMatches(["templates"], ["TEMPLATES/a.md", "x/Templates.MD", "tEmPlAtEs"], []);
			expectMatches(["TEMPLATES"], ["templates/a.md"], []);
		});

		it("are trimmed", () => {
			expectMatches(["  Templates \t"], ["Templates/a.md"], ["a.md"]);
		});

		it("treat regex metacharacters literally", () => {
			expectMatches(["Notes (old)"], ["Notes (old)/a.md", "x/Notes (old).md"], ["Notes old/a.md", "Notes (old"]);
			expectMatches(["a+b"], ["a+b.md"], ["aab.md", "ab.md"]);
			expectMatches(["[draft]"], ["[draft].md"], ["d.md", "draft.md"]);
			expectMatches(["v1.2"], ["v1.2/x.md"], ["v1x2/x.md"]);
			expectMatches(["$HOME^"], ["$HOME^/x"], ["HOME/x"]);
		});
	});

	describe("anchored patterns (with a slash)", () => {
		it("match the path from the vault root and everything below it", () => {
			expectMatches(
				["Daily/Templates"],
				["Daily/Templates", "Daily/Templates/a.md", "Daily/Templates/sub/deep/x.png", "daily/templates/A.md"],
				["Other/Daily/Templates/a.md", "Templates/a.md", "Daily/TemplatesOld/a.md", "Daily/a.md", "Daily"],
			);
		});

		it("ignore leading './', leading and trailing slashes and accept backslashes", () => {
			for (const pattern of ["/Daily/Templates", "./Daily/Templates", "Daily/Templates/", "Daily\\Templates", "Daily//Templates"]) {
				expectMatches([pattern], ["Daily/Templates/a.md"], ["Other/Daily/Templates/a.md", "Daily/x.md"]);
			}
		});

		// The leading "/" used to be stripped before the "contains a slash?" test, so "/Templates"
		// matched "Templates" at any depth. In gitignore a leading slash anchors at the root.
		it("treat a leading slash or './' as a root anchor for single-segment patterns (gitignore)", () => {
			for (const pattern of ["/Templates", "./Templates", "\\Templates", "/Templates/"]) {
				expectMatches([pattern], ["Templates", "Templates/a.md", "templates/sub/b.md"], ["Projects/Templates/a.md", "x/Templates"]);
			}
			// Anchored like "Daily/Templates": no note-without-extension rule.
			expectMatches(["/Templates"], [], ["Templates.md"]);
			expectMatches(["/*.mp4"], ["a.mp4"], ["x/a.mp4"]);
			// Without the slash it still matches at any depth.
			expectMatches(["Templates"], ["Projects/Templates/a.md"], []);
		});

		it("a pattern of only slashes is ignored", () => {
			expectMatches(["/", "//", "./"], [], ["a.md", "a/b.md"]);
		});
	});

	describe("globs", () => {
		it("'*' matches within one segment", () => {
			expectMatches(["*.mp4"], ["a.mp4", "x/y/Video.MP4", "clip.mp4/inner.md"], ["a.mp4x", "a.mp", "mp4"]);
			expectMatches(["Daily/*.md"], ["Daily/a.md", "Daily/.md"], ["Daily/sub/a.md", "a.md", "Other/Daily/a.md"]);
			expectMatches(["draft*"], ["drafts/a.md", "draft", "x/draft-1.md"], ["mydraft.md"]);
		});

		it("'**/' matches zero or more folders", () => {
			expectMatches(
				["**/drafts"],
				["drafts", "drafts/a.md", "a/drafts", "a/b/drafts/c.md"],
				["a/mydrafts", "drafts2/a.md"],
			);
			expectMatches(["a/**/z.md"], ["a/z.md", "a/b/z.md", "a/b/c/z.md"], ["b/a/z.md", "a/b/zz.md"]);
		});

		it("a trailing '/**' matches everything inside the folder but not the folder itself", () => {
			expectMatches(["notes/**"], ["notes/a.md", "notes/x/y.md", "Notes/A.md"], ["notes", "other/notes/a.md"]);
		});

		it("a bare '**' or '*' matches everything", () => {
			expectMatches(["**"], ["a.md", "a/b/c.md"], []);
			expectMatches(["*"], ["a.md", "a/b/c.md"], []);
		});

		it("'?' matches exactly one character within a segment", () => {
			expectMatches(["file?.md"], ["file1.md", "dir/fileX.md", "FILEa.MD"], ["file.md", "file10.md"]);
			expectMatches(["a?b"], ["a-b"], ["a/b", "ab"]);
		});
	});

	describe("comments and blank lines", () => {
		it("are ignored", () => {
			expectMatches(["# Templates", "   # indented", "", "  ", "\t", "Archive"], ["Archive/a.md"], ["Templates/a.md"]);
		});

		it("only start at the beginning of the line", () => {
			expectMatches(["notes#1"], ["notes#1/a.md"], ["notes/a.md"]);
		});
	});

	describe("contains: rules", () => {
		it("match any path containing the text, across segments, case-insensitively", () => {
			expectMatches(
				["contains:draft"],
				["My Drafts/a.md", "a/b-draft.md", "DRAFT", "x/y/z_draft_/q.png"],
				["notes/final.md", "dra/ft.md"],
			);
			expectMatches(["contains:Daily/Tem"], ["Daily/Templates/x.md", "Old/Daily/Tem.md"], ["Daily/x.md"]);
		});

		it("accept the prefix in any case and keep inner spaces", () => {
			expectMatches(["CONTAINS:Secret Plan"], ["x/secret plan.md"], ["x/secret-plan.md"]);
			expectMatches(["Contains:x y"], ["ax yb"], ["axyb"]);
		});

		it("normalize the needle (backslashes, NFC)", () => {
			expectMatches(["contains:Daily\\Tem"], ["Daily/Templates/x.md"], []);
			expectMatches(["contains:Café"], ["Café/menu.md"], ["Cafe/menu.md"]);
		});

		it("normalize non-breaking spaces and compose accents in the needle", () => {
			const nbsp = String.fromCharCode(0xa0);
			const narrowNbsp = String.fromCharCode(0x202f);
			const decomposed = `Cafe${String.fromCharCode(0x301)}`;
			const composed = `Caf${String.fromCharCode(0xe9)}`;
			expectMatches([`contains:${decomposed}`], [`${composed}/menu.md`], ["Cafe/menu.md"]);
			expectMatches([`contains:a${nbsp}b`, `contains:c${narrowNbsp}d`], ["x/a b.md", "c d.md"], ["ab.md"]);
		});

		it("ignore an empty needle instead of matching everything", () => {
			expectMatches(["contains:", "contains:   "], [], ["a.md", "a/b/c.md"]);
		});

		it("keep slashes at either end of the needle significant (literal substring)", () => {
			expectMatches(["contains:Archive/"], ["Archive/x.md", "Old/Archive/y.md"], ["Archived ideas.md", "Archive.md"]);
			expectMatches(["contains:/Private/"], ["Notes/Private/a.md"], ["Private.md", "Private/a.md"]);
			// A lone "/" is a real needle, as it was in 0.9.x: everything inside a folder.
			expectMatches(["contains:/"], ["a/b/c.md"], ["a.md"]);
		});

		it("combine with other rules", () => {
			expectMatches(
				["contains:tmp", "Archive", "Daily/Old", "*.mp4"],
				["a/tmp.md", "x/Archive/y.md", "Daily/Old/1.md", "v.mp4"],
				["a/b.md", "Daily/New/1.md"],
			);
		});
	});
});

describe("compileExclusions: remembered verdicts (adv-quality#2)", () => {
	it("answers the same for a path asked about again", () => {
		const excluded = compileExclusions(["Archive/", "*.pdf", "contains:draft"]);
		for (let round = 0; round < 3; round++) {
			expect(excluded("Archive/old.md")).toBe(true);
			expect(excluded("notes/scan.pdf")).toBe(true);
			expect(excluded("notes/My Draft.md")).toBe(true);
			expect(excluded("notes/final.md")).toBe(false);
		}
	});

	it("a matcher compiled from other rules has its own verdicts", () => {
		const first = compileExclusions(["*.pdf"]);
		const second = compileExclusions(["*.md"]);
		for (let round = 0; round < 2; round++) {
			expect(first("a.pdf")).toBe(true);
			expect(second("a.pdf")).toBe(false);
			expect(first("a.md")).toBe(false);
			expect(second("a.md")).toBe(true);
		}
	});
});

describe("isBuiltinExcluded", () => {
	it.each([
		"pendingSync-gdrive-plugin",
		"error-log-gdrive-plugin.md",
		"verbose-log-gdrive-plugin.md",
		".attachment-tracking-obsidian-gdrive-sync/abc",
		".attachment-tracking-obsidian-gdrive-sync",
	])("excludes the legacy artifact %j", (path) => {
		expect(isBuiltinExcluded(path)).toBe(true);
	});

	it("covers every listed legacy artifact", () => {
		for (const artifact of LEGACY_ARTIFACTS) {
			const path = artifact.endsWith("/") ? `${artifact}file` : artifact;
			expect(isBuiltinExcluded(path), path).toBe(true);
		}
	});

	it.each([".obsidian/workspace.json", ".trash/x.md", "a/.hidden/b.md", "a/b/.DS_Store", ".gitignore", "x/.git/config", "a.b/.c", "a/b./.c.md"])(
		"excludes a path with a hidden segment: %j",
		(path) => {
			expect(isBuiltinExcluded(path)).toBe(true);
		},
	);

	it.each([
		"notes/x.md",
		"a.b/c.md",
		"Notes/v1.2/file.md",
		"notes/error-log-gdrive-plugin.md",
		"pendingSync-gdrive-plugin.md",
		"error-log-gdrive-plugin",
		"file.",
		"a./b.md",
		"notes/x..md",
		"v1.0/5/x.md",
	])("keeps the ordinary path %j", (path) => {
		expect(isBuiltinExcluded(path)).toBe(false);
	});
});

describe("parseExclusionText", () => {
	it("splits on LF and CRLF, trims and drops blank lines", () => {
		expect(parseExclusionText("Templates\r\n  *.mp4  \n\n\t\n# comment\ncontains:x\n")).toEqual([
			"Templates",
			"*.mp4",
			"# comment",
			"contains:x",
		]);
	});

	it("returns an empty list for empty or blank text", () => {
		expect(parseExclusionText("")).toEqual([]);
		expect(parseExclusionText(" \n\r\n\t")).toEqual([]);
	});

	it("round-trips with join('\\n')", () => {
		const rules = ["Templates", "Daily/Archive", "contains:draft"];
		expect(parseExclusionText(rules.join("\n"))).toEqual(rules);
	});
});

describe("migrateLegacyBlacklist", () => {
	it("turns entries into contains: rules", () => {
		expect(migrateLegacyBlacklist(["Templates", "Private/Journal"])).toEqual([
			`${CONTAINS}Templates`,
			`${CONTAINS}Private/Journal`,
		]);
	});

	it("drops empty and whitespace-only entries", () => {
		expect(migrateLegacyBlacklist([])).toEqual([]);
		expect(migrateLegacyBlacklist([""])).toEqual([]);
		expect(migrateLegacyBlacklist(["", "  ", "Templates", ""])).toEqual(["contains:Templates"]);
	});

	it("splits comma-separated entries and trims them", () => {
		expect(migrateLegacyBlacklist(["a,b", " c , ,d "])).toEqual(["contains:a", "contains:b", "contains:c", "contains:d"]);
	});

	it("deduplicates while keeping the first occurrence order", () => {
		expect(migrateLegacyBlacklist(["b", "a", " b ", "a,b,c"])).toEqual(["contains:b", "contains:a", "contains:c"]);
	});

	it("keeps the original text of each entry (case, inner spaces, slashes)", () => {
		expect(migrateLegacyBlacklist(["My Notes/Drafts/", "Foo", "foo"])).toEqual([
			"contains:My Notes/Drafts/",
			"contains:Foo",
			"contains:foo",
		]);
	});

	describe("preserves 0.9.x substring semantics", () => {
		// 0.9.x: `path.includes(entry)` for every entry; the settings text area was split on ",".
		const legacyMatcher = (entries: string[]) => (path: string) =>
			entries.some((entry) => path.includes(entry));

		const samplePaths = [
			"Templates/Daily.md",
			"Notes/My Templates.md",
			"Private/Journal/2024-01-01.md",
			"Private/Notes.md",
			"Work/project-draft.md",
			"Work/final.md",
			"Attachments/image.png",
			"tmp.md",
			"a/b/c/tmp/d.md",
		];

		it("excludes every path the old blacklist excluded", () => {
			const legacyText = "Templates, Private/Journal,draft,tmp";
			const oldEntries = legacyText.split(",");
			// Leading spaces were significant in 0.9.x; users meant the trimmed names.
			const oldTrimmed = legacyMatcher(oldEntries.map((e) => e.trim()));
			const isExcluded = compileExclusions(migrateLegacyBlacklist(oldEntries));
			for (const path of samplePaths) {
				if (oldTrimmed(path)) expect(isExcluded(path), path).toBe(true);
			}
		});

		it("matches exactly the old set for same-case entries without slashes at the ends", () => {
			const entries = ["Templates", "Private/Journal", "draft", "tmp"];
			const old = legacyMatcher(entries);
			const isExcluded = compileExclusions(migrateLegacyBlacklist(entries));
			for (const path of samplePaths) expect(isExcluded(path), path).toBe(old(path));
		});

		it("does not inherit the empty-entry bug (an empty entry matched every path)", () => {
			const entries = ["", "Templates"];
			expect(legacyMatcher(entries)("Work/final.md")).toBe(true);
			const isExcluded = compileExclusions(migrateLegacyBlacklist(entries));
			expect(isExcluded("Work/final.md")).toBe(false);
			expect(isExcluded("Templates/x.md")).toBe(true);
		});

		// The needle used to go through normalizeVaultPath, which strips leading/trailing slashes:
		// a migrated "Archive/" then also matched "Archived ideas.md", and "/Private/" matched
		// root-level "Private.md" (A16 promises the same substring semantics).
		it("keeps slashes at the ends of migrated entries significant", () => {
			const entries = ["Archive/", "/Private/"];
			const old = legacyMatcher(entries);
			const isExcluded = compileExclusions(migrateLegacyBlacklist(entries));
			for (const path of ["Archive/x.md", "Old/Archive/y.md", "Archived ideas.md", "Notes/Private/a.md", "Private.md"]) {
				expect(isExcluded(path), path).toBe(old(path));
			}
		});
	});
});
