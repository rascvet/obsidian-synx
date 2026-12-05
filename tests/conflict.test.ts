import { describe, expect, it } from "vitest";
import { conflictCopyPath, formatConflictDate, isConflictCopy, placeConflictCopy, type KeptVersion } from "../src/sync/conflict";
import { duplicateConflictName } from "../src/sync/planner";
import { md5Hex } from "../src/util/md5";
import { Clock } from "./fakes/Clock";
import { FakeVault, encode } from "./fakes/FakeVault";

const HASH = "1a2b3c4d5e6f708192a3b4c5d6e7f809";
// Built from local date parts so the expected date holds in any time zone.
const MTIME = new Date(2026, 11, 4, 15, 30, 0).getTime();
const never = (): boolean => false;

describe("formatConflictDate", () => {
	it("formats the local date as YYYY-MM-DD with zero padding", () => {
		expect(formatConflictDate(new Date(2026, 11, 4))).toBe("2026-12-04");
		expect(formatConflictDate(new Date(2026, 0, 9, 23, 59))).toBe("2026-01-09");
		expect(formatConflictDate(new Date(1999, 9, 31))).toBe("1999-10-31");
	});
});

describe("conflictCopyPath", () => {
	it("puts the mtime date and the md5 prefix before the extension", () => {
		expect(conflictCopyPath("Notes/Idea.md", MTIME, HASH, never)).toBe("Notes/Idea (conflict 2026-12-04 1a2b3c).md");
	});

	it("is deterministic: same inputs give the same name", () => {
		const a = conflictCopyPath("Notes/Idea.md", MTIME, HASH, never);
		const b = conflictCopyPath("Notes/Idea.md", MTIME, HASH, never);
		expect(a).toBe(b);
		// A different time on the same local day still gives the same name.
		const sameDay = new Date(2026, 11, 4, 0, 0, 1).getTime();
		expect(conflictCopyPath("Notes/Idea.md", sameDay, HASH, never)).toBe(a);
	});

	it("changes with the content hash and the date", () => {
		const base = conflictCopyPath("Notes/Idea.md", MTIME, HASH, never);
		expect(conflictCopyPath("Notes/Idea.md", MTIME, `ffffff${HASH.slice(6)}`, never)).not.toBe(base);
		const nextDay = new Date(2026, 11, 5, 15, 30).getTime();
		expect(conflictCopyPath("Notes/Idea.md", nextDay, HASH, never)).toBe("Notes/Idea (conflict 2026-12-05 1a2b3c).md");
	});

	it("only uses the first 6 hash characters", () => {
		expect(conflictCopyPath("a.md", MTIME, `${HASH.slice(0, 6)}000000`, never)).toBe(
			conflictCopyPath("a.md", MTIME, HASH, never),
		);
	});

	it.each([
		["README", "README (conflict 2026-12-04 1a2b3c)"],
		["dir/README", "dir/README (conflict 2026-12-04 1a2b3c)"],
		["archive.tar.gz", "archive.tar (conflict 2026-12-04 1a2b3c).gz"],
		["dir.v2/file", "dir.v2/file (conflict 2026-12-04 1a2b3c)"],
		["dir.v2/Photo.JPG", "dir.v2/Photo (conflict 2026-12-04 1a2b3c).JPG"],
		["a/b/c/Board.canvas", "a/b/c/Board (conflict 2026-12-04 1a2b3c).canvas"],
		["dir/.env", "dir/.env (conflict 2026-12-04 1a2b3c)"],
	])("handles %j", (path, expected) => {
		expect(conflictCopyPath(path, MTIME, HASH, never)).toBe(expected);
	});

	it("appends a counter while the name is taken by other content", () => {
		const taken = new Set(["Notes/Idea (conflict 2026-12-04 1a2b3c).md", "Notes/Idea (conflict 2026-12-04 1a2b3c 2).md"]);
		const asked: string[] = [];
		const result = conflictCopyPath("Notes/Idea.md", MTIME, HASH, (candidate) => {
			asked.push(candidate);
			return taken.has(candidate);
		});
		expect(result).toBe("Notes/Idea (conflict 2026-12-04 1a2b3c 3).md");
		expect(asked).toEqual([
			"Notes/Idea (conflict 2026-12-04 1a2b3c).md",
			"Notes/Idea (conflict 2026-12-04 1a2b3c 2).md",
			"Notes/Idea (conflict 2026-12-04 1a2b3c 3).md",
		]);
	});

	it("gives the same counter for the same taken set", () => {
		const taken = new Set(["x (conflict 2026-12-04 1a2b3c)"]);
		const isTaken = (c: string): boolean => taken.has(c);
		expect(conflictCopyPath("x", MTIME, HASH, isTaken)).toBe("x (conflict 2026-12-04 1a2b3c 2)");
		expect(conflictCopyPath("x", MTIME, HASH, isTaken)).toBe("x (conflict 2026-12-04 1a2b3c 2)");
	});
});

describe("placeConflictCopy (shared by conflicts, lost updates and the legacy import)", () => {
	const version = (text: string): KeptVersion => ({ data: encode(text).buffer as ArrayBuffer, hash: md5Hex(encode(text)), mtime: MTIME });
	const nameFor = (text: string, n = 1): string => {
		const label = `conflict 2026-12-04 ${md5Hex(encode(text)).slice(0, 6)}`;
		return `Notes/Idea (${n > 1 ? `${label} ${n}` : label}).md`;
	};

	it("writes the version under its content-derived name, announcing the write first", async () => {
		const vault = new FakeVault(new Clock());
		const announced: string[] = [];
		const placed = await placeConflictCopy(vault, "Notes/Idea.md", version("mine"), {
			beforeWrite: (candidate) => {
				announced.push(candidate);
				expect(vault.has(candidate)).toBe(false);
			},
		});
		expect(placed).toEqual({ path: nameFor("mine"), created: true });
		expect(announced).toEqual([nameFor("mine")]);
		expect(vault.read(nameFor("mine"))).toBe("mine");
	});

	it("a repeated attempt finds the copy it already wrote instead of writing a second one", async () => {
		const vault = new FakeVault(new Clock());
		await placeConflictCopy(vault, "Notes/Idea.md", version("mine"));
		const again = await placeConflictCopy(vault, "Notes/Idea.md", version("mine"));
		expect(again).toEqual({ path: nameFor("mine"), created: false });
		expect(vault.paths()).toEqual([nameFor("mine")]);
		expect(vault.syncOps).toHaveLength(1);
	});

	it("skips names held by other content, by the sync, or by a file the vault does not list", async () => {
		const vault = new FakeVault(new Clock());
		// Other content under the first name (same size, so only the checksum tells them apart).
		vault.write(nameFor("mine"), "MINE");
		// An iCloud placeholder: the third name is taken on disk although nothing is listed there.
		vault.write(`Notes/.${nameFor("mine", 3).slice("Notes/".length)}.icloud`, "");
		const placed = await placeConflictCopy(vault, "Notes/Idea.md", version("mine"), {
			// Tracked by the sync (e.g. deleted here a moment ago, its deletion not synced yet).
			isTaken: (candidate) => candidate === nameFor("mine", 2),
		});
		expect(placed).toEqual({ path: nameFor("mine", 4), created: true });
		expect(vault.read(nameFor("mine"))).toBe("MINE");
		expect(vault.read(nameFor("mine", 4))).toBe("mine");
	});

	it("gives up with a local error when no name is free", async () => {
		const vault = new FakeVault(new Clock());
		await expect(placeConflictCopy(vault, "Notes/Idea.md", version("mine"), { isTaken: () => true })).rejects.toMatchObject({ kind: "local" });
	});
});

describe("duplicateConflictName (planner)", () => {
	it("uses the first 8 alphanumeric characters of the Drive id", () => {
		expect(duplicateConflictName("Notes/Idea.md", "1a2B-3c_4d5e6f")).toBe("Notes/Idea (conflict 1a2B3c4d).md");
		expect(duplicateConflictName("README", "abc")).toBe("README (conflict abc)");
		expect(duplicateConflictName("archive.tar.gz", "XYZ123")).toBe("archive.tar (conflict XYZ123).gz");
	});

	it("is deterministic", () => {
		expect(duplicateConflictName("a/b.md", "1AbCdEfGhIjK")).toBe(duplicateConflictName("a/b.md", "1AbCdEfGhIjK"));
		expect(duplicateConflictName("a/b.md", "1AbCdEfGhIjK")).not.toBe(duplicateConflictName("a/b.md", "2AbCdEfGhIjK"));
	});
});

describe("isConflictCopy", () => {
	const paths = ["Notes/Idea.md", "README", "archive.tar.gz", "dir.v2/file", "a/b/c/Board.canvas", "Photo.JPG"];

	it.each(paths)("recognizes conflictCopyPath output for %j (with and without a counter)", (path) => {
		expect(isConflictCopy(conflictCopyPath(path, MTIME, HASH, never))).toBe(true);
		const first = conflictCopyPath(path, MTIME, HASH, never);
		expect(isConflictCopy(conflictCopyPath(path, MTIME, HASH, (c) => c === first))).toBe(true);
	});

	it.each(paths)("recognizes duplicateConflictName output for %j", (path) => {
		expect(isConflictCopy(duplicateConflictName(path, "1AbC-dEf_GhIjKlMn"))).toBe(true);
		expect(isConflictCopy(duplicateConflictName(path, "x"))).toBe(true);
	});

	it.each([
		"Notes/Idea (conflict 2026-12-04 1a2b3c).md",
		"Notes/Idea (conflict 2026-12-04 1a2b3c 12).md",
		"README (conflict 2026-12-04 1a2b3c)",
		"Notes/Idea (conflict 1AbCdEfG).md",
		"Notes/Idea (conflict a).md",
	])("recognizes %j", (path) => {
		expect(isConflictCopy(path)).toBe(true);
	});

	it.each([
		"Notes/Idea.md",
		"Notes/Idea (conflict).md",
		"Notes/Idea (conflict ).md",
		"Notes/Idea (Conflict 2026-12-04 1a2b3c).md",
		"Notes/Idea(conflict 2026-12-04 1a2b3c).md",
		"Notes/Idea (conflict 2026-12-04 1A2B3C).md",
		"Notes/Idea (conflict 2026-12-04).md",
		"Notes/Idea (conflict 123456789).md",
		"Notes/Idea (conflict 2026-12-04 1a2b3c) final.md",
		"x (conflict abc)/file.md",
	])("rejects %j", (path) => {
		expect(isConflictCopy(path)).toBe(false);
	});
});
