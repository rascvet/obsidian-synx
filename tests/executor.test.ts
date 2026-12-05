import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveClient, DriveFile } from "../src/drive/DriveClient";
import { SyncError } from "../src/net/errors";
import { Executor, type ExecutionResult, type ExecutorDeps } from "../src/sync/Executor";
import { LARGE_FILE_BYTES, LargeFileGate, LocalScanner, RACY_MS } from "../src/sync/LocalScanner";
import { IdPool, driveTime, isLiveIn, md5Of } from "../src/sync/remote";
import { StateStore } from "../src/sync/StateStore";
import type { Action, BaseEntry, LocalFile, SyncableRemote } from "../src/sync/types";
import { Logger } from "../src/util/logger";
import { EMPTY_MD5, md5Hex } from "../src/util/md5";
import type { FileStat, VaultPort } from "../src/vault/VaultPort";
import { Clock } from "./fakes/Clock";
import { FakeDrive, type DriveItem, type DriveMethod } from "./fakes/FakeDrive";
import { FakeVault, encode } from "./fakes/FakeVault";
import { MemoryStorage } from "./fakes/MemoryStorage";

// ------------------------------------------------------------------ harness

interface World {
	clock: Clock;
	server: FakeDrive;
	folderId: string;
	vault: FakeVault;
	state: StateStore;
	/** Where the state (and its in-flight journal, "sync-state.flight.*.json") is written. */
	storage: MemoryStorage;
	scanner: LocalScanner;
	logger: Logger;
	hot: Set<string>;
	fullScans: number;
	/** What the executor talks to (the fake server unless a test wraps it). */
	drive: DriveClient;
	/** Locks the executor asked for (abandoned requests). */
	locks: { path: string; id: string | null; budgetMs: number | undefined }[];
	/** A new executor (one per cycle, as in the engine); starts the cycle's journal. */
	executor: (deps?: Partial<ExecutorDeps>, options?: { concurrency?: number }) => Executor;
	run: (actions: Action[], options?: { concurrency?: number }) => Promise<ExecutionResult>;
}

function setup(): World {
	const clock = new Clock();
	const server = new FakeDrive(clock);
	const root = server.createFolderNow("Synx", null);
	const folderId = server.createFolderNow("Vault", root.id).id;
	const vault = new FakeVault(clock);
	const logger = new Logger("test", 2000, clock.now);
	const storage = new MemoryStorage();
	const state = new StateStore(storage, "sync-state", logger, 60_000);
	const scanner = new LocalScanner(vault, logger, () => Promise.resolve(), clock.now);
	const world: World = {
		clock,
		server,
		folderId,
		vault,
		state,
		storage,
		scanner,
		logger,
		hot: new Set(),
		fullScans: 0,
		drive: server as unknown as DriveClient,
		locks: [],
		executor: (deps = {}, options = {}) => {
			state.beginCycle();
			return new Executor({
				vault,
				drive: world.drive,
				state,
				scanner,
				logger,
				folderId,
				isHot: (path) => world.hot.has(path),
				expectEvent: () => undefined,
				lock: (path, id, _settled, budgetMs) => void world.locks.push({ path, id, budgetMs }),
				requestFullScan: () => {
					world.fullScans++;
				},
				shouldStop: () => false,
				now: clock.now,
				concurrency: options.concurrency ?? 1,
				...deps,
			});
		},
		run: (actions, options = {}) => world.executor({}, options).execute(actions, () => undefined),
	};
	return world;
}

/** The fake server with some methods replaced (e.g. a response damaged in transit). */
function wrapDrive(w: World, overrides: Partial<Record<keyof DriveClient, unknown>>): void {
	w.drive = Object.assign(Object.create(w.server) as object, overrides) as DriveClient;
}

/** Ids handed to creates, in order (a pool the test controls). */
function idsFrom(...ids: string[]): () => Promise<string> {
	const queue = [...ids];
	return () => {
		const id = queue.shift();
		return id === undefined ? Promise.reject(new Error("test: out of ids")) : Promise.resolve(id);
	};
}

const md5 = (text: string): string => md5Hex(encode(text));

function remoteOf(item: DriveItem): SyncableRemote {
	return {
		id: item.id,
		name: item.name,
		md5: item.md5 ?? "",
		size: item.data?.byteLength ?? 0,
		modifiedTime: item.modifiedTime,
		createdTime: item.createdTime,
	};
}

function localOf(vault: FakeVault, path: string): LocalFile & { hash: string } {
	const stat = vault.stat(path);
	if (!stat) throw new Error(`test setup: ${path} missing`);
	return { ...stat, hash: md5(vault.read(path) ?? "") };
}

/** A synced file: same content here and on Drive, with a base entry. */
function synced(w: World, path: string, text: string): { remote: SyncableRemote; local: LocalFile } {
	const remote = remoteOf(w.server.put(path, text, w.folderId));
	w.vault.write(path, text);
	const local = localOf(w.vault, path);
	w.state.set(path, { id: remote.id, hash: remote.md5, size: local.size, mtime: local.mtime, remoteName: path });
	return { remote, local };
}

/** Runs `fn` once, right after the first call of `method` reached the server. */
function after(w: World, method: DriveMethod, fn: () => void): void {
	let done = false;
	w.server.faults.onCall = (m, phase) => {
		if (done || m !== method || phase !== "after") return;
		done = true;
		fn();
	};
}

const textOf = (w: World, id: string): string | null => {
	const item = w.server.items.get(id);
	return item ? w.server.text(item) : null;
};

const bytes = (text: string): ArrayBuffer => encode(text).buffer as ArrayBuffer;
const noProgress = (): void => undefined;

function must<T>(value: T | undefined): T {
	if (value === undefined) throw new Error("test: expected a value");
	return value;
}

/** Lets pending promise callbacks run (timers are faked in these tests). */
async function flush(): Promise<void> {
	for (let i = 0; i < 20; i++) await Promise.resolve();
}

const serverError = (): SyncError => new SyncError("server", "HTTP 503 backendError", { status: 503 });
const quotaError = (): SyncError => new SyncError("quota", "HTTP 403 storageQuotaExceeded", { status: 403, reason: "storageQuotaExceeded" });

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// ------------------------------------------------------------------ errors

describe("Executor: Drive errors (A12)", () => {
	function downloads(w: World, names: string[]): Action[] {
		return names.map((name): Action => ({ type: "download", path: name, remote: remoteOf(w.server.put(name, `text of ${name}`, w.folderId)) }));
	}

	it("5xx on two different files stops the cycle without charging any file", async () => {
		const w = setup();
		w.server.faults.failNext("download", serverError(), 2);
		const result = await w.run(downloads(w, ["a.md", "b.md", "c.md"]));
		expect(result.abortedBy?.kind).toBe("server");
		expect(result.failures).toEqual([]);
		// Nothing more is attempted while Drive fails.
		expect(w.server.calls.get("download")).toBe(2);
		expect(w.vault.has("c.md")).toBe(false);
	});

	it("5xx on one file while other requests succeed is that file's own failure (per-file backoff), not an outage", async () => {
		const w = setup();
		w.server.faults.failNext("download", serverError(), 1);
		const result = await w.run(downloads(w, ["a.md", "b.md", "c.md"]));
		expect(result.abortedBy).toBeNull();
		expect(result.failures.map((f) => [f.path, f.error.kind])).toEqual([["a.md", "server"]]);
		expect(w.vault.read("b.md")).toBe("text of b.md");
		expect(w.vault.read("c.md")).toBe("text of c.md");
	});

	it("a single 5xx with nothing else to judge by stops the cycle without a charge", async () => {
		const w = setup();
		w.server.faults.failNext("download", serverError(), 1);
		const { local, remote } = synced(w, "kept.md", "same");
		const result = await w.run([...downloads(w, ["a.md"]), { type: "adopt", path: "kept.md", local: { ...local, hash: remote.md5 }, remote }]);
		// The adoption is local bookkeeping: it proves nothing about Drive.
		expect(result.counts.adopt).toBe(1);
		expect(result.abortedBy?.kind).toBe("server");
		expect(result.failures).toEqual([]);
		// Reported, so the engine can charge the file if it keeps doing this (adv-core#7).
		expect(result.loneServerFailure).toMatchObject({ path: "a.md", action: "download", error: { kind: "server" } });
	});

	it("no lone failure is reported when two files fail (an outage) or the failure was charged", async () => {
		const w = setup();
		w.server.faults.failNext("download", serverError(), 2);
		expect((await w.run(downloads(w, ["a.md", "b.md"]))).loneServerFailure).toBeNull();
		const v = setup();
		v.server.faults.failNext("download", serverError(), 1);
		expect((await v.run(downloads(v, ["a.md", "b.md"]))).loneServerFailure).toBeNull();
	});

	it("network errors stop the cycle at once, without a charge", async () => {
		const w = setup();
		w.server.faults.failNext("download", new SyncError("network", "offline"), 1);
		const result = await w.run(downloads(w, ["a.md", "b.md"]));
		expect(result.abortedBy?.kind).toBe("network");
		expect(result.failures).toEqual([]);
		expect(w.server.calls.get("download")).toBe(1);
	});

	it("a config error (the OAuth client refused at a mid-cycle token refresh) stops the cycle without charging files (adv-auth#3)", async () => {
		const w = setup();
		const refused = new SyncError("config", "Token refresh failed: invalid_client", { reason: "oauth-client" });
		w.server.faults.failNext("download", refused, 1);
		const result = await w.run(downloads(w, ["a.md", "b.md", "c.md"]));
		expect(result.abortedBy).toBe(refused);
		expect(result.failures).toEqual([]);
		expect(w.server.calls.get("download")).toBe(1);
	});

	it("other errors are per-file failures and the cycle goes on", async () => {
		const w = setup();
		w.server.faults.failNext("download", new SyncError("client", "HTTP 400"), 1);
		const result = await w.run(downloads(w, ["a.md", "b.md"]));
		expect(result.abortedBy).toBeNull();
		expect(result.failures.map((f) => f.path)).toEqual(["a.md"]);
		expect(w.vault.has("b.md")).toBe(true);
	});
});

describe("Executor: Drive storage full (SLA §3: uploads stop, the rest continues)", () => {
	it("skips the remaining uploads but still downloads, deletes and renames, then reports the quota error", async () => {
		const w = setup();
		w.vault.write("new1.md", "one");
		w.vault.write("new2.md", "two");
		const edited = synced(w, "edited.md", "v1");
		w.vault.write("edited.md", "v2 local");
		const incoming = remoteOf(w.server.put("incoming.md", "from elsewhere", w.folderId));
		const gone = synced(w, "gone.md", "bye");
		w.vault.delete("gone.md");
		const renamed = synced(w, "old.md", "r");
		w.vault.move("old.md", "new.md");
		w.state.noteRename("old.md", "new.md", false);
		w.server.faults.failNext("createFile", quotaError(), 1);

		const result = await w.run([
			{ type: "rename-remote", path: "new.md", remote: renamed.remote },
			{ type: "upload-new", path: "new1.md", local: localOf(w.vault, "new1.md") },
			{ type: "upload-new", path: "new2.md", local: localOf(w.vault, "new2.md") },
			{ type: "upload", path: "edited.md", local: localOf(w.vault, "edited.md"), remote: edited.remote },
			{ type: "download", path: "incoming.md", remote: incoming },
			{ type: "delete-remote", path: "gone.md", remote: gone.remote },
		]);

		expect(result.abortedBy?.kind).toBe("quota");
		// Not charged to any file: it is not their fault.
		expect(result.failures).toEqual([]);
		expect(w.server.calls.get("createFile")).toBe(1);
		expect(w.server.calls.get("updateFile")).toBeUndefined();
		expect(w.vault.read("incoming.md")).toBe("from elsewhere");
		expect(w.server.items.get(gone.remote.id)?.trashed).toBe(true);
		expect(w.server.items.get(renamed.remote.id)?.name).toBe("new.md");
		expect(result.counts).toEqual({ "rename-remote": 1, download: 1, "delete-remote": 1 });
	});
});

// ------------------------------------------------------------------ files being edited (I12)

describe("Executor: files being edited", () => {
	it("defers a download into a hot file before any transfer, and reports no progress", async () => {
		const w = setup();
		const { local } = synced(w, "n.md", "v1");
		const remote = remoteOf(w.server.put("other.md", "v2", w.folderId));
		w.hot.add("n.md");
		const result = await w.run([{ type: "download", path: "n.md", remote, local }]);
		expect(result).toMatchObject({ deferred: 1, followUp: true, counts: {}, abortedBy: null });
		expect(w.server.calls.get("download")).toBeUndefined();
		expect(w.vault.read("n.md")).toBe("v1");
	});

	it("re-checks after the transfer: typing that started during a download is not overwritten", async () => {
		const w = setup();
		const { local, remote: old } = synced(w, "n.md", "v1");
		const remote = remoteOf(w.server.put("x.md", "v2", w.folderId));
		after(w, "download", () => w.hot.add("n.md"));
		const result = await w.run([{ type: "download", path: "n.md", remote, local, baseId: old.id }]);
		expect(w.server.calls.get("download")).toBe(1);
		expect(result.deferred).toBe(1);
		expect(w.vault.read("n.md")).toBe("v1");
		expect(w.vault.syncOps).toEqual([]);
	});

	it("re-checks after the transfer in a conflict: no copy, no overwrite", async () => {
		const w = setup();
		const { remote: old } = synced(w, "n.md", "base");
		w.vault.write("n.md", "mine");
		const remote = remoteOf(w.server.put("theirs.md", "theirs", w.folderId));
		after(w, "download", () => w.hot.add("n.md"));
		const result = await w.run([{ type: "conflict", path: "n.md", local: localOf(w.vault, "n.md"), remote, baseId: old.id }]);
		expect(w.server.calls.get("download")).toBe(1);
		expect(result.deferred).toBe(1);
		expect(result.conflicts).toEqual([]);
		expect(w.vault.paths()).toEqual(["n.md"]);
		expect(w.vault.read("n.md")).toBe("mine");
	});

	it("re-checks after the lookup by id before moving a file to the trash", async () => {
		const w = setup();
		const { local, remote } = synced(w, "n.md", "text");
		w.server.trashNow(remote.id);
		after(w, "getFile", () => w.hot.add("n.md"));
		const result = await w.run([{ type: "delete-local", path: "n.md", local, id: remote.id }]);
		expect(result.deferred).toBe(1);
		expect(w.vault.read("n.md")).toBe("text");
		expect(w.vault.trashBin).toEqual([]);
	});
});

// ------------------------------------------------------------------ renames during the cycle

describe("Executor: a folder renamed while the cycle runs", () => {
	it("a new file follows the renamed folder instead of recreating the old one", async () => {
		const w = setup();
		synced(w, "F/y.md", "y");
		const remote = remoteOf(w.server.put("F/x.md", "x", w.folderId));
		after(w, "download", () => {
			w.vault.move("F/y.md", "G/y.md");
			w.state.noteRename("F", "G", true);
		});
		const result = await w.run([{ type: "download", path: "F/x.md", remote }]);
		expect(result.counts.download).toBe(1);
		expect(w.vault.paths()).toEqual(["G/x.md", "G/y.md"]);
		expect(w.state.get("G/x.md")).toMatchObject({ id: remote.id, hash: remote.md5, remoteName: "F/x.md" });
		expect(w.state.get("F/x.md")).toBeUndefined();
		expect(result.transfers).toEqual([{ direction: "down", path: "G/x.md" }]);
	});

	it("a conflict on a file whose folder moved during the transfer is deferred before any copy is written", async () => {
		const w = setup();
		const { remote: old } = synced(w, "F/n.md", "base");
		w.vault.write("F/n.md", "mine");
		const remote = remoteOf(w.server.put("theirs.md", "theirs", w.folderId));
		after(w, "download", () => {
			w.vault.move("F/n.md", "G/n.md");
			w.state.noteRename("F", "G", true);
		});
		const result = await w.run([{ type: "conflict", path: "F/n.md", local: localOf(w.vault, "F/n.md"), remote, baseId: old.id }]);
		expect(w.server.calls.get("download")).toBe(1);
		expect(result.deferred).toBe(1);
		expect(w.vault.paths()).toEqual(["G/n.md"]);
		expect(w.vault.read("G/n.md")).toBe("mine");
	});
});

// ------------------------------------------------------------------ conflicts and the lastSync line

describe("Executor: conflicts and the old plugin's lastSync line (A6, I2)", () => {
	const STAMP = "lastSync: Mon Jan 01 2024 10:00:00 GMT+0100";

	it("versions that differ only by lastSync are the same note: no copy", async () => {
		const w = setup();
		w.vault.write("n.md", `---\n${STAMP}\n---\nBody`);
		const remote = remoteOf(w.server.put("n.md", "Body", w.folderId));
		const result = await w.run([{ type: "conflict", path: "n.md", local: localOf(w.vault, "n.md"), remote }]);
		expect(result.conflicts).toEqual([]);
		expect(w.vault.read("n.md")).toBe("Body");
		expect(w.state.get("n.md")?.id).toBe(remote.id);
	});

	it("different versions in a legacy encoding are never taken for equal: the local one is kept as a copy", async () => {
		const w = setup();
		// cp1251 "ПРИВЕТ" vs "ПРИВЕД": a lenient UTF-8 decoder turns both into the same U+FFFD run.
		const mine = new Uint8Array([0xcf, 0xd0, 0xc8, 0xc2, 0xc5, 0xd2]);
		const theirs = new Uint8Array([0xcf, 0xd0, 0xc8, 0xc2, 0xc5, 0xc4]);
		w.vault.writeBytes("n.md", mine);
		const item = w.server.put("n.md", "", w.folderId);
		item.data = theirs;
		item.md5 = md5Hex(theirs);
		const remote = remoteOf(item);
		const result = await w.run([{ type: "conflict", path: "n.md", local: localOf(w.vault, "n.md"), remote }]);
		expect(result.conflicts).toHaveLength(1);
		const copy = result.conflicts[0]?.copy ?? "";
		expect(copy).toMatch(/^n \(conflict \d{4}-\d{2}-\d{2} [0-9a-f]{6}\)\.md$/);
		// The copy holds this device's version (the Drive version stays at the path).
		expect(result.conflicts[0]?.kind).toBe("local-copy");
		// The local bytes survive in the copy, the remote bytes are at the path.
		expect(w.vault.paths()).toEqual([copy, "n.md"].sort());
		expect(new Uint8Array(await w.vault.readBinary(copy))).toEqual(mine);
		expect(new Uint8Array(await w.vault.readBinary("n.md"))).toEqual(theirs);
	});
});

// ------------------------------------------------------------------ stopping (pause, unload)

describe("Executor: a stop requested while an action waits", () => {
	it("a transfer that has not started yet is not sent out (it would only be abandoned)", async () => {
		const w = setup();
		const { remote } = synced(w, "n.md", "v1");
		w.clock.advance(1000);
		w.vault.write("n.md", "mine");
		let stop = false;
		// Pause pressed while the upload checked the file on Drive.
		after(w, "getFile", () => {
			stop = true;
		});
		const action: Action = { type: "upload", path: "n.md", local: localOf(w.vault, "n.md"), remote };
		const result = await w.executor({ shouldStop: () => stop }).execute([action], noProgress);
		expect(result.deferred).toBe(1);
		expect(result.failures).toEqual([]);
		expect(w.server.calls.get("updateFile")).toBeUndefined();
		expect(w.state.pendingUpdates()).toEqual([]);
		expect(w.state.get("n.md")?.hash).toBe(md5("v1"));
	});
});

// ------------------------------------------------------------------ deleting on Drive

describe("Executor: delete-remote", () => {
	it("trashes an unchanged file and forgets its entry", async () => {
		const w = setup();
		const { remote } = synced(w, "a.md", "text");
		w.vault.delete("a.md");
		const result = await w.run([{ type: "delete-remote", path: "a.md", remote }]);
		expect(result.counts["delete-remote"]).toBe(1);
		expect(w.server.items.get(remote.id)?.trashed).toBe(true);
		expect(w.state.get("a.md")).toBeUndefined();
	});

	it("defers when another device renamed the file after planning (deleted here, renamed there: kept)", async () => {
		const w = setup();
		const { remote } = synced(w, "a.md", "text");
		w.vault.delete("a.md");
		w.server.renameNow(remote.id, "renamed.md");
		const result = await w.run([{ type: "delete-remote", path: "a.md", remote }]);
		expect(result.deferred).toBe(1);
		expect(w.server.items.get(remote.id)?.trashed).toBe(false);
		expect(w.state.get("a.md")?.id).toBe(remote.id);
	});

	it("defers when another device edited the file after planning", async () => {
		const w = setup();
		const { remote } = synced(w, "a.md", "text");
		w.vault.delete("a.md");
		w.server.updateFileNow(remote.id, encode("edited").buffer as ArrayBuffer);
		const result = await w.run([{ type: "delete-remote", path: "a.md", remote }]);
		expect(result.deferred).toBe(1);
		expect(w.server.items.get(remote.id)?.trashed).toBe(false);
	});

	it("with baseId (the entry was bound to a file merged into this one): drops that entry", async () => {
		const w = setup();
		const remote = remoteOf(w.server.put("a.md", "text", w.folderId));
		const entry: BaseEntry = { id: "id-merged", hash: remote.md5, size: remote.size, mtime: 1, remoteName: "a.md" };
		w.state.set("a.md", entry);
		const result = await w.run([{ type: "delete-remote", path: "a.md", remote, baseId: "id-merged" }]);
		expect(result.counts["delete-remote"]).toBe(1);
		expect(w.server.items.get(remote.id)?.trashed).toBe(true);
		expect(w.state.get("a.md")).toBeUndefined();
	});
});

// ------------------------------------------------------------------ rebinding

describe("Executor: rebinding a pending local rename to a merged duplicate's keeper", () => {
	it("renames the keeper and records it in one cycle (base carries the new Drive name)", async () => {
		const w = setup();
		const keeper = remoteOf(w.server.put("n.md", "x", w.folderId));
		w.vault.write("renamed.md", "x");
		w.clock.advance(RACY_MS + 1);
		const local = localOf(w.vault, "renamed.md");
		w.state.set("renamed.md", { id: "id-dup", hash: keeper.md5, size: local.size, mtime: local.mtime, remoteName: "n.md" });
		const result = await w.run([
			{ type: "rename-remote", path: "renamed.md", remote: keeper },
			{ type: "adopt", path: "renamed.md", local, remote: keeper, baseId: "id-dup" },
		]);
		expect(result.counts).toEqual({ "rename-remote": 1, adopt: 1 });
		expect(w.server.items.get(keeper.id)?.name).toBe("renamed.md");
		expect(w.state.get("renamed.md")).toEqual({ id: keeper.id, hash: keeper.md5, size: local.size, mtime: local.mtime, remoteName: "renamed.md" });
	});
});

// ------------------------------------------------------------------ lost updates (K2)

describe("Executor: an upload that replaced another device's version (K2: DATA-LOSS-03, CC-M05, DRIVE-API-07)", () => {
	const COPY = /^n \(conflict \d{4}-\d{2}-\d{2} [0-9a-f]{6}\)\.md$/;

	/** n.md synced as "v1" and edited here: an upload planned against the "v1" seen on Drive. */
	function edited(w: World): { remote: SyncableRemote; action: Action } {
		const { remote } = synced(w, "n.md", "v1");
		w.clock.advance(1000);
		w.vault.write("n.md", "mine");
		return { remote, action: { type: "upload", path: "n.md", local: localOf(w.vault, "n.md"), remote } };
	}

	/** Other devices upload these versions right after this one checked the file. */
	function racingUploads(w: World, id: string, ...texts: string[]): void {
		after(w, "getFile", () => {
			for (const text of texts) {
				w.clock.advance(1000);
				w.server.updateFileNow(id, bytes(text));
			}
		});
	}

	const copies = (w: World, result: ExecutionResult): Record<string, string | null> =>
		Object.fromEntries(result.conflicts.map((c) => [c.copy, w.vault.read(c.copy)]));

	it("saves a version that landed between the check and the upload as a conflict copy", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		racingUploads(w, remote.id, "theirs");
		const result = await w.run([action]);
		expect(result.counts.upload).toBe(1);
		expect(textOf(w, remote.id)).toBe("mine");
		expect(result.conflicts).toHaveLength(1);
		const copy = result.conflicts[0]?.copy ?? "";
		expect(copy).toMatch(COPY);
		expect(copy).toContain(md5("theirs").slice(0, 6));
		expect(w.vault.read(copy)).toBe("theirs");
		expect(w.vault.read("n.md")).toBe("mine");
		expect(w.state.get("n.md")).toMatchObject({ id: remote.id, hash: md5("mine") });
		expect(result.followUp).toBe(true);
	});

	it("no copy when nothing came in between: versions older than the check are never taken for lost ones", async () => {
		const w = setup();
		const item = w.server.put("n.md", "v0", w.folderId);
		w.clock.advance(1000);
		w.server.updateFileNow(item.id, bytes("v1"));
		w.vault.write("n.md", "mine");
		w.state.set("n.md", { id: item.id, hash: md5("v1"), size: 2, mtime: 1, remoteName: "n.md" });
		const result = await w.run([{ type: "upload", path: "n.md", local: localOf(w.vault, "n.md"), remote: remoteOf(item) }]);
		expect(result.counts.upload).toBe(1);
		expect(w.server.calls.get("listRevisions")).toBe(1);
		expect(result.conflicts).toEqual([]);
		expect(w.vault.paths()).toEqual(["n.md"]);
	});

	it("without the checked version in Drive's history, its content and time still bound the search", async () => {
		for (const racing of [[], ["theirs"]]) {
			const w = setup();
			const item = w.server.put("n.md", "v0", w.folderId);
			w.clock.advance(1000);
			w.server.updateFileNow(item.id, bytes("v1"));
			w.clock.advance(1000);
			w.vault.write("n.md", "mine");
			w.state.set("n.md", { id: item.id, hash: md5("v1"), size: 2, mtime: 1, remoteName: "n.md" });
			racingUploads(w, item.id, ...racing);
			const checked = item.revisions[1]?.id;
			const listRevisions = w.server.listRevisions.bind(w.server);
			// Drive pruned the revision this device checked.
			wrapDrive(w, {
				listRevisions: async (id: string) => (await listRevisions(id)).filter((r) => r.id !== checked),
			});
			const result = await w.run([{ type: "upload", path: "n.md", local: localOf(w.vault, "n.md"), remote: remoteOf(item) }]);
			expect(Object.values(copies(w, result))).toEqual(racing);
		}
	});

	it("a version equal to the one replaced knowingly is not lost; several lost versions are saved once each", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		racingUploads(w, remote.id, "x", "v1", "x", "y");
		const result = await w.run([action]);
		expect(Object.values(copies(w, result)).sort()).toEqual(["x", "y"]);
	});

	it("recovers at most the newest three replaced versions", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		racingUploads(w, remote.id, "a", "b", "c", "d");
		const result = await w.run([action]);
		expect(Object.values(copies(w, result)).sort()).toEqual(["b", "c", "d"]);
		expect(w.logger.getEntries().some((e) => e.message.includes("4 versions of n.md were replaced"))).toBe(true);
	});

	it("a failed check never fails the upload: its record stays, and a later check recovers the version", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		racingUploads(w, remote.id, "theirs");
		w.server.faults.failNext("listRevisions", serverError());
		const result = await w.run([action]);
		expect(result.counts.upload).toBe(1);
		expect(result.failures).toEqual([]);
		expect(result.abortedBy).toBeNull();
		expect(result.loneServerFailure).toBeNull();
		expect(result.conflicts).toEqual([]);
		expect(textOf(w, remote.id)).toBe("mine");
		const [record] = w.state.pendingUpdates();
		expect(record).toMatchObject({ id: remote.id, path: "n.md", baseMd5: md5("v1"), hash: md5("mine") });
		expect(record?.revisionId).toBeDefined();
		// The next cycle (SyncEngine, before planning) runs the check again.
		const later = await w.executor().recheckUpdate(must(record));
		expect(later).toEqual([{ path: "n.md", copy: expect.stringMatching(COPY) as string, kind: "recovered" }]);
		expect(later === "locked" ? null : w.vault.read(later[0]?.copy ?? "")).toBe("theirs");
		expect(w.state.pendingUpdates()).toEqual([]);
	});

	it("a replaced version that arrives damaged is not saved as a copy; the check stays due", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		racingUploads(w, remote.id, "theirs");
		wrapDrive(w, { downloadRevision: () => Promise.resolve(bytes("garbled")) });
		const result = await w.run([action]);
		expect(result.counts.upload).toBe(1);
		expect(result.conflicts).toEqual([]);
		expect(w.vault.paths()).toEqual(["n.md"]);
		expect(w.state.pendingUpdates()).toHaveLength(1);
	});

	it("a completed check leaves no record; the copy says it holds another device's recovered version", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		racingUploads(w, remote.id, "theirs");
		const result = await w.run([action]);
		expect(result.conflicts.map((c) => [c.path, c.kind])).toEqual([["n.md", "recovered"]]);
		expect(w.state.pendingUpdates()).toEqual([]);
	});

	it("the record is on disk (in-flight journal) before the content goes out", async () => {
		const w = setup();
		const { action } = edited(w);
		let journal: string | undefined;
		w.server.faults.onCall = (method, phase) => {
			if (method === "updateFile" && phase === "before") journal = w.storage.files.get("sync-state.flight.a.json");
		};
		await w.run([action]);
		expect(journal).toContain(md5("mine"));
	});

	it("an upload whose answer is lost keeps its record; the later check finds the upload by its content", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		racingUploads(w, remote.id, "theirs");
		w.server.faults.dropNext("updateFile");
		const result = await w.run([action]);
		expect(result.abortedBy?.kind).toBe("network");
		expect(textOf(w, remote.id)).toBe("mine");
		const [record] = w.state.pendingUpdates();
		expect(record?.revisionId, "Drive never said which revision it made").toBeUndefined();
		const copies = await w.executor().recheckUpdate(must(record));
		expect(copies === "locked" ? [] : copies.map((c) => w.vault.read(c.copy))).toEqual(["theirs"]);
		expect(w.state.pendingUpdates()).toEqual([]);
	});

	it("an upload that never landed: the later check finds nothing to compare and drops the record", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		const stall = w.server.faults.stallNext("updateFile");
		const result = await w.run([action]);
		expect(result.abortedBy?.kind).toBe("timeout");
		expect(w.locks.map((l) => l.id)).toEqual([remote.id]);
		stall.fail();
		await flush();
		const [record] = w.state.pendingUpdates();
		expect(await w.executor().recheckUpdate(must(record))).toEqual([]);
		expect(w.state.pendingUpdates()).toEqual([]);
		expect(w.vault.paths()).toEqual(["n.md"]);
	});

	it("an upload refused for sure (nothing landed) leaves no record", async () => {
		const w = setup();
		const { action } = edited(w);
		w.server.faults.failNext("updateFile", new SyncError("client", "HTTP 400 badRequest", { status: 400 }));
		const result = await w.run([action]);
		expect(result.failures.map((f) => f.error.kind)).toEqual(["client"]);
		expect(w.state.pendingUpdates()).toEqual([]);
	});

	it("locked: while the upload may still land, the check waits", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		w.server.faults.dropNext("updateFile");
		await w.run([action]);
		const [record] = w.state.pendingUpdates();
		const executor = w.executor({ isLocked: (id) => id === remote.id });
		expect(await executor.recheckUpdate(must(record))).toBe("locked");
		expect(w.state.pendingUpdates()).toHaveLength(1);
	});

	it("a stop requested during the upload leaves the check to a later cycle", async () => {
		const w = setup();
		const { remote, action } = edited(w);
		racingUploads(w, remote.id, "theirs");
		let stop = false;
		w.server.faults.onCall = (method, phase) => {
			if (method === "updateFile" && phase === "after") stop = true;
		};
		const result = await w.executor({ shouldStop: () => stop }).execute([action], noProgress);
		expect(result.counts.upload).toBe(1);
		expect(w.server.calls.get("listRevisions")).toBeUndefined();
		expect(w.state.pendingUpdates()).toHaveLength(1);
	});

	it("nothing to check when Drive already held this content (no upload was made)", async () => {
		const w = setup();
		const { remote } = synced(w, "n.md", "same");
		w.clock.advance(1000);
		w.vault.write("n.md", "same");
		const result = await w.run([{ type: "upload", path: "n.md", local: localOf(w.vault, "n.md"), remote }]);
		expect(result.counts.upload).toBe(1);
		expect(w.server.calls.get("updateFile")).toBeUndefined();
		expect(w.server.calls.get("listRevisions")).toBeUndefined();
	});
});

// ------------------------------------------------------------------ deletions on Drive (K3)

describe("Executor: deleting on Drive while another device changes the file (K3: DL-28)", () => {
	it("an edit that lands between the check and the trash wins: the file is restored and the deletion deferred", async () => {
		const w = setup();
		const { remote } = synced(w, "a.md", "text");
		w.vault.delete("a.md");
		after(w, "getFile", () => w.server.updateFileNow(remote.id, bytes("edited")));
		const result = await w.run([{ type: "delete-remote", path: "a.md", remote }]);
		expect(result.deferred).toBe(1);
		expect(w.server.calls.get("trash")).toBe(1);
		expect(w.server.items.get(remote.id)?.trashed).toBe(false);
		expect(textOf(w, remote.id)).toBe("edited");
		expect(w.state.get("a.md")?.id).toBe(remote.id);
	});

	it("the trash is recorded, on disk, before it goes out, and dropped once the file was looked at again", async () => {
		const w = setup();
		const { remote } = synced(w, "a.md", "text");
		w.vault.delete("a.md");
		let journal: string | undefined;
		w.server.faults.onCall = (method, phase) => {
			if (method === "trash" && phase === "before") journal = w.storage.files.get("sync-state.flight.a.json");
		};
		const result = await w.run([{ type: "delete-remote", path: "a.md", remote }]);
		expect(result.counts["delete-remote"]).toBe(1);
		expect(journal).toContain(remote.id);
		expect(w.state.trashesInFlight()).toEqual([]);
	});

	it("a trash whose answer is lost, or whose look afterwards fails, keeps its record for a later cycle", async () => {
		for (const fault of ["drop", "recheck"] as const) {
			const w = setup();
			const { remote } = synced(w, "a.md", "text");
			w.vault.delete("a.md");
			if (fault === "drop") w.server.faults.dropNext("trash");
			else after(w, "trash", () => w.server.faults.failNext("getFile", new SyncError("network", "offline")));
			const result = await w.run([{ type: "delete-remote", path: "a.md", remote }]);
			expect(result.abortedBy?.kind).toBe("network");
			expect(w.state.trashesInFlight()).toEqual([{ id: remote.id, hash: md5("text"), remoteName: "a.md", createdAt: w.clock.now() }]);
			expect(w.state.get("a.md")?.id, "nothing forgotten before the look").toBe(remote.id);
		}
	});

	it("so does a rename that lands between the check and the trash", async () => {
		const w = setup();
		const { remote } = synced(w, "a.md", "text");
		w.vault.delete("a.md");
		after(w, "getFile", () => w.server.renameNow(remote.id, "kept.md"));
		const result = await w.run([{ type: "delete-remote", path: "a.md", remote }]);
		expect(result.deferred).toBe(1);
		expect(w.server.items.get(remote.id)).toMatchObject({ trashed: false, name: "kept.md" });
	});

	it("an edit that lands after the trash finds the file trashed and brings it back", async () => {
		const w = setup();
		const { remote, action } = (() => {
			const s = synced(w, "n.md", "v1");
			w.vault.write("n.md", "mine");
			return { remote: s.remote, action: { type: "upload", path: "n.md", local: localOf(w.vault, "n.md"), remote: s.remote } as Action };
		})();
		// Another device trashes the file right after this one checked it.
		after(w, "getFile", () => w.server.trashNow(remote.id));
		const result = await w.run([action]);
		expect(result.counts.upload).toBe(1);
		expect(w.server.items.get(remote.id)).toMatchObject({ trashed: false });
		expect(textOf(w, remote.id)).toBe("mine");
	});

	describe("trashPending (K5: a deletion whose path another file took)", () => {
		function pending(w: World, text = "text"): { id: string; path: string; hash: string; remoteName: string } {
			const item = w.server.put("old.md", text, w.folderId);
			return { id: item.id, path: "old.md", hash: md5(text), remoteName: "old.md" };
		}

		it("trashes the file while it holds the content and name of the last sync", async () => {
			const w = setup();
			const p = pending(w);
			expect(await w.executor().trashPending(p)).toBe("trashed");
			expect(w.server.items.get(p.id)?.trashed).toBe(true);
		});

		it("gone: already trashed, deleted, or no longer in the vault folder", async () => {
			const w = setup();
			const trashed = pending(w);
			w.server.trashNow(trashed.id);
			const orphan = pending(w);
			const item = w.server.items.get(orphan.id);
			if (item) item.parents = [];
			const executor = w.executor();
			expect(await executor.trashPending(trashed)).toBe("gone");
			expect(await executor.trashPending(orphan)).toBe("gone");
			expect(await executor.trashPending({ ...trashed, id: "no-such-id" })).toBe("gone");
			expect(w.server.calls.get("trash")).toBeUndefined();
		});

		it("changed: edited or renamed on another device, before or while it was trashed (the file stays)", async () => {
			const w = setup();
			const edited = pending(w);
			w.server.updateFileNow(edited.id, bytes("edited"));
			const renamed = pending(w);
			w.server.renameNow(renamed.id, "elsewhere.md");
			const racing = pending(w);
			const executor = w.executor();
			expect(await executor.trashPending(edited)).toBe("changed");
			expect(await executor.trashPending(renamed)).toBe("changed");
			after(w, "getFile", () => w.server.updateFileNow(racing.id, bytes("late edit")));
			expect(await executor.trashPending(racing)).toBe("changed");
			for (const p of [edited, renamed, racing]) expect(w.server.items.get(p.id)?.trashed).toBe(false);
		});

		it("locked: an abandoned request may still change the file, so it is not looked at", async () => {
			const w = setup();
			const p = pending(w);
			const executor = w.executor({ isLocked: (id) => id === p.id });
			expect(await executor.trashPending(p)).toBe("locked");
			expect(w.server.calls.get("getFile")).toBeUndefined();
			expect(w.server.items.get(p.id)?.trashed).toBe(false);
		});
	});
});

// ------------------------------------------------------------------ creates (K4)

describe("Executor: creating files under client-generated ids (K4: CONCURRENCY-03)", () => {
	const create = (w: World, path = "new.md"): Action => ({ type: "upload-new", path, local: localOf(w.vault, path) });

	it("creates the file under the id it took and records it; nothing stays pending", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
		expect(result.counts["upload-new"]).toBe(1);
		expect(w.server.items.get("id-new")).toMatchObject({ name: "new.md", trashed: false });
		expect(w.state.get("new.md")).toMatchObject({ id: "id-new", hash: md5("hello"), remoteName: "new.md" });
		expect(w.state.pendingCreates()).toEqual([]);
	});

	it("without ids from the engine, asks Drive for a batch once", async () => {
		const w = setup();
		w.vault.write("a.md", "a");
		w.vault.write("b.md", "b");
		const result = await w.run([create(w, "a.md"), create(w, "b.md")], { concurrency: 2 });
		expect(result.counts["upload-new"]).toBe(2);
		expect(w.server.calls.get("generateIds")).toBe(1);
		expect(w.state.get("a.md")?.id).not.toBe(w.state.get("b.md")?.id);
	});

	it("a create whose answer is lost stays recorded under its id, for the next cycle to find the file", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		w.server.faults.dropNext("createFile");
		const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
		expect(result.abortedBy?.kind).toBe("network");
		expect(w.server.items.get("id-new")?.name).toBe("new.md");
		expect(w.state.get("new.md")).toBeUndefined();
		expect(w.state.pendingCreates()).toEqual([{ id: "id-new", path: "new.md", hash: md5("hello"), createdName: "new.md" }]);
	});

	it("records the id of the entry a re-create replaces (that entry is the same local file)", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		w.state.set("new.md", { id: "id-vanished", hash: md5("old"), size: 3, mtime: 1, remoteName: "new.md" });
		w.server.faults.dropNext("createFile");
		const action: Action = { type: "upload-new", path: "new.md", local: localOf(w.vault, "new.md"), baseId: "id-vanished" };
		await w.executor({ takeId: idsFrom("id-new") }).execute([action], noProgress);
		expect(w.state.pendingCreates()).toEqual([{ id: "id-new", path: "new.md", hash: md5("hello"), createdName: "new.md", baseId: "id-vanished" }]);
	});

	it("the record is on disk (in-flight journal) before the create goes out", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		let journal: string | undefined;
		w.server.faults.onCall = (method, phase) => {
			if (method === "createFile" && phase === "before") journal = w.storage.files.get("sync-state.flight.a.json");
		};
		await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
		expect(journal).toContain("id-new");
		expect(w.state.get("new.md")?.id).toBe("id-new");
	});

	it("a create that times out locks its path and id until the request has finished", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		const stall = w.server.faults.stallNext("createFile", 90_000);
		const executor = w.executor({ takeId: idsFrom("id-new") });
		const result = await executor.execute([create(w)], noProgress);
		expect(result.abortedBy?.kind).toBe("timeout");
		expect(w.locks).toEqual([{ path: "new.md", id: "id-new", budgetMs: 90_000 }]);
		expect(w.state.pendingCreates()).toEqual([{ id: "id-new", path: "new.md", hash: md5("hello"), createdName: "new.md" }]);
		// The id the request may still create is off limits for this executor's other work too.
		expect(await executor.trashPending({ id: "id-new", path: "new.md", hash: md5("hello"), remoteName: "new.md" })).toBe("locked");
		stall.land();
	});

	it("the pending record follows a rename or deletion made while the request was out", async () => {
		for (const change of ["rename", "delete"] as const) {
			const w = setup();
			w.vault.write("new.md", "hello");
			w.server.faults.stallNext("createFile");
			w.server.faults.onCall = (method, phase) => {
				if (method !== "createFile" || phase !== "before") return;
				if (change === "rename") {
					w.vault.move("new.md", "moved.md");
					w.state.noteRename("new.md", "moved.md", false);
				} else {
					w.vault.delete("new.md");
					w.state.noteLocalDelete("new.md");
				}
			};
			await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
			const expected = change === "rename" ? { path: "moved.md" } : { path: "new.md", deleted: true };
			expect(w.state.pendingCreates()).toEqual([{ id: "id-new", hash: md5("hello"), createdName: "new.md", ...expected }]);
		}
	});

	it("a create that failed for sure drops its record", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		w.server.faults.failNext("createFile", new SyncError("client", "HTTP 400 badRequest", { status: 400 }));
		const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
		expect(result.failures.map((f) => f.error.kind)).toEqual(["client"]);
		expect(w.state.pendingCreates()).toEqual([]);
	});

	it("id-exists: an earlier attempt of this create landed after all, and that file is the result", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		// The HTTP layer retried a create whose first attempt landed but whose answer was lost.
		w.server.createFileNow("new.md", w.folderId, bytes("hello"), "text/markdown", "id-new");
		const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
		expect(result.counts["upload-new"]).toBe(1);
		expect(result.failures).toEqual([]);
		expect(w.server.filesIn(w.folderId).map((i) => i.id)).toEqual(["id-new"]);
		expect(w.state.get("new.md")).toMatchObject({ id: "id-new", hash: md5("hello") });
		expect(w.state.pendingCreates()).toEqual([]);
	});

	it("id-exists with other content is this file's failure, never taken for it (and no sign of an outage)", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		w.server.createFileNow("new.md", w.folderId, bytes("changed since"), "text/markdown", "id-new");
		const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
		expect(result.abortedBy).toBeNull();
		expect(result.failures.map((f) => [f.path, f.error.kind])).toEqual([["new.md", "client"]]);
		expect(w.state.get("new.md")).toBeUndefined();
		expect(w.state.pendingCreates()).toEqual([]);
	});

	describe("a create whose content arrived damaged (ERRORS-LOGGING-17)", () => {
		/**
		 * Drive stores other bytes than were sent (and reports their checksum, as
		 * every later look at the file does), or reports no checksum at all.
		 */
		function damaging(w: World, checksum: "wrong" | "missing"): void {
			const createFile = w.server.createFile.bind(w.server);
			const getFile = w.server.getFile.bind(w.server);
			const strip = ({ md5Checksum: _md5, ...file }: DriveFile): DriveFile => file;
			wrapDrive(w, {
				createFile: async (name: string, parentId: string, data: ArrayBuffer, mimeType: string, id?: string): Promise<DriveFile> => {
					if (checksum === "wrong") return createFile(name, parentId, bytes("garbled"), mimeType, id);
					return strip(await createFile(name, parentId, data, mimeType, id));
				},
				getFile: async (id: string): Promise<DriveFile | null> => {
					const file = await getFile(id);
					return checksum === "missing" && file ? strip(file) : file;
				},
			});
		}

		it("goes to the Drive trash and fails the file", async () => {
			const w = setup();
			w.vault.write("new.md", "hello");
			damaging(w, "wrong");
			const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
			expect(result.failures.map((f) => f.error.kind)).toEqual(["integrity"]);
			expect(w.server.items.get("id-new")?.trashed).toBe(true);
			expect(w.state.get("new.md")).toBeUndefined();
			expect(w.state.pendingCreates()).toEqual([]);
			expect(result.cleanups).toEqual([]);
			expect(w.state.trashesInFlight()).toEqual([]);
		});

		it("changed on another device before it could be trashed: an ordinary file now, it stays", async () => {
			const w = setup();
			w.vault.write("new.md", "hello");
			damaging(w, "wrong");
			// Another device saw the new file and uploaded its own version into it.
			after(w, "createFile", () => w.server.updateFileNow("id-new", bytes("their version")));
			const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
			expect(result.failures.map((f) => f.error.kind)).toEqual(["integrity"]);
			expect(w.server.items.get("id-new")?.trashed).toBe(false);
			expect(textOf(w, "id-new")).toBe("their version");
		});

		it("a trash given up on locks the file until the request is over", async () => {
			const w = setup();
			w.vault.write("new.md", "hello");
			damaging(w, "wrong");
			const stall = w.server.faults.stallNext("trash");
			await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
			expect(w.locks).toEqual([{ path: "new.md", id: "id-new", budgetMs: 60_000 }]);
			expect(w.state.trashesInFlight().map((t) => t.id)).toEqual(["id-new"]);
			stall.land();
		});

		it("cannot be trashed: base records the damaged content, so the next plan uploads over it in place", async () => {
			const w = setup();
			w.vault.write("new.md", "hello");
			damaging(w, "wrong");
			w.server.faults.failNext("trash", new SyncError("client", "HTTP 403 forbidden", { status: 403 }));
			const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
			expect(result.failures.map((f) => f.error.kind)).toEqual(["integrity"]);
			expect(w.state.get("new.md")).toMatchObject({ id: "id-new", hash: md5("garbled"), mtime: -1, remoteName: "new.md" });
			expect(result.cleanups).toEqual([]);
			expect(w.state.trashesInFlight(), "refused for sure: nothing to look at again").toEqual([]);
			expect(w.logger.getEntries().some((e) => e.level === "warn" && e.message.includes("id-new"))).toBe(true);
		});

		it("cannot be trashed nor recorded (no checksum): reported for cleanup, with the content and name to check", async () => {
			const w = setup();
			w.vault.write("new.md", "hello");
			damaging(w, "missing");
			w.server.faults.failNext("trash", new SyncError("client", "HTTP 403 forbidden", { status: 403 }));
			const result = await w.executor({ takeId: idsFrom("id-new") }).execute([create(w)], noProgress);
			expect(result.failures.map((f) => f.error.kind)).toEqual(["integrity"]);
			expect(w.state.get("new.md")).toBeUndefined();
			expect(w.state.pendingCreates()).toEqual([]);
			expect(result.cleanups).toEqual([{ id: "id-new", hash: null, name: "new.md" }]);
		});
	});
});

// ------------------------------------------------------------------ a file renamed onto the path (adv-core#5)

describe("Executor: a file renamed onto the path while the cycle runs (adv-core#5)", () => {
	/** The user deletes `path` and renames `from` onto its name (Obsidian never renames onto a file). */
	function replaceByRename(w: World, path: string, from: string): void {
		w.vault.delete(path);
		w.state.noteLocalDelete(path);
		w.vault.move(from, path);
		w.state.noteRename(from, path, false);
	}

	it("an upload does not send the content of a file renamed onto its path before it started", async () => {
		const w = setup();
		const n = synced(w, "n.md", "v1");
		w.vault.write("n.md", "v2");
		const local = localOf(w.vault, "n.md");
		const x = synced(w, "x.md", "other");
		const executor = w.executor();
		replaceByRename(w, "n.md", "x.md");
		const result = await executor.execute([{ type: "upload", path: "n.md", local, remote: n.remote }], noProgress);
		expect(result.deferred).toBe(1);
		expect(w.server.calls.get("updateFile")).toBeUndefined();
		expect(textOf(w, n.remote.id)).toBe("v1");
		expect(w.state.get("n.md")?.id).toBe(x.remote.id);
		// The deletion of the old n.md is still on its way to Drive.
		expect(w.state.pendingDeletions().get(n.remote.id)).toMatchObject({ path: "n.md", hash: md5("v1") });
	});

	it("an upload whose file was replaced during the transfer: nothing is recorded over the newcomer, and the deletion reaches Drive", async () => {
		const w = setup();
		const n = synced(w, "n.md", "v1");
		w.vault.write("n.md", "v2");
		const local = localOf(w.vault, "n.md");
		const x = synced(w, "x.md", "other");
		const executor = w.executor();
		after(w, "updateFile", () => replaceByRename(w, "n.md", "x.md"));
		const result = await executor.execute([{ type: "upload", path: "n.md", local, remote: n.remote }], noProgress);
		expect(result.deferred).toBe(1);
		expect(result.transfers).toEqual([]);
		expect(w.state.get("n.md")).toMatchObject({ id: x.remote.id, hash: md5("other") });
		// Trashed with the content just sent (the pending record still named "v1").
		expect(w.server.items.get(n.remote.id)?.trashed).toBe(true);
		expect(w.state.pendingDeletions().size).toBe(0);
	});

	it("an adoption is not recorded over the entry of a file renamed onto the path", async () => {
		const w = setup();
		const remote = remoteOf(w.server.put("n.md", "same", w.folderId));
		w.vault.write("n.md", "same");
		const local = localOf(w.vault, "n.md");
		const x = synced(w, "x.md", "other");
		const executor = w.executor();
		replaceByRename(w, "n.md", "x.md");
		const result = await executor.execute([{ type: "adopt", path: "n.md", local, remote }], noProgress);
		expect(result.deferred).toBe(1);
		expect(w.state.get("n.md")?.id).toBe(x.remote.id);
	});

	it("a download into a path taken by a renamed file is deferred: nothing is overwritten or recorded", async () => {
		const w = setup();
		const n = synced(w, "n.md", "v1");
		const local = localOf(w.vault, "n.md");
		w.server.updateFileNow(n.remote.id, bytes("v2 from elsewhere"));
		const remote = remoteOf(w.server.items.get(n.remote.id) ?? w.server.put("unused", "", w.folderId));
		const x = synced(w, "x.md", "other");
		const executor = w.executor();
		replaceByRename(w, "n.md", "x.md");
		const result = await executor.execute([{ type: "download", path: "n.md", remote, local }], noProgress);
		expect(result.deferred).toBe(1);
		expect(w.server.calls.get("download")).toBeUndefined();
		expect(w.vault.read("n.md")).toBe("other");
		expect(w.state.get("n.md")?.id).toBe(x.remote.id);
	});

	it("a new file whose path another file took while the create was out goes to the Drive trash", async () => {
		const w = setup();
		w.vault.write("new.md", "hello");
		const local = localOf(w.vault, "new.md");
		const x = synced(w, "x.md", "other");
		const executor = w.executor({ takeId: idsFrom("id-new") });
		after(w, "createFile", () => replaceByRename(w, "new.md", "x.md"));
		const result = await executor.execute([{ type: "upload-new", path: "new.md", local }], noProgress);
		expect(result.deferred).toBe(1);
		expect(w.server.items.get("id-new")?.trashed).toBe(true);
		expect(w.state.get("new.md")?.id).toBe(x.remote.id);
		expect(w.state.pendingCreates()).toEqual([]);
	});

	it("a replacement planned against the old entry (baseId) is still recorded over it", async () => {
		const w = setup();
		w.state.set("n.md", { id: "id-old", hash: md5("x"), size: 1, mtime: 1, remoteName: "n.md" });
		const remote = remoteOf(w.server.put("n.md", "new content", w.folderId));
		const result = await w.run([{ type: "download", path: "n.md", remote, baseId: "id-old" }]);
		expect(result.counts.download).toBe(1);
		expect(w.state.get("n.md")?.id).toBe(remote.id);
	});
});

// ------------------------------------------------------------------ Drive ids without parents

describe("Executor: a file without parents is not in the vault folder (adv-core#3)", () => {
	it("a local deletion goes ahead when the remote file was orphaned", async () => {
		const w = setup();
		const { local, remote } = synced(w, "n.md", "text");
		const item = w.server.items.get(remote.id);
		if (item) item.parents = [];
		const result = await w.run([{ type: "delete-local", path: "n.md", local, id: remote.id }]);
		expect(result.counts["delete-local"]).toBe(1);
		expect(w.vault.has("n.md")).toBe(false);
	});
});

// ------------------------------------------------------------------ memory (adv-quality#5)

describe("LargeFileGate: at most one large file in memory (adv-quality#5)", () => {
	it("admits one large task at a time; small ones pass", async () => {
		const gate = new LargeFileGate();
		const started: string[] = [];
		let finishFirst: () => void = () => undefined;
		const first = gate.run(LARGE_FILE_BYTES + 1, () => {
			started.push("big 1");
			return new Promise<void>((resolve) => {
				finishFirst = resolve;
			});
		});
		const second = gate.run(LARGE_FILE_BYTES + 1, () => {
			started.push("big 2");
			return Promise.resolve();
		});
		const small = gate.run(LARGE_FILE_BYTES, () => {
			started.push("small");
			return Promise.resolve();
		});
		await small;
		await flush();
		expect(started.sort()).toEqual(["big 1", "small"]);
		finishFirst();
		await Promise.all([first, second]);
		expect(started).toContain("big 2");
	});

	it("a failing task releases the gate", async () => {
		const gate = new LargeFileGate();
		await expect(gate.run(LARGE_FILE_BYTES + 1, () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
		await expect(gate.run(LARGE_FILE_BYTES + 1, () => Promise.resolve(7))).resolves.toBe(7);
	});

	it("the executor transfers large files one at a time, small ones side by side", async () => {
		for (const size of [LARGE_FILE_BYTES + 1, 100]) {
			const w = setup();
			let inFlight = 0;
			let most = 0;
			const download = w.server.download.bind(w.server);
			wrapDrive(w, {
				download: async (id: string): Promise<ArrayBuffer> => {
					most = Math.max(most, ++inFlight);
					await flush();
					inFlight--;
					return download(id);
				},
			});
			// Only the size the plan reports matters to the gate.
			const actions = ["a.md", "b.md", "c.md"].map(
				(name): Action => ({ type: "download", path: name, remote: { ...remoteOf(w.server.put(name, name, w.folderId)), size } }),
			);
			const result = await w.run(actions, { concurrency: 4 });
			expect(result.counts.download).toBe(3);
			expect(most).toBe(size > LARGE_FILE_BYTES ? 1 : 3);
		}
	});
});

// ------------------------------------------------------------------ remote rules (legacy-dead-code#9)

describe("Drive file rules shared by the sync (remote.ts)", () => {
	const file = (extra: Partial<DriveFile>): DriveFile => ({ id: "f", name: "n.md", ...extra });

	it("isLiveIn: only a live file directly inside the folder", () => {
		expect(isLiveIn(null, "V")).toBe(false);
		expect(isLiveIn(file({ parents: ["V"] }), "V")).toBe(true);
		expect(isLiveIn(file({ parents: ["W", "V"] }), "V")).toBe(true);
		expect(isLiveIn(file({ parents: ["V"], trashed: true }), "V")).toBe(false);
		expect(isLiveIn(file({ parents: ["W"] }), "V")).toBe(false);
		expect(isLiveIn(file({ parents: [] }), "V")).toBe(false);
		expect(isLiveIn(file({}), "V")).toBe(false);
	});

	it("md5Of: lowercase; an empty file without a checksum has the MD5 of no bytes; otherwise unknown", () => {
		expect(md5Of(file({ md5Checksum: "ABCDEF", size: "3" }))).toBe("abcdef");
		expect(md5Of(file({ size: "0" }))).toBe(EMPTY_MD5);
		expect(md5Of(file({ size: "3" }))).toBeNull();
		expect(md5Of(file({}))).toBeNull();
	});

	it("driveTime: RFC 3339 to ms since the epoch; 0 when missing or unreadable", () => {
		expect(driveTime("2026-01-02T03:04:05.678Z")).toBe(Date.UTC(2026, 0, 2, 3, 4, 5, 678));
		expect(driveTime(undefined)).toBe(0);
		expect(driveTime("not a time")).toBe(0);
	});

	describe("IdPool", () => {
		it("fetches a batch once for concurrent takers and hands out each id once", async () => {
			let calls = 0;
			let next = 0;
			const pool = new IdPool({
				generateIds: (count: number) => {
					calls++;
					return Promise.resolve(Array.from({ length: count }, () => `id${next++}`));
				},
			}, 3);
			const ids = await Promise.all([pool.take(), pool.take(), pool.take()]);
			expect(calls).toBe(1);
			expect(new Set(ids).size).toBe(3);
			await pool.take();
			expect(calls).toBe(2);
		});

		it("an answer without ids fails instead of asking forever", async () => {
			let calls = 0;
			const pool = new IdPool({
				generateIds: () => {
					calls++;
					return Promise.resolve(["", 7 as unknown as string]);
				},
			});
			await expect(pool.take()).rejects.toMatchObject({ kind: "server" });
			expect(calls).toBe(3);
		});

		it("a failed request fails its takers; the next take asks again", async () => {
			let fail = true;
			const pool = new IdPool({
				generateIds: () => (fail ? Promise.reject(new SyncError("network", "offline")) : Promise.resolve(["id1"])),
			});
			await expect(pool.take()).rejects.toMatchObject({ kind: "network" });
			fail = false;
			await expect(pool.take()).resolves.toBe("id1");
		});
	});
});

// ------------------------------------------------------------------ the scanner's hash cache (racy mtimes)

describe("LocalScanner: hash cache and racy mtimes", () => {
	/** A vault whose mtimes the test sets, like a file system with a coarse clock. */
	class CoarseVault implements VaultPort {
		readonly configDir = ".obsidian";
		readonly files = new Map<string, { data: Uint8Array; mtime: number }>();
		reads = 0;
		listFiles(): FileStat[] {
			return [...this.files].map(([path, f]) => ({ path, size: f.data.byteLength, mtime: f.mtime }));
		}
		stat(path: string): FileStat | null {
			const f = this.files.get(path);
			return f ? { path, size: f.data.byteLength, mtime: f.mtime } : null;
		}
		readBinary(path: string): Promise<ArrayBuffer> {
			this.reads++;
			const f = this.files.get(path);
			if (!f) return Promise.reject(new Error("missing"));
			return Promise.resolve(f.data.slice().buffer);
		}
		writeBinary(): Promise<FileStat> {
			return Promise.reject(new Error("unused"));
		}
		trash(): Promise<void> {
			return Promise.reject(new Error("unused"));
		}
		rename(): Promise<void> {
			return Promise.reject(new Error("unused"));
		}
		existsOnDisk(path: string): Promise<boolean> {
			return Promise.resolve(this.files.has(path));
		}
		pruneEmptyFolders(): Promise<void> {
			return Promise.resolve();
		}
	}

	const options = { isExcluded: () => false, maxFileSize: 1 << 20, needsHash: () => true };

	it("does not trust a hash remembered for a file modified moments ago: a same-size rewrite in the same mtime tick is seen", async () => {
		const clock = new Clock();
		const vault = new CoarseVault();
		const scanner = new LocalScanner(vault, new Logger("t", 100, clock.now), () => Promise.resolve(), clock.now);
		const tick = clock.now();
		vault.files.set("n.md", { data: encode("aaaa"), mtime: tick });
		// The sync just wrote "aaaa" (e.g. a download) and remembers its hash.
		scanner.remember("n.md", { path: "n.md", size: 4, mtime: tick }, md5("aaaa"));
		// Another app rewrites it within the same second: same size, same mtime.
		vault.files.set("n.md", { data: encode("bbbb"), mtime: tick });
		clock.advance(RACY_MS + 1);
		const scan = await scanner.scan(new Map(), options);
		expect(scan.files.get("n.md")?.hash).toBe(md5("bbbb"));
	});

	it("the same holds for hashes the scan itself computed moments after a change", async () => {
		const clock = new Clock();
		const vault = new CoarseVault();
		const scanner = new LocalScanner(vault, new Logger("t", 100, clock.now), () => Promise.resolve(), clock.now);
		const tick = clock.now();
		vault.files.set("n.md", { data: encode("aaaa"), mtime: tick });
		expect((await scanner.scan(new Map(), options)).files.get("n.md")?.hash).toBe(md5("aaaa"));
		vault.files.set("n.md", { data: encode("bbbb"), mtime: tick });
		clock.advance(RACY_MS + 1);
		expect((await scanner.scan(new Map(), options)).files.get("n.md")?.hash).toBe(md5("bbbb"));
	});

	it("still caches hashes of files that were already old when hashed (no re-read)", async () => {
		const clock = new Clock();
		const vault = new CoarseVault();
		const scanner = new LocalScanner(vault, new Logger("t", 100, clock.now), () => Promise.resolve(), clock.now);
		vault.files.set("n.md", { data: encode("aaaa"), mtime: clock.now() - RACY_MS - 1 });
		await scanner.scan(new Map(), options);
		await scanner.scan(new Map(), options);
		expect(vault.reads).toBe(1);
		const old = { path: "m.md", size: 4, mtime: clock.now() - RACY_MS - 1 };
		vault.files.set("m.md", { data: encode("cccc"), mtime: old.mtime });
		scanner.remember("m.md", old, md5("cccc"));
		const scan = await scanner.scan(new Map(), options);
		expect(vault.reads).toBe(1);
		expect(scan.files.get("m.md")?.hash).toBe(md5("cccc"));
	});

	it("a file written moments ago is left alone (not re-read every cycle) until its mtime can be trusted, then read once (adv-quality#4)", async () => {
		const clock = new Clock();
		const vault = new CoarseVault();
		const scanner = new LocalScanner(vault, new Logger("t", 100, clock.now), () => Promise.resolve(), clock.now);
		const tick = clock.now();
		vault.files.set("n.md", { data: encode("aaaa"), mtime: tick });
		// The sync just downloaded it.
		scanner.remember("n.md", { path: "n.md", size: 4, mtime: tick }, md5("aaaa"));
		for (let i = 0; i < 2; i++) {
			clock.advance(1000);
			const settling = await scanner.scan(new Map(), options);
			expect(settling.frozen.has("n.md")).toBe(true);
			expect(settling.files.has("n.md")).toBe(false);
			expect(settling.settling).toBe(1);
		}
		expect(vault.reads).toBe(0);
		clock.advance(RACY_MS - 2000);
		const settled = await scanner.scan(new Map(), options);
		expect(settled.files.get("n.md")?.hash).toBe(md5("aaaa"));
		expect(settled.settling).toBe(0);
		expect(vault.reads).toBe(1);
		await scanner.scan(new Map(), options);
		expect(vault.reads).toBe(1);
	});

	it("meanwhile an untracked file that nothing could match is listed without a hash, as usual", async () => {
		const clock = new Clock();
		const vault = new CoarseVault();
		const scanner = new LocalScanner(vault, new Logger("t", 100, clock.now), () => Promise.resolve(), clock.now);
		vault.files.set("n.md", { data: encode("aaaa"), mtime: clock.now() });
		scanner.remember("n.md", { path: "n.md", size: 4, mtime: clock.now() }, md5("aaaa"));
		const scan = await scanner.scan(new Map(), { ...options, needsHash: () => false });
		expect(scan.files.get("n.md")).toMatchObject({ hash: null });
		expect(scan.frozen.size).toBe(0);
		expect(scan.settling).toBe(0);
	});

	it("large files are hashed one at a time", async () => {
		const clock = new Clock();
		const vault = new CoarseVault();
		let reading = 0;
		let most = 0;
		const read = vault.readBinary.bind(vault);
		vault.readBinary = async (path: string): Promise<ArrayBuffer> => {
			most = Math.max(most, ++reading);
			await flush();
			reading--;
			return read(path);
		};
		const scanner = new LocalScanner(vault, new Logger("t", 100, clock.now), () => Promise.resolve(), clock.now);
		const big = new Uint8Array(LARGE_FILE_BYTES + 1);
		for (const name of ["a.bin", "b.bin", "c.bin"]) vault.files.set(name, { data: big, mtime: clock.now() - RACY_MS });
		const scan = await scanner.scan(new Map(), { ...options, maxFileSize: 2 * LARGE_FILE_BYTES });
		expect(scan.files.size).toBe(3);
		expect(most).toBe(1);
	});
});
