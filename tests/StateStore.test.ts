import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plan } from "../src/sync/planner";
import { CYCLE_SAVE_MS, STATE_VERSION, StateStore, type RemoteBinding, type StateIdentity } from "../src/sync/StateStore";
import type { BaseEntry, LocalFile, RemoteFile } from "../src/sync/types";
import { Logger } from "../src/util/logger";
import { md5Hex } from "../src/util/md5";
import { checkRemotePath, foldCase } from "../src/util/paths";
import type { StoragePort } from "../src/vault/VaultPort";

// ---------------------------------------------------------------------------- helpers

const encoder = new TextEncoder();
const md5 = (content: string): string => md5Hex(encoder.encode(content));

/** In-memory plugin-folder storage. */
class MemoryStorage implements StoragePort {
	readonly files = new Map<string, string>();
	readonly writes: string[] = [];
	/** Makes the next write(s) reject. */
	failWrites = 0;
	/** Makes reads of these paths reject. */
	readonly failReads = new Set<string>();
	/** When set, writes wait for this promise before landing. */
	gate: Promise<void> | null = null;
	/** Writes that have started (landed or not). */
	started = 0;

	read(path: string): Promise<string | null> {
		if (this.failReads.has(path)) return Promise.reject(new Error(`EIO ${path}`));
		return Promise.resolve(this.files.get(path) ?? null);
	}

	async write(path: string, data: string): Promise<void> {
		this.started++;
		if (this.gate) await this.gate;
		if (this.failWrites > 0) {
			this.failWrites--;
			throw new Error(`ENOSPC ${path}`);
		}
		this.writes.push(path);
		this.files.set(path, data);
	}

	remove(path: string): Promise<void> {
		this.files.delete(path);
		return Promise.resolve();
	}

	rename(from: string, to: string): Promise<void> {
		const data = this.files.get(from);
		if (data === undefined) return Promise.reject(new Error(`ENOENT ${from}`));
		if (this.files.has(to)) return Promise.reject(new Error(`EEXIST ${to}`));
		this.files.delete(from);
		this.files.set(to, data);
		return Promise.resolve();
	}

	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.files.has(path));
	}
}

const BASE_PATH = "plugin/sync-state";
const SLOT_A = `${BASE_PATH}.a.json`;
const SLOT_B = `${BASE_PATH}.b.json`;

interface StoredData {
	identity: StateIdentity | null;
	binding: RemoteBinding | null;
	entries: Record<string, BaseEntry>;
	creating?: unknown;
	cleanup?: unknown;
}

/** A slot as written: the header line's fields plus the raw data line. */
interface StoredSlot {
	version: number;
	generation: number;
	checksum: string;
	data: string;
}

function slotText(generation: number, data: StoredData | Record<string, unknown>, opts: { checksum?: string; version?: number } = {}): string {
	const text = JSON.stringify(data);
	const header = { version: opts.version ?? STATE_VERSION, generation, checksum: opts.checksum ?? md5(text) };
	return `${JSON.stringify(header)}\n${text}`;
}

function readSlot(storage: MemoryStorage, path: string): { file: StoredSlot; data: StoredData } {
	const text = storage.files.get(path);
	if (text === undefined) throw new Error(`no slot at ${path}`);
	const newline = text.indexOf("\n");
	const header = JSON.parse(text.slice(0, newline)) as Omit<StoredSlot, "data">;
	const data = text.slice(newline + 1);
	return { file: { ...header, data }, data: JSON.parse(data) as StoredData };
}

function entry(id: string, content: string, remoteName: string, mtime = 1000): BaseEntry {
	return { id, hash: md5(content), size: encoder.encode(content).length, mtime, remoteName };
}

const IDENTITY: StateIdentity = { installId: "install-1", permissionId: "perm-1", clientId: "client-1.apps.googleusercontent.com" };
const BINDING: RemoteBinding = { rootFolderId: "root-1", vaultFolderId: "vault-1", vaultFolderName: "My Vault" };

let logger: Logger;

function makeStore(storage: MemoryStorage, debounceMs = 1000): StateStore {
	return new StateStore(storage, BASE_PATH, logger, debounceMs);
}

async function loaded(storage = new MemoryStorage(), debounceMs = 1000): Promise<{ store: StateStore; storage: MemoryStorage }> {
	const store = makeStore(storage, debounceMs);
	await store.load();
	return { store, storage };
}

beforeEach(() => {
	logger = new Logger("test");
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------- persistence

describe("StateStore: loading and slots", () => {
	it("loads from nothing: empty base, no binding, new identity", async () => {
		const { store, storage } = await loaded();
		expect(store.size).toBe(0);
		expect([...store.snapshot()]).toEqual([]);
		expect(store.getBinding()).toBeNull();
		expect(storage.writes).toEqual([]);
		expect(store.checkIdentity(IDENTITY)).toBe("new");
	});

	it("flush without changes writes nothing", async () => {
		const { store, storage } = await loaded();
		await store.flush();
		expect(storage.writes).toEqual([]);
	});

	it("set + flush alternates slot a and b with increasing generation and a valid checksum", async () => {
		const { store, storage } = await loaded();
		const ids = ["id-1", "id-2", "id-3", "id-4"];
		for (const [i, id] of ids.entries()) {
			store.set(`n${i}.md`, entry(id, `c${i}`, `n${i}.md`));
			await store.flush();
		}
		expect(storage.writes).toEqual([SLOT_A, SLOT_B, SLOT_A, SLOT_B]);
		const a = readSlot(storage, SLOT_A);
		const b = readSlot(storage, SLOT_B);
		expect(a.file.generation).toBe(3);
		expect(b.file.generation).toBe(4);
		for (const { file } of [a, b]) {
			expect(file.version).toBe(STATE_VERSION);
			expect(file.checksum).toBe(md5(file.data));
		}
		expect(Object.keys(b.data.entries).sort()).toEqual(["n0.md", "n1.md", "n2.md", "n3.md"]);
		expect(Object.keys(a.data.entries).sort()).toEqual(["n0.md", "n1.md", "n2.md"]);
	});

	it("round-trips identity, binding and entries; a reloaded store overwrites the older slot next", async () => {
		const storage = new MemoryStorage();
		const first = makeStore(storage);
		await first.load();
		first.checkIdentity(IDENTITY);
		first.setBinding(BINDING);
		first.set("a.md", entry("id-a", "A", "a.md"));
		await first.flush(); // a, gen 1
		first.set("b.md", entry("id-b", "B", "old-b.md"));
		await first.flush(); // b, gen 2

		const { store: second } = await loaded(storage);
		expect(second.get("a.md")).toEqual(entry("id-a", "A", "a.md"));
		expect(second.get("b.md")).toEqual(entry("id-b", "B", "old-b.md"));
		expect(second.pathOfId("id-b")).toBe("b.md");
		expect(second.getBinding()).toEqual(BINDING);
		expect(second.checkIdentity(IDENTITY)).toBe("same");

		second.set("c.md", entry("id-c", "C", "c.md"));
		await second.flush();
		expect(storage.writes.at(-1)).toBe(SLOT_A);
		expect(readSlot(storage, SLOT_A).file.generation).toBe(3);
		expect(readSlot(storage, SLOT_B).file.generation).toBe(2);
	});

	const older: StoredData = { identity: IDENTITY, binding: BINDING, entries: { "a.md": entry("id-a", "A", "a.md") } };
	const newer: StoredData = {
		identity: IDENTITY,
		binding: BINDING,
		entries: { "a.md": entry("id-a", "A", "a.md"), "b.md": entry("id-b", "B", "b.md") },
	};

	it.each([
		["a bad checksum", slotText(2, newer, { checksum: md5("something else") })],
		["truncated JSON", slotText(2, newer).slice(0, 40)],
		["tampered data", slotText(2, newer).replace("id-b", "id-x")],
		["an unsupported version", slotText(2, newer, { version: STATE_VERSION + 1 })],
		["empty file", ""],
	])("newest slot with %s → falls back to the older valid slot", async (_label, corrupt) => {
		const storage = new MemoryStorage();
		storage.files.set(SLOT_A, slotText(1, older));
		storage.files.set(SLOT_B, corrupt);
		const { store } = await loaded(storage);
		expect([...store.snapshot().keys()]).toEqual(["a.md"]);
		expect(store.getBinding()).toEqual(BINDING);
		expect(store.checkIdentity(IDENTITY)).toBe("same");

		// The next write replaces the unreadable slot, never the valid one.
		store.set("c.md", entry("id-c", "C", "c.md"));
		await store.flush();
		expect(storage.writes).toEqual([SLOT_B]);
		expect(readSlot(storage, SLOT_B).file.generation).toBe(2);
		expect(readSlot(storage, SLOT_A).file.generation).toBe(1);
	});

	it("picks the higher generation regardless of slot letter", async () => {
		const storage = new MemoryStorage();
		storage.files.set(SLOT_A, slotText(7, newer));
		storage.files.set(SLOT_B, slotText(6, older));
		const { store } = await loaded(storage);
		expect(store.size).toBe(2);
		store.set("c.md", entry("id-c", "C", "c.md"));
		await store.flush();
		expect(storage.writes).toEqual([SLOT_B]);
		expect(readSlot(storage, SLOT_B).file.generation).toBe(8);
	});

	it("both slots corrupt → empty base, no throw", async () => {
		const storage = new MemoryStorage();
		storage.files.set(SLOT_A, "{not json");
		storage.files.set(SLOT_B, slotText(3, newer, { checksum: "0".repeat(32) }));
		const { store } = await loaded(storage);
		expect(store.size).toBe(0);
		expect(store.getBinding()).toBeNull();
		expect(logger.getEntries().filter((e) => e.level === "warn").length).toBeGreaterThanOrEqual(2);
	});

	it("an unreadable slot (storage error) is treated as missing", async () => {
		const storage = new MemoryStorage();
		storage.files.set(SLOT_A, slotText(1, older));
		storage.files.set(SLOT_B, slotText(2, newer));
		storage.failReads.add(SLOT_B);
		const { store } = await loaded(storage);
		expect([...store.snapshot().keys()]).toEqual(["a.md"]);
	});

	it("enforces one entry per id on load, drops invalid entries, and persists the repair", async () => {
		const storage = new MemoryStorage();
		const entries: Record<string, BaseEntry> = {
			"first.md": entry("id-1", "X", "first.md"),
			"second.md": entry("id-1", "X", "second.md"),
			"bad-hash.md": { ...entry("id-2", "Y", "bad-hash.md"), hash: "not-a-hash" },
			"no-id.md": { ...entry("", "Z", "no-id.md") },
			"ok.md": entry("id-3", "W", "ok.md"),
		};
		storage.files.set(SLOT_A, slotText(1, { identity: IDENTITY, binding: BINDING, entries }));
		const { store } = await loaded(storage);
		expect([...store.snapshot().keys()].sort()).toEqual(["first.md", "ok.md"]);
		expect(store.pathOfId("id-1")).toBe("first.md");
		expect(store.pathOfId("id-2")).toBeUndefined();

		await store.flush();
		expect(storage.writes).toEqual([SLOT_B]);
		expect(Object.keys(readSlot(storage, SLOT_B).data.entries).sort()).toEqual(["first.md", "ok.md"]);
	});

	it("snapshot is a copy", async () => {
		const { store } = await loaded();
		store.set("a.md", entry("id-a", "A", "a.md"));
		const snap = store.snapshot() as Map<string, BaseEntry>;
		snap.delete("a.md");
		expect(store.has("a.md")).toBe(true);
	});
});

// ---------------------------------------------------------------------------- invariants and renames

describe("StateStore: one entry per id and renames", () => {
	it("set enforces one path per id", async () => {
		const { store } = await loaded();
		store.set("a.md", entry("id-1", "X", "a.md"));
		store.set("b.md", entry("id-1", "X", "a.md"));
		expect(store.has("a.md")).toBe(false);
		expect(store.pathOfId("id-1")).toBe("b.md");
		expect(store.size).toBe(1);

		store.set("b.md", entry("id-2", "Y", "b.md"));
		expect(store.pathOfId("id-1")).toBeUndefined();
		expect(store.pathOfId("id-2")).toBe("b.md");
	});

	it("set stores a copy of the entry", async () => {
		const { store } = await loaded();
		const e = entry("id-1", "X", "a.md");
		store.set("a.md", e);
		e.remoteName = "mutated.md";
		expect(store.get("a.md")?.remoteName).toBe("a.md");
	});

	it("noteRename (file) moves the entry and keeps remoteName", async () => {
		const { store } = await loaded();
		store.set("old.md", entry("id-1", "X", "old.md"));
		store.noteRename("old.md", "new.md", false);
		expect(store.has("old.md")).toBe(false);
		expect(store.get("new.md")).toEqual(entry("id-1", "X", "old.md"));
		expect(store.pathOfId("id-1")).toBe("new.md");
	});

	it("noteRename of an untracked file changes no entry", async () => {
		const { store } = await loaded();
		store.set("a.md", entry("id-1", "X", "a.md"));
		store.noteRename("untracked.md", "moved.md", false);
		expect([...store.snapshot().keys()]).toEqual(["a.md"]);
	});

	it("noteRename (folder) moves every entry under the prefix, keeps remoteName, leaves look-alikes", async () => {
		const { store } = await loaded();
		store.set("dir/a.md", entry("id-a", "A", "dir/a.md"));
		store.set("dir/sub/b.md", entry("id-b", "B", "dir/sub/b.md"));
		store.set("dirx/c.md", entry("id-c", "C", "dirx/c.md"));
		store.set("dir.md", entry("id-d", "D", "dir.md"));
		store.noteRename("dir", "renamed/deeper", true);
		expect(Object.fromEntries(store.snapshot())).toEqual({
			"renamed/deeper/a.md": entry("id-a", "A", "dir/a.md"),
			"renamed/deeper/sub/b.md": entry("id-b", "B", "dir/sub/b.md"),
			"dirx/c.md": entry("id-c", "C", "dirx/c.md"),
			"dir.md": entry("id-d", "D", "dir.md"),
		});
		expect(store.pathOfId("id-b")).toBe("renamed/deeper/sub/b.md");
	});

	it("folder rename then the per-file events for its children are idempotent", async () => {
		const { store } = await loaded();
		store.set("dir/a.md", entry("id-a", "A", "dir/a.md"));
		store.noteRename("dir", "new", true);
		store.noteRename("dir/a.md", "new/a.md", false);
		expect(Object.fromEntries(store.snapshot())).toEqual({ "new/a.md": entry("id-a", "A", "dir/a.md") });
	});

	it("beginCycle + resolvePath follows chains of file and folder renames", async () => {
		const { store } = await loaded();
		store.beginCycle();
		store.noteRename("a.md", "b.md", false);
		store.noteRename("b.md", "dir/c.md", false);
		store.noteRename("dir", "dir2", true);
		store.noteRename("other/x.md", "other/y.md", false);
		expect(store.resolvePath("a.md")).toBe("dir2/c.md");
		expect(store.resolvePath("b.md")).toBe("dir2/c.md");
		expect(store.resolvePath("dir/z.md")).toBe("dir2/z.md");
		expect(store.resolvePath("other/x.md")).toBe("other/y.md");
		expect(store.resolvePath("unrelated.md")).toBe("unrelated.md");
		// A rename back resolves to the original path.
		store.noteRename("dir2/c.md", "a.md", false);
		expect(store.resolvePath("a.md")).toBe("a.md");

		store.beginCycle();
		expect(store.resolvePath("b.md")).toBe("b.md");
	});

	it("commit under a planned path lands on the renamed path (no resurrection)", async () => {
		const { store } = await loaded();
		store.set("a.md", entry("id-1", "v1", "a.md"));
		store.beginCycle();
		store.noteRename("a.md", "moved/b.md", false);
		const landed = store.commit("a.md", entry("id-1", "v2", "a.md"));
		expect(landed).toBe("moved/b.md");
		expect(store.has("a.md")).toBe(false);
		expect(store.get("moved/b.md")?.hash).toBe(md5("v2"));
		expect(store.size).toBe(1);
	});

	it("commit of a new file whose path was renamed mid-cycle keeps the old remoteName (pending remote rename)", async () => {
		const { store } = await loaded();
		store.beginCycle();
		store.noteRename("new.md", "renamed.md", false);
		store.commit("new.md", entry("id-new", "N", "new.md"));
		expect(Object.fromEntries(store.snapshot())).toEqual({ "renamed.md": entry("id-new", "N", "new.md") });
	});

	it("forget(path, id) only deletes when the ids match, and follows renames", async () => {
		const { store } = await loaded();
		store.set("a.md", entry("id-1", "X", "a.md"));
		store.forget("a.md", "id-other");
		expect(store.has("a.md")).toBe(true);

		store.beginCycle();
		store.noteRename("a.md", "b.md", false);
		store.forget("a.md", "id-1");
		expect(store.size).toBe(0);
		expect(store.pathOfId("id-1")).toBeUndefined();

		store.set("c.md", entry("id-2", "Y", "c.md"));
		store.forget("c.md");
		expect(store.has("c.md")).toBe(false);
	});

	it("delete removes the entry and its id", async () => {
		const { store } = await loaded();
		store.set("a.md", entry("id-1", "X", "a.md"));
		store.delete("a.md");
		expect(store.has("a.md")).toBe(false);
		expect(store.pathOfId("id-1")).toBeUndefined();
	});

	it("noteRename onto a tracked path keeps the displaced entry as a pending deletion", async () => {
		const { store } = await loaded();
		store.set("Plan.md", entry("id-1", "v1", "Plan.md"));
		store.set("Plan v2.md", entry("id-2", "v2", "Plan v2.md"));
		// The user deleted Plan.md, then renamed "Plan v2.md" onto its path.
		store.noteRename("Plan v2.md", "Plan.md", false);
		expect(Object.fromEntries(store.snapshot())).toEqual({ "Plan.md": entry("id-2", "v2", "Plan v2.md") });
		expect(store.pathOfId("id-1")).toBeUndefined();
		expect(Object.fromEntries(store.pendingDeletions())).toEqual({ "id-1": { path: "Plan.md", hash: md5("v1"), remoteName: "Plan.md" } });

		store.dropPendingDeletion("id-1");
		expect(store.pendingDeletions().size).toBe(0);
	});

	it("noteRename (folder) onto a deleted folder keeps every displaced entry as a pending deletion", async () => {
		const { store } = await loaded();
		store.set("old/a.md", entry("id-old-a", "old a", "old/a.md"));
		store.set("old/b.md", entry("id-old-b", "old b", "old/b.md"));
		store.set("new/a.md", entry("id-new-a", "new a", "new/a.md"));
		store.noteRename("new", "old", true);
		expect(Object.fromEntries(store.snapshot())).toEqual({
			"old/a.md": entry("id-new-a", "new a", "new/a.md"),
			"old/b.md": entry("id-old-b", "old b", "old/b.md"),
		});
		expect([...store.pendingDeletions().keys()]).toEqual(["id-old-a"]);
	});

	it("an id tracked again is no longer a pending deletion", async () => {
		const { store } = await loaded();
		store.set("a.md", entry("id-1", "X", "a.md"));
		store.set("b.md", entry("id-2", "Y", "b.md"));
		store.noteRename("b.md", "a.md", false);
		expect(store.pendingDeletions().has("id-1")).toBe(true);
		store.set("restored.md", entry("id-1", "X", "a.md"));
		expect(store.pendingDeletions().size).toBe(0);
	});

	it("pending deletions survive a reload; invalid or tracked ones are dropped", async () => {
		const storage = new MemoryStorage();
		const first = makeStore(storage);
		await first.load();
		first.set("a.md", entry("id-1", "X", "a.md"));
		first.set("b.md", entry("id-2", "Y", "b.md"));
		first.noteRename("b.md", "a.md", false);
		await first.flush();
		const { store: second } = await loaded(storage);
		expect(Object.fromEntries(second.pendingDeletions())).toEqual({ "id-1": { path: "a.md", hash: md5("X"), remoteName: "a.md" } });

		const bad = new MemoryStorage();
		const data = {
			identity: IDENTITY,
			binding: BINDING,
			entries: { "a.md": entry("id-1", "X", "a.md") },
			deleted: {
				"id-1": { path: "a.md", hash: md5("X"), remoteName: "a.md" },
				"id-2": { path: "b.md", hash: "nope", remoteName: "b.md" },
				"id-3": { path: "c.md", hash: md5("Z"), remoteName: "c.md" },
			},
		};
		bad.files.set(SLOT_A, slotText(1, data));
		const { store: third } = await loaded(bad);
		expect([...third.pendingDeletions().keys()]).toEqual(["id-3"]);
		expect(third.pathOfId("id-1")).toBe("a.md");
	});

	it("the journal covers one cycle only: renames outside a cycle, or from an earlier one, never redirect a path", async () => {
		const { store } = await loaded();
		store.noteRename("a.md", "b.md", false);
		store.beginCycle();
		expect(store.resolvePath("a.md"), "renamed before the cycle: the plan already saw b.md").toBe("a.md");
		store.noteRename("c.md", "d.md", false);
		expect(store.resolvePath("c.md")).toBe("d.md");
		store.endCycle();
		// After the cycle (e.g. the user restores a held deletion), paths are current paths.
		expect(store.resolvePath("c.md")).toBe("c.md");
	});

	it("pathsUnder lists tracked paths and pending creates inside a folder, not look-alikes", async () => {
		const { store } = await loaded();
		store.set("dir/a.md", entry("id-a", "A", "dir/a.md"));
		store.set("dir/sub/b.md", entry("id-b", "B", "dir/sub/b.md"));
		store.set("dirx/c.md", entry("id-c", "C", "dirx/c.md"));
		store.set("dir.md", entry("id-d", "D", "dir.md"));
		store.notePendingCreate({ id: "id-new", path: "dir/new.md", hash: md5("N") });
		expect(store.pathsUnder("dir").sort()).toEqual(["dir/a.md", "dir/new.md", "dir/sub/b.md"]);
		expect(store.pathsUnder("nothing")).toEqual([]);
	});
});

// ---------------------------------------------------------------------------- unknown outcomes

describe("StateStore: pending creates and cleanup ids (CONCURRENCY-03, ERRORS-LOGGING-17)", () => {
	const pc = (id: string, path: string, content = "N") => ({ id, path, hash: md5(content) });
	/** A stored record: the Drive name it was created under stays when the local file moves (K4). */
	const rec = (id: string, path: string, createdName = path, content = "N") => ({ ...pc(id, path, content), createdName });

	it("records a create with an unknown outcome until it is dropped; reads are copies", async () => {
		const { store } = await loaded();
		store.notePendingCreate(pc("id-1", "a.md"));
		const [first] = store.pendingCreates();
		expect(first).toEqual(rec("id-1", "a.md"));
		if (first) first.path = "mutated.md";
		expect(store.pendingCreates()).toEqual([rec("id-1", "a.md")]);
		store.dropPendingCreate("id-1");
		expect(store.pendingCreates()).toEqual([]);
	});

	it("follows later renames (file and folder) of the local file; the name it was created under stays", async () => {
		const { store } = await loaded();
		store.notePendingCreate(pc("id-1", "a.md"));
		store.notePendingCreate(pc("id-2", "dir/b.md"));
		store.noteRename("a.md", "renamed.md", false);
		store.noteRename("dir", "moved", true);
		expect(store.pendingCreates()).toEqual([rec("id-1", "renamed.md", "a.md"), rec("id-2", "moved/b.md", "dir/b.md")]);
		expect(store.size, "a pending create is no base entry").toBe(0);
	});

	it("keeps the id of the entry the create replaces, and an explicit created name", async () => {
		const storage = new MemoryStorage();
		const first = makeStore(storage);
		await first.load();
		first.notePendingCreate({ ...pc("id-1", "a.md"), baseId: "id-old", createdName: "A.md" });
		await first.flush();
		const { store: second } = await loaded(storage);
		expect(second.pendingCreates()).toEqual([{ ...rec("id-1", "a.md", "A.md"), baseId: "id-old" }]);
	});

	it("a local deletion (file or folder) marks it deleted, so a file that did get created goes to the trash", async () => {
		const { store } = await loaded();
		store.notePendingCreate(pc("id-1", "a.md"));
		store.notePendingCreate(pc("id-2", "dir/b.md"));
		store.notePendingCreate(pc("id-3", "keep.md"));
		store.noteLocalDelete("a.md");
		store.noteLocalDelete("dir");
		expect(store.pendingCreates()).toEqual([
			{ ...rec("id-1", "a.md"), deleted: true },
			{ ...rec("id-2", "dir/b.md"), deleted: true },
			rec("id-3", "keep.md"),
		]);
	});

	it("another file renamed onto its path means the created one was deleted (Obsidian never renames onto a file)", async () => {
		const { store } = await loaded();
		store.notePendingCreate(pc("id-1", "a.md"));
		store.noteRename("other.md", "a.md", false);
		expect(store.pendingCreates()).toEqual([{ ...rec("id-1", "a.md"), deleted: true }]);
	});

	it("a create recorded late in a cycle replays the renames and deletions of that cycle (planned path in)", async () => {
		const { store } = await loaded();
		store.beginCycle();
		store.noteRename("a.md", "b.md", false);
		store.noteLocalDelete("gone.md");
		// The executor records what it planned at cycle start.
		store.notePendingCreate(pc("id-1", "a.md"));
		store.notePendingCreate(pc("id-2", "gone.md"));
		expect(store.pendingCreates()).toEqual([rec("id-1", "b.md", "a.md"), { ...rec("id-2", "gone.md"), deleted: true }]);
	});

	it("an id that is tracked, pending deletion or already pending is never recorded twice; tracking it drops the record", async () => {
		const { store } = await loaded();
		store.set("t.md", entry("id-t", "T", "t.md"));
		store.notePendingCreate(pc("id-t", "elsewhere.md"));
		expect(store.pendingCreates()).toEqual([]);

		store.notePendingCreate(pc("id-1", "a.md"));
		store.notePendingCreate(pc("id-1", "b.md", "other"));
		expect(store.pendingCreates()).toEqual([rec("id-1", "a.md")]);
		// The engine found it on Drive: recording the entry resolves the create.
		store.set("a.md", entry("id-1", "N", "a.md"));
		expect(store.pendingCreates()).toEqual([]);
	});

	it("notePendingDeletion turns a landed create of a deleted file into a pending deletion", async () => {
		const { store } = await loaded();
		store.notePendingCreate(pc("id-1", "a.md"));
		store.notePendingDeletion("id-1", { path: "a.md", hash: md5("N"), remoteName: "a.md" });
		expect(store.pendingCreates()).toEqual([]);
		expect(Object.fromEntries(store.pendingDeletions())).toEqual({ "id-1": { path: "a.md", hash: md5("N"), remoteName: "a.md" } });
		// Never for a tracked id.
		store.set("t.md", entry("id-t", "T", "t.md"));
		store.notePendingDeletion("id-t", { path: "t.md", hash: md5("T"), remoteName: "t.md" });
		expect(store.pendingDeletions().has("id-t")).toBe(false);
	});

	/** A damaged upload still to be trashed: only while it holds that content under that name. */
	const cl = (id: string, content: string | null = "damaged", name = `${id}.md`) => ({ id, hash: content === null ? null : md5(content), name });

	it("cleanup records are kept until dropped, never for a tracked id, and cleared when the id is tracked", async () => {
		const { store } = await loaded();
		store.set("t.md", entry("id-t", "T", "t.md"));
		store.noteCleanup(cl("id-t"));
		store.noteCleanup(cl("id-bad"));
		store.noteCleanup(cl("id-bad-2", null));
		expect(store.cleanups()).toEqual([cl("id-bad"), cl("id-bad-2", null)]);
		store.dropCleanup("id-bad");
		expect(store.cleanups()).toEqual([cl("id-bad-2", null)]);
		store.set("x.md", entry("id-bad-2", "X", "x.md"));
		expect(store.cleanups()).toEqual([]);
	});

	it("pending creates and cleanup records survive a reload; invalid or claimed ones are dropped", async () => {
		const storage = new MemoryStorage();
		const first = makeStore(storage);
		await first.load();
		first.notePendingCreate(pc("id-1", "a.md"));
		first.noteLocalDelete("a.md");
		first.notePendingCreate(pc("id-2", "b.md"));
		first.noteCleanup(cl("id-3"));
		await first.flush();
		const { store: second } = await loaded(storage);
		expect(second.pendingCreates()).toEqual([{ ...rec("id-1", "a.md"), deleted: true }, rec("id-2", "b.md")]);
		expect(second.cleanups()).toEqual([cl("id-3")]);

		const bad = new MemoryStorage();
		bad.files.set(
			SLOT_A,
			slotText(1, {
				identity: IDENTITY,
				binding: BINDING,
				entries: { "t.md": entry("id-t", "T", "t.md") },
				creating: [pc("id-t", "x.md"), { id: "id-4", path: "c.md", hash: "nope" }, { id: "", path: "d.md", hash: md5("D") }, pc("id-5", "e.md")],
				// Bare ids (the old format) carry no content to check: dropped, never trashed blindly.
				cleanup: [cl("id-t"), 7, "id-7", { id: "id-8", hash: "nope", name: "x.md" }, cl("id-5"), cl("id-6")],
			}),
		);
		const { store: third } = await loaded(bad);
		expect(third.pendingCreates()).toEqual([rec("id-5", "e.md")]);
		expect(third.cleanups()).toEqual([cl("id-6")]);
		expect(third.pathOfId("id-t")).toBe("t.md");
	});

	it("binding to another folder drops them (their ids belong to the old folder)", async () => {
		const { store } = await loaded();
		store.setBinding(BINDING);
		store.notePendingCreate(pc("id-1", "a.md"));
		store.noteCleanup(cl("id-2"));
		store.setBinding({ ...BINDING, vaultFolderName: "Renamed" });
		expect(store.pendingCreates()).toHaveLength(1);
		store.setBinding({ ...BINDING, vaultFolderId: "vault-2" });
		expect(store.pendingCreates()).toEqual([]);
		expect(store.cleanups()).toEqual([]);
	});
});

// ---------------------------------------------------------------------------- follow-up checks (K2, K3)

describe("StateStore: pending updates and trashes in flight (K2, K3)", () => {
	const update = (id: string, createdAt = 1000, content = "mine") => ({
		id,
		path: `${id}.md`,
		seenRevisionId: "rev-1",
		seenModifiedTime: 500,
		baseMd5: md5("base"),
		hash: md5(content),
		createdAt,
	});
	const trash = (id: string, createdAt = 1000) => ({ id, hash: md5("T"), remoteName: `${id}.md`, createdAt });

	it("records uploads by a unique key, amends what Drive answered, drops after the check; reads are copies", async () => {
		const { store } = await loaded();
		const first = store.notePendingUpdate(update("id-1"));
		const second = store.notePendingUpdate(update("id-1", 2000, "later"));
		expect(first.key).not.toBe(second.key);
		expect(store.pendingUpdates().map((u) => u.key)).toEqual([first.key, second.key]);
		store.amendPendingUpdate(first.key, { hash: md5("landed"), revisionId: "rev-2" });
		store.amendPendingUpdate(first.key, { hash: "not-a-hash" });
		const [read] = store.pendingUpdates();
		expect(read).toEqual({ ...update("id-1"), key: first.key, hash: md5("landed"), revisionId: "rev-2" });
		if (read) read.path = "mutated.md";
		expect(store.pendingUpdates()[0]?.path).toBe("id-1.md");
		store.dropPendingUpdate(first.key);
		expect(store.pendingUpdates().map((u) => u.key)).toEqual([second.key]);
	});

	it("pending updates and trashes survive a reload; invalid ones are dropped; another folder drops them", async () => {
		const storage = new MemoryStorage();
		const first = makeStore(storage);
		await first.load();
		first.setBinding(BINDING);
		const recorded = first.notePendingUpdate(update("id-1"));
		first.noteTrash(trash("id-2"));
		first.noteTrash({ ...trash("id-3"), hash: null });
		first.dropTrash("id-3");
		await first.flush();
		const { store: second } = await loaded(storage);
		expect(second.pendingUpdates()).toEqual([recorded]);
		expect(second.trashesInFlight()).toEqual([trash("id-2")]);

		const bad = new MemoryStorage();
		bad.files.set(
			SLOT_A,
			slotText(1, {
				identity: IDENTITY,
				binding: BINDING,
				entries: {},
				updating: [{ ...recorded }, { ...recorded, key: "k2", hash: "nope" }, { ...recorded, key: "k3", createdAt: "x" }],
				trashing: [trash("id-4"), { ...trash("id-5"), remoteName: "" }, { ...trash("id-6"), hash: null }],
			}),
		);
		const { store: third } = await loaded(bad);
		expect(third.pendingUpdates()).toEqual([recorded]);
		expect(third.trashesInFlight()).toEqual([trash("id-4"), { ...trash("id-6"), hash: null }]);
		third.setBinding({ ...BINDING, vaultFolderId: "vault-2" });
		expect(third.pendingUpdates()).toEqual([]);
		expect(third.trashesInFlight()).toEqual([]);
	});
});

// ---------------------------------------------------------------------------- the in-flight journal

describe("StateStore: the in-flight journal (records on disk before their request goes out)", () => {
	const FLIGHT_A = `${BASE_PATH}.flight.a.json`;
	const FLIGHT_B = `${BASE_PATH}.flight.b.json`;
	const update = (id: string) => ({ id, path: `${id}.md`, seenModifiedTime: 500, baseMd5: md5("base"), hash: md5("mine"), createdAt: 1000 });

	async function bound(storage = new MemoryStorage()): Promise<{ store: StateStore; storage: MemoryStorage }> {
		const store = makeStore(storage);
		await store.load();
		store.checkIdentity(IDENTITY);
		store.setBinding(BINDING);
		store.set("a.md", entry("id-a", "A", "a.md"));
		await store.flush();
		return { store, storage };
	}

	it("a record written to the journal only (the app killed before the next save) is back after a restart", async () => {
		const { store, storage } = await bound();
		store.notePendingCreate({ id: "id-new", path: "n.md", hash: md5("N") });
		const recorded = store.notePendingUpdate(update("id-a"));
		store.noteTrash({ id: "id-t", hash: md5("T"), remoteName: "t.md", createdAt: 1 });
		await store.persistInFlight();
		expect(storage.files.has(FLIGHT_A)).toBe(true);
		// Killed here: the state slots never saw these records.
		const { store: after } = await loaded(storage);
		expect(after.pendingCreates().map((c) => c.id)).toEqual(["id-new"]);
		expect(after.pendingUpdates()).toEqual([recorded]);
		expect(after.trashesInFlight().map((t) => t.id)).toEqual(["id-t"]);
		expect(after.pathOfId("id-a")).toBe("a.md");
	});

	it("a journal older than the state is ignored: records dropped and saved since do not come back", async () => {
		const { store, storage } = await bound();
		const recorded = store.notePendingUpdate(update("id-a"));
		await store.persistInFlight();
		store.dropPendingUpdate(recorded.key);
		await store.flush();
		const { store: after } = await loaded(storage);
		expect(after.pendingUpdates()).toEqual([]);
	});

	it("a journal written for another folder than the saved state names is ignored", async () => {
		const { store, storage } = await bound();
		// Bound to another folder, and killed before that binding was saved: the records
		// in the journal belong to vault-2, the state on disk to vault-1.
		store.setBinding({ ...BINDING, vaultFolderId: "vault-2" });
		store.notePendingUpdate(update("id-x"));
		await store.persistInFlight();
		const { store: after } = await loaded(storage);
		expect(after.getBinding()?.vaultFolderId).toBe("vault-1");
		expect(after.pendingUpdates()).toEqual([]);
	});

	it("alternates two slots, so a torn journal write leaves the previous one readable", async () => {
		const { store, storage } = await bound();
		store.notePendingCreate({ id: "id-1", path: "one.md", hash: md5("1") });
		await store.persistInFlight();
		store.notePendingCreate({ id: "id-2", path: "two.md", hash: md5("2") });
		await store.persistInFlight();
		expect(storage.files.has(FLIGHT_A) && storage.files.has(FLIGHT_B)).toBe(true);
		storage.files.set(FLIGHT_B, "torn");
		const { store: after } = await loaded(storage);
		expect(after.pendingCreates().map((c) => c.id)).toEqual(["id-1"]);
	});

	it("callers arriving while a write waits share it; a failed write is logged, never thrown", async () => {
		const { store, storage } = await bound();
		const before = storage.started;
		store.notePendingCreate({ id: "id-1", path: "one.md", hash: md5("1") });
		const a = store.persistInFlight();
		store.notePendingCreate({ id: "id-2", path: "two.md", hash: md5("2") });
		const b = store.persistInFlight();
		expect(a).toBe(b);
		await Promise.all([a, b]);
		expect(storage.started - before).toBe(1);
		storage.failWrites = 1;
		await expect(store.persistInFlight()).resolves.toBeUndefined();
	});
});

// ---------------------------------------------------------------------------- identity and binding

describe("StateStore: identity and binding", () => {
	async function withState(): Promise<StateStore> {
		const { store } = await loaded();
		expect(store.checkIdentity(IDENTITY)).toBe("new");
		store.setBinding(BINDING);
		store.set("a.md", entry("id-a", "A", "a.md"));
		return store;
	}

	it("same identity keeps everything", async () => {
		const store = await withState();
		expect(store.checkIdentity({ ...IDENTITY })).toBe("same");
		expect(store.size).toBe(1);
		expect(store.getBinding()).toEqual(BINDING);
	});

	it("another installId (state copied to another device): reset, entries dropped, binding kept", async () => {
		const store = await withState();
		expect(store.checkIdentity({ ...IDENTITY, installId: "install-2" })).toBe("reset");
		expect(store.size).toBe(0);
		expect(store.pathOfId("id-a")).toBeUndefined();
		expect(store.getBinding()).toEqual(BINDING);
		expect(store.checkIdentity({ ...IDENTITY, installId: "install-2" })).toBe("same");
	});

	it.each([
		["account", { permissionId: "perm-2" }],
		["OAuth client", { clientId: "client-2.apps.googleusercontent.com" }],
	])("another %s: reset, entries and binding dropped", async (_label, change) => {
		const store = await withState();
		expect(store.checkIdentity({ ...IDENTITY, ...change })).toBe("reset");
		expect(store.size).toBe(0);
		expect(store.getBinding()).toBeNull();
	});

	it("an incomplete stored identity (no OAuth client id) is no identity: entries go, the binding is re-checked", async () => {
		const storage = new MemoryStorage();
		const partial = { installId: IDENTITY.installId, permissionId: IDENTITY.permissionId };
		storage.files.set(SLOT_A, slotText(1, { identity: partial, binding: BINDING, entries: { "a.md": entry("id-a", "A", "a.md") } }));
		const { store } = await loaded(storage);
		expect(store.checkIdentity(IDENTITY)).toBe("new");
		expect(store.size).toBe(0);
		// Kept: the engine verifies it by id before using it.
		expect(store.getBinding()).toEqual(BINDING);
	});

	it("a stored identity with no state at all reports new", async () => {
		const { store } = await loaded();
		store.checkIdentity(IDENTITY);
		expect(store.checkIdentity({ ...IDENTITY, permissionId: "perm-2" })).toBe("new");
	});

	it("entries without any stored identity are dropped", async () => {
		const storage = new MemoryStorage();
		storage.files.set(SLOT_A, slotText(1, { identity: null, binding: BINDING, entries: { "a.md": entry("id-a", "A", "a.md") } }));
		const { store } = await loaded(storage);
		expect(store.size).toBe(1);
		expect(store.checkIdentity(IDENTITY)).toBe("new");
		expect(store.size).toBe(0);
	});

	it("a reset identity is persisted", async () => {
		const storage = new MemoryStorage();
		const store = makeStore(storage);
		await store.load();
		store.checkIdentity(IDENTITY);
		store.set("a.md", entry("id-a", "A", "a.md"));
		await store.flush();
		store.checkIdentity({ ...IDENTITY, installId: "install-2" });
		await store.flush();
		const { store: reloaded } = await loaded(storage);
		expect(reloaded.size).toBe(0);
		expect(reloaded.checkIdentity({ ...IDENTITY, installId: "install-2" })).toBe("same");
	});

	it("setBinding to another folder clears entries; the same folder keeps them", async () => {
		const store = await withState();
		store.setBinding({ ...BINDING, vaultFolderName: "Renamed" });
		expect(store.size).toBe(1);
		expect(store.getBinding()?.vaultFolderName).toBe("Renamed");

		store.setBinding({ ...BINDING, vaultFolderId: "vault-2" });
		expect(store.size).toBe(0);
		expect(store.getBinding()?.vaultFolderId).toBe("vault-2");
	});

	it("setBinding(null) clears entries", async () => {
		const store = await withState();
		store.setBinding(null);
		expect(store.size).toBe(0);
		expect(store.getBinding()).toBeNull();
	});

	it("binding to another folder or another identity also drops pending deletions", async () => {
		const store = await withState();
		store.set("b.md", entry("id-b", "B", "b.md"));
		store.noteRename("b.md", "a.md", false);
		expect([...store.pendingDeletions().keys()]).toEqual(["id-a"]);
		store.setBinding({ ...BINDING, vaultFolderName: "Renamed" });
		expect(store.pendingDeletions().size).toBe(1);
		store.setBinding({ ...BINDING, vaultFolderId: "vault-2" });
		expect(store.pendingDeletions().size).toBe(0);

		const other = await withState();
		other.set("b.md", entry("id-b", "B", "b.md"));
		other.noteRename("b.md", "a.md", false);
		other.checkIdentity({ ...IDENTITY, installId: "install-2" });
		expect(other.pendingDeletions().size).toBe(0);
	});

	it("clear forgets entries and binding but keeps the identity", async () => {
		const store = await withState();
		store.clear();
		expect(store.size).toBe(0);
		expect(store.getBinding()).toBeNull();
		expect(store.checkIdentity(IDENTITY)).toBe("same");
	});
});

// ---------------------------------------------------------------------------- write scheduling

describe("StateStore: write scheduling", () => {
	it("debounces: many changes, one write after debounceMs", async () => {
		vi.useFakeTimers();
		const { store, storage } = await loaded(new MemoryStorage(), 500);
		store.set("a.md", entry("id-a", "A", "a.md"));
		store.set("b.md", entry("id-b", "B", "b.md"));
		await vi.advanceTimersByTimeAsync(499);
		expect(storage.writes).toEqual([]);
		store.set("c.md", entry("id-c", "C", "c.md"));
		await vi.advanceTimersByTimeAsync(1);
		expect(storage.writes).toEqual([SLOT_A]);
		expect(Object.keys(readSlot(storage, SLOT_A).data.entries).sort()).toEqual(["a.md", "b.md", "c.md"]);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(storage.writes).toEqual([SLOT_A]);
	});

	it("an explicit flush cancels the pending debounce", async () => {
		vi.useFakeTimers();
		const { store, storage } = await loaded(new MemoryStorage(), 500);
		store.set("a.md", entry("id-a", "A", "a.md"));
		await store.flush();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(storage.writes).toEqual([SLOT_A]);
	});

	it("a failed write keeps the changes; the next flush retries the same slot and generation", async () => {
		const { store, storage } = await loaded();
		store.set("a.md", entry("id-a", "A", "a.md"));
		storage.failWrites = 1;
		await expect(store.flush()).rejects.toThrow("ENOSPC");
		expect(storage.files.size).toBe(0);
		await store.flush();
		expect(storage.writes).toEqual([SLOT_A]);
		expect(readSlot(storage, SLOT_A).file.generation).toBe(1);
	});

	it("a failed write is retried on its own with a growing delay, without any new change", async () => {
		vi.useFakeTimers();
		const { store, storage } = await loaded(new MemoryStorage(), 100);
		storage.failWrites = 2;
		store.set("a.md", entry("id-a", "A", "a.md"));
		await vi.advanceTimersByTimeAsync(100);
		expect(storage.started).toBe(1);
		// First retry 2 s later (fails again), the next one 4 s after that.
		await vi.advanceTimersByTimeAsync(2000);
		expect(storage.started).toBe(2);
		await vi.advanceTimersByTimeAsync(3999);
		expect(storage.writes).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		expect(storage.writes).toEqual([SLOT_A]);
		expect(readSlot(storage, SLOT_A).file.generation).toBe(1);
		// Saved: nothing more is scheduled.
		await vi.advanceTimersByTimeAsync(60_000);
		expect(storage.writes).toEqual([SLOT_A]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("a failed debounced write is logged, not thrown", async () => {
		vi.useFakeTimers();
		const { store, storage } = await loaded(new MemoryStorage(), 100);
		storage.failWrites = 1;
		store.set("a.md", entry("id-a", "A", "a.md"));
		await vi.advanceTimersByTimeAsync(100);
		expect(logger.getEntries().some((e) => e.level === "error" && e.message.includes("Saving sync state failed"))).toBe(true);
		await store.flush();
		expect(storage.writes).toEqual([SLOT_A]);
	});

	it("concurrent flushes write once", async () => {
		const { store, storage } = await loaded();
		store.set("a.md", entry("id-a", "A", "a.md"));
		await Promise.all([store.flush(), store.flush(), store.flush()]);
		expect(storage.writes).toEqual([SLOT_A]);
	});

	it("a change made while a write is in flight is written by the next flush", async () => {
		const { store, storage } = await loaded();
		let open = (): void => undefined;
		storage.gate = new Promise<void>((resolve) => (open = resolve));
		store.set("a.md", entry("id-a", "A", "a.md"));
		const first = store.flush();
		// Let the write start (flush schedules it on the save chain) and block on the gate.
		for (let i = 0; i < 100 && storage.started === 0; i++) await Promise.resolve();
		expect(storage.started).toBe(1);
		store.set("b.md", entry("id-b", "B", "b.md"));
		const second = store.flush();
		open();
		await Promise.all([first, second]);
		storage.gate = null;
		expect(storage.writes).toEqual([SLOT_A, SLOT_B]);
		expect(Object.keys(readSlot(storage, SLOT_A).data.entries)).toEqual(["a.md"]);
		expect(Object.keys(readSlot(storage, SLOT_B).data.entries).sort()).toEqual(["a.md", "b.md"]);
	});

	it("dispose flushes pending changes, then refuses to write", async () => {
		vi.useFakeTimers();
		const { store, storage } = await loaded(new MemoryStorage(), 500);
		store.set("a.md", entry("id-a", "A", "a.md"));
		await store.dispose();
		expect(storage.writes).toEqual([SLOT_A]);

		store.set("b.md", entry("id-b", "B", "b.md"));
		await vi.advanceTimersByTimeAsync(10_000);
		await store.flush();
		expect(storage.writes).toEqual([SLOT_A]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("during a cycle commits are saved at most every CYCLE_SAVE_MS; the end-of-cycle flush writes the rest", async () => {
		vi.useFakeTimers();
		const { store, storage } = await loaded(new MemoryStorage(), 500);
		store.beginCycle();
		for (let i = 0; i < 50; i++) {
			store.set(`n${i}.md`, entry(`id-${i}`, `c${i}`, `n${i}.md`));
			await vi.advanceTimersByTimeAsync(200);
		}
		// 10 s of commits, one every 200 ms: nothing written yet (a write per second would be 10).
		expect(storage.writes).toEqual([]);
		await vi.advanceTimersByTimeAsync(CYCLE_SAVE_MS - 10_000);
		expect(storage.writes).toEqual([SLOT_A]);
		store.set("last.md", entry("id-last", "L", "last.md"));
		await store.flush();
		store.endCycle();
		expect(storage.writes).toEqual([SLOT_A, SLOT_B]);
		expect(Object.keys(readSlot(storage, SLOT_B).data.entries)).toHaveLength(51);
		// Outside a cycle the normal debounce applies again.
		store.set("after.md", entry("id-after", "A", "after.md"));
		await vi.advanceTimersByTimeAsync(500);
		expect(storage.writes).toHaveLength(3);
	});

	it("a write serialises the state once, and 20 000 entries save and load quickly", async () => {
		const { store, storage } = await loaded();
		for (let i = 0; i < 20_000; i++) store.set(`folder ${i % 100}/note ${i}.md`, entry(`id-${i}`, `content ${i}`, `folder ${i % 100}/note ${i}.md`));
		const stringify = vi.spyOn(JSON, "stringify");
		const started = performance.now();
		await store.flush();
		const saved = performance.now() - started;
		const ofState = stringify.mock.calls.filter(([value]) => value !== null && typeof value === "object" && "entries" in value);
		expect(ofState, "the data JSON is built once (its checksum is of exactly those bytes)").toHaveLength(1);
		stringify.mockRestore();
		const loadStarted = performance.now();
		const { store: again } = await loaded(storage);
		const loadedIn = performance.now() - loadStarted;
		expect(again.size).toBe(20_000);
		expect(again.get("folder 7/note 107.md")?.id).toBe("id-107");
		// Generous bounds (CI machines vary): the point is no quadratic or repeated work.
		expect(saved).toBeLessThan(2_000);
		expect(loadedIn).toBeLessThan(2_000);
	});

	it("dispose refuses to write even when the final flush failed (and schedules no retry)", async () => {
		vi.useFakeTimers();
		const { store, storage } = await loaded();
		store.set("a.md", entry("id-a", "A", "a.md"));
		storage.failWrites = 1;
		await expect(store.dispose()).rejects.toThrow("ENOSPC");
		expect(vi.getTimerCount()).toBe(0);
		await store.flush();
		expect(storage.writes).toEqual([]);
	});
});

// ---------------------------------------------------------------------------- interplay with the planner

describe("StateStore + planner", () => {
	const T0 = 1000;
	const lf = (path: string, content: string): LocalFile => ({ path, size: encoder.encode(content).length, mtime: T0, hash: md5(content) });
	const rf = (id: string, name: string, content: string): RemoteFile => ({
		id,
		name,
		md5: md5(content),
		size: encoder.encode(content).length,
		modifiedTime: T0,
		createdTime: T0,
	});
	const planWith = (store: StateStore, local: LocalFile[], remote: RemoteFile[], confirmed: string[]) => {
		const present = new Set(local.map((f) => foldCase(f.path)));
		return plan({
			local: new Map(local.map((f): [string, LocalFile] => [f.path, f])),
			localExists: (path) => present.has(foldCase(path)),
			remote: new Map(remote.map((r): [string, RemoteFile] => [r.id, r])),
			base: store.snapshot(),
			frozen: new Set(),
			frozenIds: new Set(),
			isExcluded: () => false,
			resolveRemoteName: (name) => checkRemotePath(name, { configDir: ".obsidian", windows: false }),
			isLocalDeletionConfirmed: (path) => confirmed.includes(path),
		});
	};

	it("a local rename recorded by the store becomes one rename-remote", async () => {
		const { store } = await loaded();
		store.set("old.md", { ...entry("id-1", "X", "old.md"), mtime: T0 });
		store.noteRename("old.md", "new.md", false);
		const result = planWith(store, [lf("new.md", "X")], [rf("id-1", "old.md", "X")], []);
		expect(result.actions).toEqual([{ type: "rename-remote", path: "new.md", remote: rf("id-1", "old.md", "X") }]);
	});

	// Renaming a file onto the path of a tracked file whose deletion has not been synced yet
	// (delete "target.md", then rename "old.md" → "target.md" before the next cycle) used to
	// overwrite the deleted file's base entry silently: its Drive id became "unclaimed", the
	// deletion never reached Drive, and every device later resolved two "target.md" files as
	// duplicates and brought the deleted note back. The store now keeps the deletion by id;
	// the engine trashes that id and hides it from the planner (see sync.scenarios).
	it("delete a tracked file, then rename another onto its path: the deletion is kept for Drive", async () => {
		const { store } = await loaded();
		store.set("old.md", { ...entry("id-old", "old content", "old.md"), mtime: T0 });
		store.set("target.md", { ...entry("id-target", "target content", "target.md"), mtime: T0 });
		// Obsidian events: delete target.md (observed, so confirmed), then rename old.md → target.md.
		store.noteRename("old.md", "target.md", false);
		expect(Object.fromEntries(store.pendingDeletions())).toEqual({
			"id-target": { path: "target.md", hash: md5("target content"), remoteName: "target.md" },
		});
		// What the engine shows the planner: the remote snapshot without the pending id.
		const remote = [rf("id-old", "old.md", "old content")];
		const result = planWith(store, [lf("target.md", "old content")], remote, ["target.md"]);
		expect(result.actions).toEqual([{ type: "rename-remote", path: "target.md", remote: rf("id-old", "old.md", "old content") }]);
	});
});
