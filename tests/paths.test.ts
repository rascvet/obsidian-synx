import { describe, expect, it } from "vitest";
import {
	baseName,
	byCodeUnit,
	checkRemotePath,
	extensionOf,
	foldCase,
	normalizeVaultPath,
	parentPath,
	splitExtension,
	type RemotePathRules,
} from "../src/util/paths";

const POSIX: RemotePathRules = { configDir: ".obsidian", windows: false };
const WINDOWS: RemotePathRules = { configDir: ".obsidian", windows: true };

const reasonOf = (name: string, rules: RemotePathRules = POSIX): string => {
	const res = checkRemotePath(name, rules);
	return res.ok ? "ok" : res.reason;
};

describe("normalizeVaultPath", () => {
	it.each([
		["a/b/c.md", "a/b/c.md"],
		["a//b///c.md", "a/b/c.md"],
		["a\\b\\c.md", "a/b/c.md"],
		["a\\/\\b", "a/b"],
		["/a/b/", "a/b"],
		["///a", "a"],
		["\\\\server\\share", "server/share"],
		["/", ""],
		["", ""],
		["file.md", "file.md"],
	])("normalizes separators: %j -> %j", (input, expected) => {
		expect(normalizeVaultPath(input)).toBe(expected);
	});

	it("replaces no-break spaces (U+00A0, U+202F) with plain spaces", () => {
		expect(normalizeVaultPath("My\u00a0Notes/Idea\u202fone.md")).toBe("My Notes/Idea one.md");
	});

	it("converts NFD to NFC", () => {
		const nfd = "Cafe\u0301/Re\u0301sume\u0301.md";
		const result = normalizeVaultPath(nfd);
		expect(result).toBe("Caf\u00e9/R\u00e9sum\u00e9.md");
		expect(result).toBe(result.normalize("NFC"));
		expect(result.length).toBeLessThan(nfd.length);
	});

	it("is idempotent", () => {
		for (const input of ["\\a//b\u00a0c/", "Cafe\u0301", "x/y/z.md"]) {
			const once = normalizeVaultPath(input);
			expect(normalizeVaultPath(once)).toBe(once);
		}
	});
});

describe("parentPath / baseName", () => {
	it.each([
		["a/b/c.md", "a/b", "c.md"],
		["a/b", "a", "b"],
		["file.md", "", "file.md"],
		[".hidden", "", ".hidden"],
		["dir.with.dots/file", "dir.with.dots", "file"],
		["", "", ""],
	])("%j -> parent %j, base %j", (path, parent, base) => {
		expect(parentPath(path)).toBe(parent);
		expect(baseName(path)).toBe(base);
	});
});

describe("splitExtension / extensionOf", () => {
	it.each<[string, [string, string], string]>([
		["note.md", ["note", ".md"], "md"],
		["dir/note.md", ["dir/note", ".md"], "md"],
		["a/b/c/Photo.JPG", ["a/b/c/Photo", ".JPG"], "jpg"],
		["archive.tar.gz", ["archive.tar", ".gz"], "gz"],
		["README", ["README", ""], ""],
		["dir/README", ["dir/README", ""], ""],
		[".gitignore", [".gitignore", ""], ""],
		["dir/.env", ["dir/.env", ""], ""],
		[".config/settings.json", [".config/settings", ".json"], "json"],
		["dir.v2/file", ["dir.v2/file", ""], ""],
		["dir.v2/file.txt", ["dir.v2/file", ".txt"], "txt"],
		["Drawing.excalidraw.md", ["Drawing.excalidraw", ".md"], "md"],
	])("%j", (path, parts, ext) => {
		expect(splitExtension(path)).toEqual(parts);
		expect(parts[0] + parts[1]).toBe(path);
		expect(extensionOf(path)).toBe(ext);
	});
});

describe("checkRemotePath", () => {
	it("accepts ordinary paths and returns them normalized", () => {
		expect(checkRemotePath("Notes/Idea.md", POSIX)).toEqual({ ok: true, path: "Notes/Idea.md" });
		expect(checkRemotePath("Notes//Sub\\Idea.md", POSIX)).toEqual({ ok: true, path: "Notes/Sub/Idea.md" });
		expect(checkRemotePath("Notes/Idea.md/", POSIX)).toEqual({ ok: true, path: "Notes/Idea.md" });
		expect(checkRemotePath("My\u00a0Note.md", POSIX)).toEqual({ ok: true, path: "My Note.md" });
		expect(checkRemotePath("Cafe\u0301.md", POSIX)).toEqual({ ok: true, path: "Caf\u00e9.md" });
		expect(checkRemotePath("dir.v2/a.b.c.md", POSIX)).toEqual({ ok: true, path: "dir.v2/a.b.c.md" });
	});

	it("rejects an empty name", () => {
		expect(reasonOf("")).toBe("empty");
	});

	it.each(["/etc/passwd", "/", "\\Windows\\x", "\\\\server\\share\\x", "C:\\Windows\\x", "c:/x.md", "C:foo.md", "Z:"])(
		"rejects absolute path %j",
		(name) => {
			expect(reasonOf(name)).toBe("absolute");
			expect(reasonOf(name, WINDOWS)).toBe("absolute");
		},
	);

	it.each(["..", "../x.md", "a/../../x.md", "a\\..\\..\\x.md", "a/b/..", "./a.md", "a/./b.md", "."])(
		"rejects traversal %j",
		(name) => {
			expect(reasonOf(name)).toBe("traversal");
		},
	);

	it("treats a single leading letter plus colon as a drive path on every platform", () => {
		// Conservative: "a:b.md" is a legal POSIX name, but on Windows it is drive-relative.
		expect(reasonOf("a:b.md", POSIX)).toBe("absolute");
		expect(reasonOf("ab:c.md", POSIX)).toBe("ok");
	});

	it.each([".obsidian/plugins/evil/main.js", ".trash/x.md", "a/.git/config", ".env", "notes/.hidden.md", "..."])(
		"rejects hidden segment %j",
		(name) => {
			expect(reasonOf(name)).toBe("hidden");
		},
	);

	it.each(["a\u0000b.md", "line\nbreak.md", "tab\there.md", "dir\u001f/x.md", "del\u007f.md", "ok/cr\r.md"])(
		"rejects control characters in %j",
		(name) => {
			expect(reasonOf(name)).toBe("invalid-chars");
		},
	);

	describe("config dir", () => {
		const custom: RemotePathRules = { configDir: "config", windows: false };

		it.each(["config", "config/plugins/evil/main.js", "Config/app.json", "CONFIG/x"])(
			"rejects %j when the config dir is named 'config'",
			(name) => {
				expect(reasonOf(name, custom)).toBe("config-dir");
			},
		);

		it.each(["configuration/x.md", "config.md", "notes/config/x.md", "my config/x.md"])(
			"accepts %j that only resembles the config dir",
			(name) => {
				expect(reasonOf(name, custom)).toBe("ok");
			},
		);

		it("normalizes the configured name (slashes, spaces, case)", () => {
			const rules: RemotePathRules = { configDir: "/Vault\u00a0Config/", windows: false };
			expect(reasonOf("vault config/plugins/x/main.js", rules)).toBe("config-dir");
			expect(reasonOf("Vault Config", rules)).toBe("config-dir");
			expect(reasonOf("Vault Configs/x.md", rules)).toBe("ok");
		});

		it("reports the default dot config dir as hidden", () => {
			expect(reasonOf(".obsidian/app.json")).toBe("hidden");
			expect(reasonOf(".OBSIDIAN")).toBe("hidden");
		});

		it("skips the check when no config dir is given", () => {
			expect(reasonOf("config/x.md", { configDir: "", windows: false })).toBe("ok");
		});
	});

	describe("length limits", () => {
		it("allows a 255-byte ASCII component and rejects 256 bytes", () => {
			expect(reasonOf("a".repeat(255))).toBe("ok");
			expect(reasonOf("a".repeat(256))).toBe("too-long");
			expect(reasonOf(`dir/${"a".repeat(255)}`)).toBe("ok");
			expect(reasonOf(`${"a".repeat(256)}/file.md`)).toBe("too-long");
		});

		it("counts UTF-8 bytes, not characters (2-byte chars)", () => {
			// "é" is 2 bytes in UTF-8.
			expect(reasonOf(`${"\u00e9".repeat(127)}a`)).toBe("ok"); // 255 bytes
			expect(reasonOf("\u00e9".repeat(128))).toBe("too-long"); // 256 bytes, 128 chars
		});

		it("counts UTF-8 bytes, not characters (3-byte chars)", () => {
			expect(reasonOf("\u65e5".repeat(85))).toBe("ok"); // 255 bytes
			expect(reasonOf("\u65e5".repeat(86))).toBe("too-long"); // 258 bytes, 86 chars
		});

		it("counts UTF-8 bytes, not UTF-16 units (4-byte emoji)", () => {
			expect(reasonOf("\u{1f600}".repeat(63))).toBe("ok"); // 252 bytes
			expect(reasonOf("\u{1f600}".repeat(64))).toBe("too-long"); // 256 bytes, 128 UTF-16 units
		});

		it("measures the NFC form", () => {
			// NFD "e" + U+0301 is 3 bytes; NFC "é" is 2 bytes. 127 * 2 = 254 bytes after normalization.
			expect(reasonOf("e\u0301".repeat(127))).toBe("ok");
			expect(reasonOf("e\u0301".repeat(128))).toBe("too-long");
		});

		it("rejects a whole path longer than 1024 characters", () => {
			const at1024 = `${Array.from({ length: 4 }, () => "a".repeat(250)).join("/")}/${"b".repeat(20)}`;
			expect(at1024.length).toBe(1024);
			expect(reasonOf(at1024)).toBe("ok");
			expect(reasonOf(`${at1024}c`)).toBe("too-long");
		});
	});

	describe("Windows rules", () => {
		const windowsOnly = [
			"a<b.md",
			"a>b.md",
			"ab:c.md",
			"Re: why.md",
			'say "hi".md',
			"a|b.md",
			"what?.md",
			"star*.md",
			"name.",
			"name ",
			"dir./file.md",
			"dir /file.md",
			"CON",
			"con",
			"NUL",
			"nul.txt",
			"PRN.md",
			"AUX.tar.gz",
			"COM1",
			"com1.md",
			"LPT9.txt",
			"dir/CON/file.md",
			"dir/Nul.md",
		];

		it.each(windowsOnly)("rejects %j only when windows=true", (name) => {
			expect(reasonOf(name, WINDOWS)).toBe("invalid-chars");
			expect(reasonOf(name, POSIX)).toBe("ok");
		});

		it.each(["console.md", "CONTENT", "com10.md", "nullable.md", "Auxiliary.md", "a.b.c.md", "name .md", "LPT.md"])(
			"accepts %j on Windows",
			(name) => {
				expect(reasonOf(name, WINDOWS)).toBe("ok");
			},
		);
	});
});

describe("foldCase", () => {
	it("lowercases", () => {
		expect(foldCase("Notes/Idea.MD")).toBe("notes/idea.md");
		expect(foldCase("notes/idea.md")).toBe(foldCase("NOTES/IDEA.md"));
	});

	it("treats NFD and NFC spellings as the same key", () => {
		expect(foldCase("CAFE\u0301.md")).toBe(foldCase("caf\u00e9.md"));
		expect(foldCase("A\u0308rger.md")).toBe(foldCase("\u00e4rger.md"));
	});

	it("keeps different names apart", () => {
		expect(foldCase("a/b.md")).not.toBe(foldCase("a/c.md"));
		expect(foldCase("a/b.md")).not.toBe(foldCase("a b.md"));
	});
});

describe("byCodeUnit", () => {
	it("orders by UTF-16 code unit, the same on every device and locale", () => {
		expect(["b", "é", "B", "e", "a", "Z"].sort(byCodeUnit)).toEqual(["B", "Z", "a", "b", "e", "é"]);
		expect(byCodeUnit("a/b.md", "a/b.md")).toBe(0);
		expect(byCodeUnit("a", "ab")).toBeLessThan(0);
	});
});

describe("memoized path functions (adv-quality#2)", () => {
	it("answer the same on every call", () => {
		// The names asked about spell "é" decomposed (e + U+0301); the answers composed (U+00E9).
		for (let round = 0; round < 3; round++) {
			expect(normalizeVaultPath("Notes//Sub\\Café.md")).toBe("Notes/Sub/Café.md");
			expect(foldCase("CAFÉ.md")).toBe("café.md");
			expect(reasonOf("a".repeat(256))).toBe("too-long");
		}
	});

	it("keep the verdicts of different rule sets apart", () => {
		for (let round = 0; round < 2; round++) {
			expect(reasonOf("notes/a:b.md", POSIX)).toBe("ok");
			expect(reasonOf("notes/a:b.md", WINDOWS)).toBe("invalid-chars");
			expect(reasonOf("config/x.md", { configDir: "config", windows: false })).toBe("config-dir");
			expect(reasonOf("config/x.md", { configDir: "other", windows: false })).toBe("ok");
		}
	});

	it("checkRemotePath shares its answer object between calls (callers must not change it)", () => {
		expect(checkRemotePath("Notes/x.md", POSIX)).toBe(checkRemotePath("Notes/x.md", POSIX));
	});
});
