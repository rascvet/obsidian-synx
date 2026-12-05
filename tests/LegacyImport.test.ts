import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveClient } from "../src/drive/DriveClient";
import { SyncError } from "../src/net/errors";
import { formatConflictDate } from "../src/sync/conflict";
import { isBuiltinExcluded } from "../src/sync/exclusions";
import { LEGACY_ROOT_FOLDER, importLegacyFiles, type LegacyImportDeps, type LegacyImportResult } from "../src/sync/LegacyImport";
import { Logger } from "../src/util/logger";
import { md5Hex } from "../src/util/md5";
import { Clock } from "./fakes/Clock";
import { FakeDrive, type DriveItem } from "./fakes/FakeDrive";
import { FakeVault, encode } from "./fakes/FakeVault";

// ------------------------------------------------------------------ harness

const VAULT = "My Vault";
const STAMP = "lastSync: Mon Jan 01 2024 10:00:00 GMT+0100 (Central European Standard Time)";
const DAY = 24 * 3_600_000;

interface World {
	clock: Clock;
	server: FakeDrive;
	/** obsidian/<vault>, the folder the old plugin used. */
	folder: string;
	vault: FakeVault;
	logger: Logger;
	run: (overrides?: Partial<LegacyImportDeps>) => Promise<LegacyImportResult>;
}

function setup(options: { caseInsensitive?: boolean } = {}): World {
	const clock = new Clock();
	const server = new FakeDrive(clock);
	const root = server.createFolderNow(LEGACY_ROOT_FOLDER, null);
	const folder = server.createFolderNow(VAULT, root.id).id;
	const vault = new FakeVault(clock, { caseInsensitive: options.caseInsensitive ?? false });
	const logger = new Logger("import", 2000, clock.now);
	return {
		clock,
		server,
		folder,
		vault,
		logger,
		run: (overrides = {}) =>
			importLegacyFiles({
				drive: server as unknown as DriveClient,
				vault,
				logger,
				vaultName: VAULT,
				folderIdHint: "",
				isExcluded: (path) => isBuiltinExcluded(path) || path.startsWith("Private/"),
				maxFileSize: 1024,
				windowsPaths: false,
				shouldStop: () => false,
				onProgress: () => undefined,
				...overrides,
			}),
	};
}

const md5 = (text: string): string => md5Hex(encode(text));

/** A file the old plugin uploaded, last modified `daysAgo` days before the clock. */
function old(w: World, name: string, text: string, options: { folder?: string; daysAgo?: number } = {}): DriveItem {
	const item = w.server.put(name, text, options.folder ?? w.folder);
	item.modifiedTime = w.clock.now() - (options.daysAgo ?? 1) * DAY;
	return item;
}

/** The conflict-copy name the import gives an old version. */
function copyName(stem: string, ext: string, item: DriveItem): string {
	return `${stem} (conflict ${formatConflictDate(new Date(item.modifiedTime))} ${(item.md5 ?? "").slice(0, 6)})${ext}`;
}

/** Nothing the import did to the vault overwrote, renamed or deleted a file. */
function expectOnlyCreations(vault: FakeVault): void {
	expect(vault.syncOps.every((op) => op.op === "write" && op.created)).toBe(true);
	expect(vault.trashBin).toEqual([]);
}

beforeEach(() => {
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

// ------------------------------------------------------------------ tests

describe("importLegacyFiles", () => {
	it("adds files missing here, skips identical ones and keeps both versions of differing ones", async () => {
		const w = setup();
		old(w, "Welcome.md", "# Welcome");
		old(w, "Notes/Idea.md", "idea from the old plugin");
		const differing = old(w, "Notes/Plan.md", "old plan", { daysAgo: 3 });
		old(w, "Same.md", "same");
		const png = old(w, "Images/pic.png", "");
		png.data = new Uint8Array([1, 2, 3, 250]);
		png.md5 = md5Hex(png.data);
		w.vault.write("Same.md", "same");
		w.vault.write("Notes/Plan.md", "new plan here");

		const result = await w.run();

		expect(result).toMatchObject({ folders: 1, total: 5, added: 3, identical: 1, skipped: [], failed: [], stopped: false });
		expect(w.vault.read("Welcome.md")).toBe("# Welcome");
		expect(w.vault.read("Notes/Idea.md")).toBe("idea from the old plugin");
		expect(new Uint8Array(await w.vault.readBinary("Images/pic.png"))).toEqual(new Uint8Array([1, 2, 3, 250]));
		// The file here stays; the old version sits next to it, named by its date and MD5.
		const copy = copyName("Notes/Plan", ".md", differing);
		expect(result.keptBoth).toEqual([{ path: "Notes/Plan.md", copy }]);
		expect(w.vault.read("Notes/Plan.md")).toBe("new plan here");
		expect(w.vault.read(copy)).toBe("old plan");
		expect(w.vault.read("Same.md")).toBe("same");
		expectOnlyCreations(w.vault);
	});

	it("treats versions that differ only by the old plugin's lastSync line as identical", async () => {
		const w = setup();
		old(w, "a.md", `---\n${STAMP}\n---\nBody`);
		old(w, "b.md", "---\ntags: x\n---\nText");
		w.vault.write("a.md", "Body");
		w.vault.write("b.md", `---\ntags: x\n${STAMP}\n---\nText`);
		const result = await w.run();
		expect(result).toMatchObject({ added: 0, identical: 2, keptBoth: [] });
		expect(w.vault.paths()).toEqual(["a.md", "b.md"]);
		expectOnlyCreations(w.vault);
	});

	it("never takes versions in a legacy encoding for equal (a lenient decoder would): both are kept", async () => {
		const w = setup();
		const item = old(w, "cp1251.md", "");
		item.data = new Uint8Array([0xcf, 0xd0, 0xc8, 0xc2, 0xc5, 0xd2]);
		item.md5 = md5Hex(item.data);
		w.vault.writeBytes("cp1251.md", new Uint8Array([0xcf, 0xd0, 0xc8, 0xc2, 0xc5, 0xc4]));
		const result = await w.run();
		expect(result.keptBoth).toEqual([{ path: "cp1251.md", copy: copyName("cp1251", ".md", item) }]);
	});

	it("is idempotent: running it again adds nothing and recognises the copies it made", async () => {
		const w = setup();
		old(w, "new.md", "from old");
		old(w, "diff.md", "old version");
		w.vault.write("diff.md", "current version");
		const first = await w.run();
		expect(first).toMatchObject({ added: 1, identical: 0 });
		expect(first.keptBoth).toHaveLength(1);
		const files = w.vault.files();
		const ops = w.vault.syncOps.length;

		const second = await w.run();
		expect(second).toMatchObject({ added: 0, identical: 2, keptBoth: [], failed: [], skipped: [] });
		expect(w.vault.files()).toEqual(files);
		expect(w.vault.syncOps).toHaveLength(ops);
	});

	it("reads every vault folder of the old plugin: duplicates under 'obsidian' and the recorded folder id", async () => {
		const w = setup();
		// A duplicate obsidian/<vault> (the old plugin sometimes created two) and another root.
		const root2 = w.server.createFolderNow(LEGACY_ROOT_FOLDER, null);
		const dup = w.server.createFolderNow(VAULT, w.server.findFoldersNow(LEGACY_ROOT_FOLDER, null)[0]?.id ?? null).id;
		const other = w.server.createFolderNow(VAULT, root2.id).id;
		// The folder recorded in the old settings, under another name (vault renamed since).
		const hinted = w.server.createFolderNow("Renamed vault", null).id;
		// Unrelated folders are not read.
		w.server.createFolderNow("Other vault", root2.id);
		const newest = old(w, "n.md", "newest", { folder: dup, daysAgo: 1 });
		const older = old(w, "n.md", "older", { folder: w.folder, daysAgo: 5 });
		const oldest = old(w, "n.md", "oldest", { folder: hinted, daysAgo: 9 });
		old(w, "only-other.md", "o", { folder: other });
		old(w, "only-hinted.md", "h", { folder: hinted });

		const result = await w.run({ folderIdHint: hinted });

		expect(result.folders).toBe(4);
		expect(result.total).toBe(5);
		// The newest version becomes the file, whatever order Drive lists folders in.
		expect(w.vault.read("n.md")).toBe("newest");
		expect(result.keptBoth.map((k) => k.copy).sort()).toEqual([copyName("n", ".md", older), copyName("n", ".md", oldest)].sort());
		expect(w.vault.read(copyName("n", ".md", older))).toBe("older");
		expect(w.vault.read(copyName("n", ".md", oldest))).toBe("oldest");
		expect(w.vault.read("only-other.md")).toBe("o");
		expect(w.vault.read("only-hinted.md")).toBe("h");
		expect(newest.id).not.toBe(older.id);
		expectOnlyCreations(w.vault);
	});

	it("ignores a hint that is missing, trashed or not a folder", async () => {
		const w = setup();
		old(w, "a.md", "a");
		const trashed = w.server.createFolderNow("x", null).id;
		w.server.trashNow(trashed);
		const file = old(w, "f.md", "f").id;
		for (const folderIdHint of ["missing-id", trashed, file]) {
			const result = await w.run({ folderIdHint });
			expect(result.folders).toBe(1);
		}
	});

	it("finds nothing when no vault folder of the old plugin exists", async () => {
		const w = setup();
		const result = await w.run({ vaultName: "Unknown" });
		expect(result).toMatchObject({ folders: 0, total: 0, added: 0 });
	});

	it("skips excluded, too large, unsafe and Google Docs items", async () => {
		const w = setup();
		old(w, "Private/secret.md", "s");
		old(w, "pendingSync-gdrive-plugin", "queue");
		old(w, "big.bin", "x".repeat(2048));
		old(w, "../escape.md", "e");
		old(w, ".obsidian/plugins/evil/main.js", "js");
		const doc = old(w, "Doc", "");
		doc.mimeType = "application/vnd.google-apps.document";
		doc.md5 = null;
		old(w, "ok.md", "fine");

		const result = await w.run();

		expect(result.added).toBe(1);
		expect(result.skipped.map((s) => `${s.path}:${s.reason}`).sort()).toEqual(
			[
				"Private/secret.md:excluded",
				// The old plugin's own journal: never imported, and nothing the user has to act on.
				"pendingSync-gdrive-plugin:internal",
				"big.bin:too-large",
				"../escape.md:traversal",
				".obsidian/plugins/evil/main.js:hidden",
				"Doc:unsyncable",
			].sort(),
		);
		expect(w.vault.paths({ hidden: true })).toEqual(["ok.md"]);
	});

	it("compares a version whose name differs only in case with the file here, and keeps both when they differ", async () => {
		const w = setup({ caseInsensitive: true });
		w.vault.write("note.md", "mine");
		const theirs = old(w, "Note.md", "theirs");
		old(w, "Same.md", "same");
		w.vault.write("same.md", "same");
		// Two old files that are one file on this disk: one becomes the file, the other a copy next to it.
		old(w, "a.md", "lower");
		const upper = old(w, "A.md", "upper");
		upper.modifiedTime = w.clock.now() - 2 * DAY;

		const result = await w.run();

		expect(result.skipped).toEqual([]);
		expect(result.identical).toBe(1);
		expect(w.vault.read("note.md")).toBe("mine");
		const noteCopy = copyName("note", ".md", theirs);
		expect(w.vault.read(noteCopy)).toBe("theirs");
		// The newest version becomes the file.
		expect(w.vault.read("a.md")).toBe("lower");
		const aCopy = copyName("a", ".md", upper);
		expect(w.vault.read(aCopy)).toBe("upper");
		expect(result.keptBoth.sort((x, y) => (x.path < y.path ? -1 : 1))).toEqual([
			{ path: "a.md", copy: aCopy },
			{ path: "note.md", copy: noteCopy },
		]);
		expect(result.addedPaths).toEqual(["a.md"]);
		expectOnlyCreations(w.vault);
	});

	it("follows a folder renamed only in letter case on this device", async () => {
		const w = setup({ caseInsensitive: true });
		w.vault.write("daily/2026-11-30.md", "written here");
		const edited = old(w, "Daily/2026-11-30.md", "edited on another device later");
		const result = await w.run();
		const copy = copyName("daily/2026-11-30", ".md", edited);
		expect(result.keptBoth).toEqual([{ path: "daily/2026-11-30.md", copy }]);
		expect(w.vault.read(copy)).toBe("edited on another device later");
		expect(result.skipped).toEqual([]);
	});

	it("still skips a name taken by something the vault index does not list (name-taken)", async () => {
		const w = setup();
		// An evicted iCloud file: present on disk, not in the index.
		w.vault.writeBytes(".evicted.md.icloud", new Uint8Array([1]));
		old(w, "evicted.md", "old");
		const result = await w.run();
		expect(result.skipped).toEqual([{ path: "evicted.md", reason: "name-taken" }]);
		expect(w.vault.has("evicted.md")).toBe(false);
	});

	it("skips a name a folder holds (name-taken), so the import can still complete", async () => {
		const w = setup();
		old(w, "Projects", "a file the old plugin had where this vault has a folder");
		old(w, "ok.md", "ok");
		const write = w.vault.writeBinary.bind(w.vault);
		vi.spyOn(w.vault, "writeBinary").mockImplementation((path, data, expected) =>
			path === "Projects"
				? Promise.reject(new SyncError("local", `"${path}" is a folder on this device`, { reason: "folder-in-the-way" }))
				: write(path, data, expected),
		);
		const result = await w.run();
		expect(result.skipped).toEqual([{ path: "Projects", reason: "name-taken" }]);
		expect(result.failed).toEqual([]);
		expect(result.added).toBe(1);
		expect(w.vault.read("ok.md")).toBe("ok");
	});

	it("reports a file whose download does not match its checksum as failed and goes on", async () => {
		const w = setup();
		const bad = old(w, "bad.md", "bytes");
		bad.md5 = md5("other bytes");
		old(w, "good.md", "good");
		const result = await w.run();
		expect(result.failed).toEqual([{ path: "bad.md", message: expect.stringContaining("checksum") as string }]);
		expect(result.added).toBe(1);
		expect(w.vault.has("bad.md")).toBe(false);
		expect(w.vault.read("good.md")).toBe("good");
	});

	it("stops when asked to (plugin unloaded); running it again continues", async () => {
		const w = setup();
		for (const name of ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"]) old(w, name, name);
		let calls = 0;
		const result = await w.run({ shouldStop: () => ++calls > 2 });
		expect(result.stopped).toBe(true);
		expect(result.added).toBe(2);
		const rest = await w.run();
		expect(rest).toMatchObject({ stopped: false, added: 4, identical: 2 });
		expect(w.vault.paths()).toHaveLength(6);
	});

	it("stops with the error when Drive cannot be reached at all, instead of failing every file", async () => {
		const w = setup();
		for (const name of ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md", "g.md", "h.md"]) old(w, name, name);
		w.server.faults.failNext("download", new SyncError("network", "offline"), 1);
		await expect(w.run()).rejects.toMatchObject({ kind: "network" });
		// At most the files already in flight were handled; nothing was marked failed one by one.
		expect(w.server.calls.get("download") ?? 0).toBeLessThan(8);
		const again = await w.run();
		expect(again.failed).toEqual([]);
		expect(w.vault.paths()).toHaveLength(8);
	});

	it("makes no copy of an empty old file or a note holding only the old plugin's lastSync block", async () => {
		const w = setup();
		w.vault.writeBytes("img.png", new Uint8Array([1, 2, 3]));
		const empty = old(w, "img.png", "");
		empty.data = new Uint8Array(0);
		empty.md5 = md5Hex(empty.data);
		w.vault.write("stub.md", "Body text");
		old(w, "stub.md", `---\n${STAMP}\n---\n`);
		const result = await w.run();
		expect(result).toMatchObject({ stubs: 2, keptBoth: [], added: 0 });
		expect(w.vault.paths()).toEqual(["img.png", "stub.md"]);
	});

	it("makes one copy of versions repeated in several old folders, also when only their lastSync stamps differ", async () => {
		const w = setup();
		const root = w.server.findFoldersNow(LEGACY_ROOT_FOLDER, null)[0]?.id ?? null;
		const dup = w.server.createFolderNow(VAULT, root).id;
		w.vault.write("n.md", "mine");
		const newer = old(w, "n.md", `---\n${STAMP}\n---\nTheirs`, { daysAgo: 1 });
		old(w, "n.md", `---\n${STAMP}\n---\nTheirs`, { folder: dup, daysAgo: 10 });
		old(w, "n.md", "---\nlastSync: Tue Jan 02 2024\n---\nTheirs", { folder: dup, daysAgo: 12 });
		const result = await w.run();
		expect(result.keptBoth).toEqual([{ path: "n.md", copy: copyName("n", ".md", newer) }]);
		expect(result.identical).toBe(2);
		expect(w.vault.paths()).toEqual([copyName("n", ".md", newer), "n.md"]);
	});

	it("brings the content, not an empty stub, into a vault that lacks the note", async () => {
		const w = setup();
		const root = w.server.findFoldersNow(LEGACY_ROOT_FOLDER, null)[0]?.id ?? null;
		const dup = w.server.createFolderNow(VAULT, root).id;
		const stub = old(w, "fresh.md", "", { daysAgo: 1 });
		stub.data = new Uint8Array(0);
		stub.md5 = md5Hex(stub.data);
		old(w, "stamped.md", `---\n${STAMP}\n---\n`, { daysAgo: 1 });
		old(w, "fresh.md", "the real text", { folder: dup, daysAgo: 4 });
		old(w, "stamped.md", "real", { folder: dup, daysAgo: 4 });
		const result = await w.run();
		expect(w.vault.read("fresh.md")).toBe("the real text");
		expect(w.vault.read("stamped.md")).toBe("real");
		expect(result).toMatchObject({ added: 2, stubs: 2, keptBoth: [] });
		expect(w.vault.paths()).toEqual(["fresh.md", "stamped.md"]);
	});

	it("still adds a note that is empty in every old version", async () => {
		const w = setup();
		const item = old(w, "empty.md", "");
		item.data = new Uint8Array(0);
		item.md5 = md5Hex(item.data);
		const result = await w.run();
		expect(result.addedPaths).toEqual(["empty.md"]);
		expect(w.vault.read("empty.md")).toBe("");
	});

	it("lists the files it added", async () => {
		const w = setup();
		old(w, "a.md", "a");
		old(w, "Folder/b.md", "b");
		w.vault.write("c.md", "c");
		old(w, "c.md", "c");
		const result = await w.run();
		expect(result.addedPaths.sort()).toEqual(["Folder/b.md", "a.md"]);
	});

	it("reports progress over the names to import", async () => {
		const w = setup();
		old(w, "a.md", "a");
		old(w, "b.md", "b");
		old(w, "b.md", "b2", { folder: w.server.createFolderNow(VAULT, w.server.findFoldersNow(LEGACY_ROOT_FOLDER, null)[0]?.id ?? null).id });
		const progress: [number, number][] = [];
		await w.run({ onProgress: (done, total) => progress.push([done, total]) });
		expect(progress[0]).toEqual([0, 2]);
		expect(progress[progress.length - 1]).toEqual([2, 2]);
	});
});
