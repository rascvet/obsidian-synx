import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveClient } from "../src/drive/DriveClient";
import { SyncError } from "../src/net/errors";
import { isConflictCopy } from "../src/sync/conflict";
import { CONFIRM_LISTING_MS } from "../src/sync/RemoteIndex";
import { LOCK_MAX_MS, LockRegistry, ROOT_FOLDER_NAME, SyncEngine, type CycleResult } from "../src/sync/SyncEngine";
import { md5Hex } from "../src/util/md5";
import { Clock } from "./fakes/Clock";
import { Device, isActive, quiesce, type DeviceOptions } from "./fakes/Device";
import { FakeDrive, type DriveMethod } from "./fakes/FakeDrive";

// ------------------------------------------------------------------ harness

type Extra = Partial<Omit<DeviceOptions, "name" | "server" | "clock">>;

interface World {
	clock: Clock;
	server: FakeDrive;
	A: Device;
	B: Device;
}

/** Two devices on one Drive; A creates the remote vault folder, B has to discover it. */
async function setup(options: { a?: Extra; b?: Extra } = {}): Promise<World> {
	const clock = new Clock();
	const server = new FakeDrive(clock);
	const A = await Device.create({ name: "A", server, clock, ...options.a });
	const B = await Device.create({ name: "B", server, clock, ...options.b });
	await A.setupRemote();
	return { clock, server, A, B };
}

async function syncAll(...devices: Device[]): Promise<void> {
	for (const device of devices) await device.sync();
}

const sorted = (files: ReadonlyMap<string, string>): Record<string, string> =>
	Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Every device holds exactly the live files of the Drive vault folder, byte for byte; no duplicate names. */
function expectConverged(server: FakeDrive, ...devices: Device[]): void {
	const folder = server.vaultFolderId();
	expect(folder).toBeDefined();
	const names = server.filesIn(folder ?? "").map((i) => i.name.toLowerCase());
	expect(new Set(names).size, `duplicate names on Drive: ${names.join(", ")}`).toBe(names.length);
	const drive = sorted(server.vaultFiles());
	for (const device of devices) expect(sorted(device.syncedFiles()), `device ${device.name}`).toEqual(drive);
}

const count = (results: readonly CycleResult[], type: keyof CycleResult["counts"]): number =>
	results.reduce((sum, r) => sum + (r.counts[type] ?? 0), 0);

const conflictCopies = (device: Device): string[] => device.vault.paths().filter((p) => isConflictCopy(p));
/** Full folder listings made so far (by any device). */
const listingCalls = (server: FakeDrive): number => server.calls.get("listFolder") ?? 0;
const syncTrash = (device: Device): string[] => device.vault.trashBin.filter((t) => t.by === "sync").map((t) => t.path);

function driveTrash(server: FakeDrive): string[] {
	const folder = server.vaultFolderId();
	return folder ? server.filesIn(folder, { trashed: true }).map((i) => i.name) : [];
}

function onlyId(server: FakeDrive, name: string): string {
	const items = server.byName(name);
	expect(items, `exactly one "${name}" on Drive`).toHaveLength(1);
	return items[0]?.id ?? "";
}

beforeEach(() => {
	// StateStore's save debounce must not fire on its own: cycles flush explicitly.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(console, "debug").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// ------------------------------------------------------------------ scenarios

describe("sync simulation: two devices, one Drive", () => {
	it("uploads the first device's vault, and a second device downloads it", async () => {
		const { server, A, B } = await setup();
		A.write("Welcome.md", "# Welcome\n");
		A.write("Notes/Idea.md", "An idea\r\nwith CRLF");
		A.write("Notes/Deep/Plan.md", "Plan ✓ — ünïcödé");
		A.write("empty.md", "");
		const png = new Uint8Array(256).map((_, i) => (i * 37) % 256);
		A.vault.writeBytes("Images/pic.png", png);
		A.engine.markLocalDirty();

		const up = await A.sync();
		expect(count(up, "upload-new")).toBe(5);
		const folder = server.vaultFolderId() ?? "";
		const pic = server.filesIn(folder).find((i) => i.name === "Images/pic.png");
		expect(pic?.md5).toBe(md5Hex(png));

		const down = await B.sync();
		expect(count(down, "download")).toBe(5);
		expectConverged(server, A, B);
		expect(B.vault.files().get("Images/pic.png")).toBe(A.vault.files().get("Images/pic.png"));
		expect(B.vault.syncOps.every((op) => op.op === "write" && op.created)).toBe(true);

		// Nothing left to do: quiet cycles change nothing and upload nothing.
		const uploads = server.uploads.length;
		await quiesce([A, B]);
		expect(server.uploads.length).toBe(uploads);
		expect((await A.sync()).every((r) => !isActive(r))).toBe(true);
	});

	it("propagates edits both ways and keeps the Drive file id", async () => {
		const { server, A, B } = await setup();
		A.write("note.md", "v1");
		await syncAll(A, B);
		const id = onlyId(server, "note.md");

		A.write("note.md", "v2 from A");
		await syncAll(A, B);
		expect(B.read("note.md")).toBe("v2 from A");

		B.write("note.md", "v3 from B");
		await syncAll(B, A);
		expect(A.read("note.md")).toBe("v3 from B");
		expect(onlyId(server, "note.md")).toBe(id);
		expect(conflictCopies(A)).toEqual([]);
		expectConverged(server, A, B);
	});

	it("propagates a deletion confirmed by a delete event; both copies end up in a trash", async () => {
		const { clock, server, A, B } = await setup();
		A.write("a.md", "doomed");
		A.write("b.md", "stays");
		await syncAll(A, B);

		A.remove("a.md");
		await A.sync();
		expect(server.byName("a.md")).toHaveLength(0);
		expect(driveTrash(server)).toEqual(["a.md"]);

		// B listed the folder moments ago, for the first time: it takes nothing for deleted
		// until a listing CONFIRM_LISTING_MS later has shown what search may have missed.
		const early = await B.sync();
		expect(B.vault.has("a.md")).toBe(true);
		expect(count(early, "delete-local")).toBe(0);
		clock.advance(CONFIRM_LISTING_MS);
		await B.sync();
		expect(B.vault.has("a.md")).toBe(false);
		expect(B.vault.trashBin).toContainEqual(expect.objectContaining({ path: "a.md", text: "doomed", by: "sync" }));
		expectConverged(server, A, B);
	});

	it("propagates a deletion without an event only after two scans at least 60 s apart", async () => {
		const { clock, server, A, B } = await setup();
		A.write("x.md", "x");
		A.write("y.md", "y");
		await syncAll(A, B);

		A.remove("x.md", { event: false });
		// No event: the periodic full local scan (every 10 min) notices the file is missing.
		clock.advance(11 * 60_000);
		const first = await A.sync();
		expect(first.some((r) => r.warnings.some((w) => w.type === "deletion-unconfirmed" && w.path === "x.md"))).toBe(true);
		expect(server.byName("x.md")).toHaveLength(1);

		clock.advance(30_000);
		await A.sync();
		expect(server.byName("x.md"), "30 s is not enough").toHaveLength(1);

		clock.advance(31_000);
		const confirmed = await A.sync();
		expect(count(confirmed, "delete-remote")).toBe(1);
		expect(server.byName("x.md")).toHaveLength(0);

		await B.sync();
		expect(B.vault.has("x.md")).toBe(false);
		expectConverged(server, A, B);
	});

	it("propagates renames both ways (file, folder, and a rename made while the plugin was off)", async () => {
		const { server, A, B } = await setup();
		A.write("old.md", "content");
		A.write("Folder/one.md", "1");
		A.write("Folder/two.md", "2");
		await syncAll(A, B);
		const id = onlyId(server, "old.md");
		const oneId = onlyId(server, "Folder/one.md");

		A.rename("old.md", "new.md");
		const renamed = await A.sync();
		expect(count(renamed, "rename-remote")).toBe(1);
		expect(onlyId(server, "new.md")).toBe(id);
		await B.sync();
		expect(B.vault.has("old.md")).toBe(false);
		expect(B.read("new.md")).toBe("content");

		B.rename("new.md", "Sub/renamed.md");
		await syncAll(B, A);
		expect(A.read("Sub/renamed.md")).toBe("content");
		expect(onlyId(server, "Sub/renamed.md")).toBe(id);

		A.renameFolder("Folder", "Archive");
		await syncAll(A, B);
		expect(B.read("Archive/one.md")).toBe("1");
		expect(B.read("Archive/two.md")).toBe("2");
		expect(onlyId(server, "Archive/one.md")).toBe(oneId);

		// Renamed outside Obsidian while the plugin was not running: found by content.
		B.rename("Archive/one.md", "one-moved.md", { event: false });
		await B.state.flush();
		await B.restart();
		const uploads = server.uploads.length;
		await syncAll(B, A);
		expect(onlyId(server, "one-moved.md")).toBe(oneId);
		expect(server.uploads.length, "a rename is not a re-upload").toBe(uploads);
		expect(A.read("one-moved.md")).toBe("1");

		expect(driveTrash(server)).toEqual([]);
		expect([...syncTrash(A), ...syncTrash(B)]).toEqual([]);
		expect(server.uploads.every((u) => u.method === "createFile")).toBe(true);
		expectConverged(server, A, B);
	});

	it("follows a rename made while the file was being uploaded (one Drive file, one base entry)", async () => {
		const { server, A, B } = await setup();
		A.write("Untitled.md", "draft");
		let renamed = false;
		A.drive.faults.onCall = (method, phase) => {
			if (!renamed && method === "createFile" && phase === "before") {
				renamed = true;
				A.rename("Untitled.md", "Real title.md");
			}
		};
		await A.sync();
		A.drive.faults.onCall = null;
		await quiesce([A, B]);

		expect(renamed).toBe(true);
		expect(sorted(server.vaultFiles())).toEqual({ "Real title.md": "draft" });
		expect([...A.state.snapshot().keys()]).toEqual(["Real title.md"]);
		expectConverged(server, A, B);
	});

	it("turns concurrent edits into exactly one conflict copy and keeps both versions", async () => {
		const { server, A, B } = await setup();
		A.write("c.md", "base");
		await syncAll(A, B);

		A.write("c.md", "edited on A");
		B.write("c.md", "edited on B");
		await A.sync();
		const onB = await B.sync();
		expect(onB.flatMap((r) => r.conflicts)).toHaveLength(1);
		await quiesce([A, B]);

		const copies = conflictCopies(A);
		expect(copies).toHaveLength(1);
		expect(conflictCopies(B)).toEqual(copies);
		// The Drive version (A's, uploaded first) stays in place; B's version lives on as the copy.
		expect(A.read("c.md")).toBe("edited on A");
		expect(B.read("c.md")).toBe("edited on A");
		expect(A.read(copies[0] ?? "")).toBe("edited on B");
		expectConverged(server, A, B);

		// More cycles never add copies.
		await quiesce([A, B]);
		expect(conflictCopies(A)).toEqual(copies);
		expect(server.vaultFiles().size).toBe(2);
	});

	it("lets an edit win over a deletion on the other device (deletion synced first)", async () => {
		const { server, A, B } = await setup();
		A.write("e.md", "v1");
		await syncAll(A, B);

		B.remove("e.md");
		await B.sync();
		expect(server.byName("e.md")).toHaveLength(0);

		A.write("e.md", "v2 edited on A");
		await A.sync();
		await B.sync();
		expect(B.read("e.md")).toBe("v2 edited on A");
		expect(A.read("e.md")).toBe("v2 edited on A");
		expect(syncTrash(A)).toEqual([]);
		expectConverged(server, A, B);
	});

	it("lets an edit win over a deletion on the other device (edit synced first)", async () => {
		const { server, A, B } = await setup();
		A.write("e.md", "v1");
		await syncAll(A, B);

		B.remove("e.md");
		A.write("e.md", "v2 edited on A");
		await A.sync();
		await B.sync();
		expect(B.read("e.md")).toBe("v2 edited on A");
		expect(driveTrash(server)).toEqual([]);
		expectConverged(server, A, B);
	});

	it("survives an offline period (also one starting mid-cycle) and converges after recovery", async () => {
		const { clock, server, A, B } = await setup();
		A.write("a.md", "1");
		A.write("b.md", "2");
		A.write("c.md", "3");
		await syncAll(A, B);

		A.drive.faults.offline = true;
		A.write("a.md", "1 edited offline");
		A.write("offline.md", "made offline");
		A.remove("c.md");
		const opsBefore = A.vault.syncOps.length;
		for (let i = 0; i < 3; i++) {
			const attempt = await A.trySync();
			expect(attempt.error?.kind).toBe("network");
			clock.advance(5 * 60_000);
		}
		expect(A.vault.syncOps.length, "the sync does not touch the vault while offline").toBe(opsBefore);

		B.write("b.md", "2 edited on B");
		B.write("from-b.md", "b");
		await B.sync();

		// Back online, but the connection drops again right after the first upload.
		A.drive.faults.offline = false;
		A.drive.faults.onCall = (method, phase) => {
			if (method === "createFile" && phase === "after") A.drive.faults.offline = true;
		};
		expect((await A.trySync()).error?.kind).toBe("network");
		A.drive.faults.onCall = null;
		A.drive.faults.offline = false;

		await quiesce([A, B]);
		expect(sorted(A.syncedFiles())).toEqual({
			"a.md": "1 edited offline",
			"b.md": "2 edited on B",
			"from-b.md": "b",
			"offline.md": "made offline",
		});
		expect(server.byName("offline.md")).toHaveLength(1);
		expectConverged(server, A, B);
	});

	it("restoring a held delete-remote of a merged duplicate forgets the base entry under the id base recorded", async () => {
		const { server, A, B } = await setup();
		A.write("a.md", "a");
		await syncAll(A, B);
		const id = onlyId(server, "a.md");
		const listed = A.remote.snapshot().get(id);
		if (!listed || listed.md5 === null) throw new Error("a.md is not in A's remote index");
		// The planner's delete-remote of the keeper the entry was merged into this cycle (baseId).
		A.engine.restoreDeletions([{ type: "delete-remote", path: "a.md", remote: { ...listed, md5: listed.md5, id: "keeper" }, baseId: id }]);
		expect(A.state.get("a.md"), "the entry is gone, so the file comes back as on any restore").toBeUndefined();
	});

	it("holds mass deletions for review; restore brings the files back, approve deletes them", async () => {
		const { clock, server, A, B } = await setup();
		const paths = Array.from({ length: 30 }, (_, i) => `n/${String(i).padStart(2, "0")}.md`);
		for (const path of paths) A.write(path, `note ${path}`);
		await syncAll(A, B);
		const doomed = paths.slice(0, 12);

		for (const path of doomed) A.remove(path);
		const [held] = await A.sync({ maxCycles: 1 });
		expect(held?.holdReason).toBe("mass-deletion");
		expect(held?.heldDeletions).toHaveLength(12);
		expect(server.vaultFiles().size).toBe(30);

		// Restore: the files come back from Drive.
		A.engine.restoreDeletions(held?.heldDeletions ?? []);
		await A.sync();
		for (const path of doomed) expect(A.read(path)).toBe(`note ${path}`);
		expect(server.vaultFiles().size).toBe(30);

		// Delete again and approve.
		for (const path of doomed) A.remove(path);
		const [again] = await A.sync({ maxCycles: 1 });
		expect(again?.heldDeletions).toHaveLength(12);
		A.engine.approveDeletions(again?.heldDeletions ?? []);
		const approved = await A.sync();
		expect(count(approved, "delete-remote")).toBe(12);
		expect(server.vaultFiles().size).toBe(18);

		// B holds the incoming deletions too until they are approved there. (B's index is
		// still from its first listing: it lists once more, a little later, before acting
		// on remote deletions.)
		clock.advance(CONFIRM_LISTING_MS);
		const onB = (await B.sync()).find((r) => r.holdReason !== null);
		expect(onB?.holdReason).toBe("mass-deletion");
		expect(B.syncedFiles().size).toBe(30);
		B.engine.approveDeletions(onB?.heldDeletions ?? []);
		await B.sync();
		expect(B.syncedFiles().size).toBe(18);
		expect(syncTrash(B).sort()).toEqual(doomed);
		expectConverged(server, A, B);
	});

	it("a periodic listing that misses a known file keeps it (checked by id), nothing is deleted", async () => {
		const { server, A, B } = await setup();
		for (const name of ["keep.md", "k1.md", "k2.md", "k3.md", "k4.md"]) A.write(name, `content of ${name}`);
		await syncAll(A, B);

		server.hideFromListing(onlyId(server, "keep.md"), 3);
		// The periodic safety listing runs while search lags behind.
		B.remote.requestFullScan();
		B.engine.markLocalDirty();
		const listings = listingCalls(server);
		const results = await B.sync();
		expect(listingCalls(server)).toBeGreaterThan(listings);
		expect(B.remote.snapshot().has(onlyId(server, "keep.md")), "the index keeps the file the listing missed").toBe(true);
		expect(count(results, "delete-local")).toBe(0);
		expect(B.read("keep.md")).toBe("content of keep.md");
		expect(B.vault.trashBin).toEqual([]);
		await quiesce([A, B]);
		expect(syncTrash(B)).toEqual([]);
		expectConverged(server, A, B);
	});

	it("never deletes a local file because a remote listing was truncated (one file missing, fresh index)", async () => {
		const { clock, server, A, B } = await setup();
		for (const name of ["keep.md", "k1.md", "k2.md", "k3.md", "k4.md"]) A.write(name, `content of ${name}`);
		await syncAll(A, B);

		// B restarts: its first listing has nothing to be checked against, and search lags
		// (here far longer than it does in practice).
		server.hideFromListing(onlyId(server, "keep.md"), 3);
		await B.state.flush();
		await B.restart();
		const results = await B.sync();
		expect(count(results, "delete-local")).toBe(0);
		expect(B.read("keep.md")).toBe("content of keep.md");
		const log = (): string[] => B.logger.getEntries().map((e) => e.message);
		// The engine waits for a listing that search has caught up with…
		expect(log().some((m) => m.startsWith("Deferring 1 local deletions"))).toBe(true);
		expect(B.remote.confirmed).toBe(false);
		// …and when that one misses the file too, the planner proposes the deletion and the
		// executor's lookup by id stops it.
		clock.advance(CONFIRM_LISTING_MS);
		const listings = listingCalls(server);
		const later = await B.sync();
		expect(listingCalls(server)).toBeGreaterThan(listings);
		expect(B.remote.confirmed).toBe(true);
		expect(count(later, "delete-local")).toBe(0);
		expect(B.read("keep.md")).toBe("content of keep.md");
		expect(B.vault.trashBin).toEqual([]);
		expect(log().some((m) => m.startsWith("Deferred delete-local keep.md"))).toBe(true);
		await quiesce([A, B]);
		expect(syncTrash(B)).toEqual([]);
		expectConverged(server, A, B);
	});

	it("never deletes local files because a remote listing was truncated (most files missing)", async () => {
		const { clock, server, A, B } = await setup();
		const names = Array.from({ length: 25 }, (_, i) => `f${i}.md`);
		for (const name of names) A.write(name, `content ${name}`);
		await syncAll(A, B);

		// Two listings in a row miss most files (far longer than search lags in practice).
		for (const name of names.slice(0, 20)) server.hideFromListing(onlyId(server, name), 2);
		await B.state.flush();
		await B.restart();
		expect(count(await B.sync(), "delete-local")).toBe(0);
		clock.advance(CONFIRM_LISTING_MS);
		const results = await B.sync();
		const held = results.find((r) => r.holdReason !== null);
		expect(held?.holdReason).toBe("incomplete-snapshot");
		expect(held?.heldDeletions).toHaveLength(20);
		expect(B.syncedFiles().size).toBe(25);

		// Even an approval cannot delete them: each deletion is confirmed by id first.
		B.engine.approveDeletions(held?.heldDeletions ?? []);
		await B.sync();
		expect(B.syncedFiles().size).toBe(25);
		expect(B.logger.getEntries().filter((e) => e.message.startsWith("Deferred delete-local"))).toHaveLength(20);
		await quiesce([A, B]);
		expect(syncTrash(B)).toEqual([]);
		expect(server.vaultFiles().size).toBe(25);
		expectConverged(server, A, B);
	});

	it("holds deletions in a small vault when most of it vanished (I4 has no size minimum)", async () => {
		const { clock, server, A, B } = await setup();
		for (const name of ["a.md", "b.md", "c.md", "d.md", "e.md"]) A.write(name, name);
		await syncAll(A, B);

		// The files vanish without events (unmounted storage, evicted by a cloud provider).
		for (const name of ["a.md", "b.md", "c.md", "d.md"]) A.remove(name, { event: false });
		clock.advance(11 * 60_000);
		await A.sync();
		clock.advance(61_000);
		const results = await A.sync();
		const held = results.find((r) => r.holdReason !== null);
		expect(held?.holdReason).toBe("incomplete-snapshot");
		expect(held?.heldDeletions).toHaveLength(4);
		expect(server.vaultFiles().size).toBe(5);
		await B.sync();
		expect(B.syncedFiles().size).toBe(5);
	});

	it("does not hold deletions because tracked files are excluded now (they are still there)", async () => {
		const { server, A, B } = await setup();
		for (const name of ["one.md", "two.md"]) A.write(name, name);
		for (let i = 0; i < 6; i++) A.vault.writeBytes(`img/${i}.png`, new Uint8Array([i, 1, 2]));
		A.engine.markLocalDirty();
		await syncAll(A, B);
		// Attachments switched off on A: six of eight tracked files are excluded but present.
		const excludeImages = (path: string): boolean => path.endsWith(".png");
		const isExcluded = A.config.isExcluded;
		A.config.isExcluded = (path) => isExcluded(path) || excludeImages(path);
		A.remove("one.md");
		A.engine.markLocalDirty();
		const results = await A.sync();
		expect(results.every((r) => r.holdReason === null)).toBe(true);
		expect(count(results, "delete-remote")).toBe(1);
		expect(server.byName("one.md")).toHaveLength(0);
		expect(server.byName("img/0.png")).toHaveLength(1);
	});

	/**
	 * A's create succeeds on the server but the response is lost. A restarts while
	 * search does not list the new file yet, so A uploads the note a second time:
	 * two "Daily.md" on Drive. Returns the id of the first (earliest) one.
	 */
	/**
	 * A create whose response was lost, and then the device crashed before it
	 * saved the record of that create (so it cannot look the file up by id):
	 * the next cycle uploads the note again, leaving a same-name duplicate.
	 */
	async function lostCreate(world: World, text: string, editAfterRestart?: string): Promise<string> {
		const { server, A, B } = world;
		await B.sync();
		A.write("Daily.md", text);
		const before = A.storage.snapshot();
		A.drive.faults.dropNext("createFile");
		expect((await A.trySync()).error?.kind).toBe("network");
		const first = onlyId(server, "Daily.md");
		server.hideFromListing(first, 1);
		A.storage.restore(before);
		await A.restart();
		if (editAfterRestart !== undefined) A.write("Daily.md", editAfterRestart);
		await A.sync();
		expect(server.byName("Daily.md")).toHaveLength(2);
		return first;
	}

	it("resolves a duplicate left by a lost create response the same way on both devices (same content)", async () => {
		const world = await setup();
		const { clock, server, A, B } = world;
		const first = await lostCreate(world, "today");

		await syncAll(B, A);
		// A sees the first copy only once it lists the folder again (search lag; see the tests below).
		clock.advance(31 * 60_000);
		await quiesce([A, B]);
		expect(onlyId(server, "Daily.md")).toBe(first);
		expect(A.read("Daily.md")).toBe("today");
		expect(B.read("Daily.md")).toBe("today");
		expect(conflictCopies(A)).toEqual([]);
		// Only the redundant copy went to Drive's trash.
		expect(driveTrash(server)).toEqual(["Daily.md"]);
		expectConverged(server, A, B);
	});

	it("resolves a duplicate left by a lost create response the same way on both devices (different content)", async () => {
		const world = await setup();
		const { clock, server, A, B } = world;
		const first = await lostCreate(world, "first version", "second version");

		await syncAll(B, A);
		clock.advance(31 * 60_000);
		await quiesce([A, B]);
		// Deterministic: the earliest-created file keeps the name, the other gets "(conflict <id>)".
		expect(onlyId(server, "Daily.md")).toBe(first);
		for (const device of [A, B]) {
			const files = sorted(device.syncedFiles());
			expect(Object.values(files).sort()).toEqual(["first version", "second version"]);
			expect(files["Daily.md"]).toBe("first version");
		}
		expect(driveTrash(server)).toEqual([]);
		expectConverged(server, A, B);
	});

	// Was a bug: after a full listing that missed a just-created file (search lag), the
	// RemoteIndex never learned about it until the next full listing (≤ 30 min): the change
	// feed starts from a token taken after the file was created. When B then trashed A's
	// duplicate (A5, same content), A took the trashed id for a remote deletion and moved its
	// note to the trash. Now an index whose listing was not cross-checked yet waits for a
	// listing that search has caught up with before any local deletion, finds the keeper
	// in it and rebinds to it.
	it("keeps the note on A while B resolves the duplicate A is bound to (no transient local deletion)", async () => {
		const world = await setup();
		const { clock, server, A, B } = world;
		const first = await lostCreate(world, "today");

		await B.sync();
		const onA = await A.sync();
		expect(count(onA, "delete-local")).toBe(0);
		expect(A.read("Daily.md")).toBe("today");
		clock.advance(CONFIRM_LISTING_MS);
		const later = await A.sync();
		expect(count(later, "delete-local")).toBe(0);
		expect(A.state.get("Daily.md")?.id, "rebound to the keeper").toBe(first);
		await quiesce([A, B]);
		expect(syncTrash(A)).toEqual([]);
		expect(A.read("Daily.md")).toBe("today");
		expectConverged(server, A, B);
	});

	it("a restarted device sees a file its first listing missed within a poll or two (no 30-minute gap)", async () => {
		const { clock, server, A, B } = await setup();
		A.write("a.md", "a");
		await syncAll(A, B);
		A.write("late.md", "created just before B restarts");
		await A.sync();
		server.hideFromListing(onlyId(server, "late.md"), 1);
		await B.state.flush();
		await B.restart();
		await B.sync();
		expect(B.read("late.md"), "the first listing missed it").toBeNull();
		clock.advance(30_000);
		await B.sync();
		expect(B.read("late.md")).toBe("created just before B restarts");
	});

	it("a periodic listing replays from the previous token: a file it missed is not dropped", async () => {
		const { clock, server, A, B } = await setup();
		A.write("a.md", "a");
		await syncAll(A, B);
		B.write("new.md", "from B");
		await B.sync();
		// A's 30-minute listing runs right after B's upload, before search shows it.
		server.hideFromListing(onlyId(server, "new.md"), 1);
		clock.advance(31 * 60_000);
		const listings = listingCalls(server);
		await A.sync();
		expect(listingCalls(server)).toBeGreaterThan(listings);
		expect(A.read("new.md")).toBe("from B");
	});

	// Was a bug: a base entry with a pending local rename, bound to a duplicate that another
	// device trashed (A5, same content), was not rebound to the keeper: the planner only looked
	// for a replacement under the local path, not under the pending remote name. The renamed
	// note went to the trash and the keeper came back under the old name. Now the rename is
	// applied to the keeper (rename-remote + adopt) while the local file exists.
	it("keeps a local rename when another device resolves the duplicate the file was bound to", async () => {
		const { server, A, B } = await setup();
		await syncAll(A, B);
		B.write("n.md", "x");
		// A crash right after the lost create answer loses the pending-create record too
		// (with it, the next cycle would find the file by its id and never duplicate it).
		const before = B.storage.snapshot();
		B.drive.faults.dropNext("createFile");
		expect((await B.trySync()).error?.kind).toBe("network");
		server.hideFromListing(onlyId(server, "n.md"), 1);
		B.storage.restore(before);
		await B.restart();
		await B.sync();
		expect(server.byName("n.md"), "uploaded a second time").toHaveLength(2);

		B.rename("n.md", "renamed.md");
		// A trashes B's copy, the later one, in favour of the first.
		await A.sync();
		// B lists the folder afresh (restart, or the 30-minute listing) and sees the keeper.
		await B.state.flush();
		await B.restart();
		await quiesce([A, B]);
		expect(syncTrash(B)).toEqual([]);
		expect(B.read("renamed.md")).toBe("x");
		expectConverged(server, A, B);
	});

	// Was a bug: when an edit made elsewhere revived a file that was renamed and then deleted
	// here, the download went to the local name but left the remote rename pending (base
	// remoteName ≠ path) without asking for a follow-up; the idle fast path then kept Drive on
	// the old name until the 10-minute local rescan. Any cycle that executed actions now asks
	// for a follow-up.
	it("pushes a pending local rename right after the download that revived the file", async () => {
		const { clock, server, A, B } = await setup();
		A.write("a.md", "v1");
		await syncAll(A, B);

		A.rename("a.md", "renamed.md");
		A.remove("renamed.md");
		B.write("a.md", "v2 from B");
		await B.sync();
		await A.sync();
		expect(A.read("renamed.md"), "the edit wins over the deletion").toBe("v2 from B");

		// Two poll intervals later, everything should agree.
		for (let i = 0; i < 2; i++) {
			clock.advance(30_000);
			await syncAll(A, B);
		}
		expectConverged(server, A, B);
	});

	// Was a bug (same family as above): a remote file whose path is vacated in the same cycle
	// was left for "next cycle" (planner pass 3) without a follow-up, so it arrived only with
	// the 10-minute local rescan.
	it("downloads a file that takes over a path vacated in the same cycle within two poll intervals", async () => {
		const { clock, server, A, B } = await setup();
		A.write("n.md", "one");
		await syncAll(A, B);

		A.rename("n.md", "moved.md");
		A.write("n.md", "two");
		await A.sync();
		B.remove("n.md");
		await B.sync();
		expect(B.read("moved.md"), "deleted here, renamed there: kept under the new name").toBe("one");

		for (let i = 0; i < 2; i++) {
			clock.advance(30_000);
			await syncAll(A, B);
		}
		expect(B.read("n.md")).toBe("two");
		expectConverged(server, A, B);
	});

	it("never writes files with unsafe names from Drive", async () => {
		const { server, A, B } = await setup();
		await A.sync();
		const folder = server.vaultFolderId() ?? "";
		const unsafe = [
			".obsidian/plugins/evil/main.js",
			".obsidian/app.json",
			"../escape.md",
			"notes/../../up.md",
			"notes\\..\\..\\up2.md",
			"/abs.md",
			"C:/win.md",
			".hidden.md",
			"a/.git/config",
			"",
		];
		for (const name of unsafe) server.put(name, `payload for ${name}`, folder);
		server.put("ok.md", "fine", folder);

		const results = [...(await A.sync()), ...(await B.sync())];
		const warned = new Set(results.flatMap((r) => r.warnings).filter((w) => w.type === "unsafe-remote-name").map((w) => w.name));
		expect([...warned].sort()).toEqual([...unsafe].sort());
		for (const device of [A, B]) {
			expect(device.vault.paths({ hidden: true })).toEqual(["ok.md"]);
			expect(device.forbiddenSyncOps()).toEqual([]);
		}
		// They stay on Drive untouched.
		expect(server.filesIn(folder)).toHaveLength(unsafe.length + 1);
		expect(driveTrash(server)).toEqual([]);
	});

	it("ignores another device's copied state (different installId): nothing is deleted", async () => {
		const { clock, server, A, B } = await setup();
		A.write("a.md", "a");
		A.write("b.md", "b");
		A.write("c.md", "c");
		await syncAll(A, B);

		// The vault was copied to C (e.g. by a file sync tool) with A's sync state, but c.md
		// did not make it; meanwhile B deletes b.md.
		const vault = A.vault.clone(clock);
		vault.delete("c.md");
		const C = await Device.create({ name: "C", server, clock, vault, storage: A.storage.clone() });
		B.remove("b.md");
		await B.sync();
		const trashedBefore = driveTrash(server);

		await C.sync();
		clock.advance(61_000);
		await C.sync();
		expect(C.logger.getEntries().some((e) => e.message.includes("recorded elsewhere"))).toBe(true);
		expect(syncTrash(C)).toEqual([]);
		expect(driveTrash(server)).toEqual(trashedBefore);
		expect(C.read("c.md")).toBe("c");
		expect(server.byName("c.md")).toHaveLength(1);
		// Safe first sync: C cannot know b.md was deleted, so it is kept (uploaded again).
		expect(C.read("b.md")).toBe("b");
		await quiesce([A, B, C]);
		expectConverged(server, A, B, C);
	});

	it("freezes a file over the size limit on both sides", async () => {
		const { clock, server, A, B } = await setup({ a: { maxFileSize: 100 }, b: { maxFileSize: 100 } });
		A.write("big.md", "small");
		await syncAll(A, B);

		// Grows past the limit locally: not uploaded, nothing deleted anywhere.
		A.write("big.md", "x".repeat(200));
		const [onA] = await A.sync();
		expect(onA?.tooLarge).toContain("big.md");
		expect(server.vaultFiles().get("big.md")).toBe("small");
		await B.sync();
		expect(B.read("big.md")).toBe("small");

		// Grows past the limit remotely (a device with a higher limit): not downloaded, not deleted.
		const D = await Device.create({ name: "D", server, clock, maxFileSize: 10_000 });
		await D.sync();
		D.write("big.md", "z".repeat(300));
		D.write("huge.md", "y".repeat(500));
		await D.sync();
		const [onB] = await B.sync();
		expect(onB?.tooLarge).toEqual(expect.arrayContaining(["big.md", "huge.md"]));
		expect(B.read("big.md")).toBe("small");
		expect(B.vault.has("huge.md")).toBe(false);
		await A.sync();
		expect(A.read("big.md")).toBe("x".repeat(200));
		expect(server.vaultFiles().get("big.md")).toBe("z".repeat(300));
		for (const device of [A, B, D]) expect(syncTrash(device)).toEqual([]);
		expect(driveTrash(server)).toEqual([]);
	});

	it("never touches excluded paths, on either side", async () => {
		const { server, A, B } = await setup({ a: { exclusions: ["Private", "*.tmp"] } });
		A.write("Private/secret.md", "secret");
		A.write("draft.tmp", "A's tmp");
		A.write("public.md", "pub");
		await A.sync();
		expect(sorted(server.vaultFiles())).toEqual({ "public.md": "pub" });

		// B does not exclude anything and syncs files that A excludes.
		await B.sync();
		B.write("Private/from-b.md", "b");
		B.write("draft.tmp", "B's tmp");
		await B.sync();
		await A.sync();
		expect(A.vault.has("Private/from-b.md")).toBe(false);
		expect(A.read("draft.tmp")).toBe("A's tmp");

		A.write("Private/secret.md", "secret v2");
		A.remove("draft.tmp");
		await A.sync();
		expect(server.vaultFiles().get("draft.tmp")).toBe("B's tmp");
		expect(server.byName("Private/secret.md")).toHaveLength(0);

		// Moved into an excluded folder: the remote file stays where it is.
		A.rename("public.md", "Private/public.md");
		await quiesce([A, B]);
		expect(server.vaultFiles().get("public.md")).toBe("pub");
		expect(B.read("public.md")).toBe("pub");
		expect(A.forbiddenSyncOps()).toEqual([]);
		expect(A.vault.syncOps).toEqual([]);
	});

	it("defers a download into a file that is being edited", async () => {
		let typing = false;
		const { server, A, B } = await setup({ b: { isHot: (path) => typing && path === "hot.md" } });
		A.write("hot.md", "v1");
		await syncAll(A, B);
		expect(B.read("hot.md")).toBe("v1");
		typing = true;
		A.write("hot.md", "v2");
		await A.sync();
		await B.sync();
		expect(B.read("hot.md")).toBe("v1");
		typing = false;
		await B.sync();
		expect(B.read("hot.md")).toBe("v2");
		expectConverged(server, A, B);
	});

	it("separates names that differ only in letter case (case-insensitive disk on B)", async () => {
		const { server, A, B } = await setup({ b: { caseInsensitive: true } });
		A.write("Note.md", "upper");
		A.write("note.md", "lower");
		await quiesce([A, B]);
		const names = [...server.vaultFiles().keys()].map((n) => n.toLowerCase());
		expect(new Set(names).size).toBe(2);
		expect(Object.values(sorted(B.syncedFiles())).sort()).toEqual(["lower", "upper"]);
		expectConverged(server, A, B);
	});

	it("delete a tracked note, then rename another onto its path: the deletion reaches Drive, nothing comes back", async () => {
		const { server, A, B } = await setup();
		A.write("Plan.md", "old plan");
		A.write("Plan v2.md", "new plan");
		await syncAll(A, B);
		const oldId = onlyId(server, "Plan.md");
		const newId = onlyId(server, "Plan v2.md");

		A.remove("Plan.md");
		A.rename("Plan v2.md", "Plan.md");
		await A.sync();
		expect(server.items.get(oldId)?.trashed).toBe(true);
		expect(onlyId(server, "Plan.md")).toBe(newId);
		expect(A.state.pendingDeletions().size).toBe(0);

		await quiesce([A, B]);
		for (const device of [A, B]) {
			expect(sorted(device.syncedFiles()), device.name).toEqual({ "Plan.md": "new plan" });
			expect(conflictCopies(device)).toEqual([]);
		}
		expect(B.vault.trashBin).toContainEqual(expect.objectContaining({ path: "Plan.md", text: "old plan", by: "sync" }));
		expectConverged(server, A, B);
	});

	it("a pending deletion held for review keeps the renamed file off its name; restore brings the old file back", async () => {
		const { server, A, B } = await setup();
		const paths = Array.from({ length: 30 }, (_, i) => `n${i}.md`);
		for (const path of paths) A.write(path, `note ${path}`);
		A.write("other.md", "other");
		await syncAll(A, B);
		const n0 = onlyId(server, "n0.md");

		// Twelve deletions at once: held, the pending one (n0, displaced by the rename) included.
		for (const path of paths.slice(0, 12)) A.remove(path);
		A.rename("other.md", "n0.md");
		const results = await A.sync();
		const held = results.find((r) => r.holdReason === "mass-deletion");
		expect(held?.heldDeletions.map((d) => d.type === "delete-remote" && d.remote.id)).toContain(n0);
		// The rename onto "n0.md" waits too: two Drive files with one name would revive n0.
		expect(server.items.get(n0)?.trashed).toBe(false);
		expect(server.byName("n0.md")).toHaveLength(1);
		expect(server.byName("other.md")).toHaveLength(1);

		A.engine.restoreDeletions(held?.heldDeletions ?? []);
		await quiesce([A, B]);
		expect(A.read("n0.md")).toBe("note n0.md");
		expect(Object.values(sorted(A.syncedFiles()))).toContain("other");
		expect(A.state.pendingDeletions().size).toBe(0);
		expectConverged(server, A, B);
	});

	it("a remote file over the size limit is frozen by id, also under a pending local rename", async () => {
		const { server, A, B } = await setup({ a: { maxFileSize: 100 } });
		A.write("P.md", "small");
		await syncAll(A, B);
		const id = onlyId(server, "P.md");
		// A renames P → Q (not synced yet); B grows the file beyond A's limit.
		A.rename("P.md", "Q.md");
		B.write("P.md", "x".repeat(300));
		await B.sync();
		const results = await A.sync();
		expect(results.flatMap((r) => r.tooLarge)).toContain("P.md");
		expect(A.read("Q.md"), "not downloaded under the renamed path").toBe("small");
		expect(server.items.get(id)?.name, "the frozen file is not renamed either").toBe("P.md");
		expect(syncTrash(A)).toEqual([]);
	});

	it("gives up on an abandoned request after a bound, and shows the wait meanwhile", async () => {
		const { clock, server, A, B } = await setup();
		A.write("n.md", "v1");
		await syncAll(A, B);
		const timeout = new SyncError("timeout", "updateFile: no response");
		// A hung connection: the abandoned request never settles.
		timeout.settled = new Promise<void>(() => undefined);
		A.drive.faults.failNext("updateFile", timeout);
		A.write("n.md", "v2");
		expect((await A.trySync()).error?.kind).toBe("timeout");
		expect(A.engine.problems()).toContainEqual(expect.objectContaining({ path: "n.md", message: expect.stringContaining("earlier request") as unknown }));

		clock.advance(60_000);
		await A.sync();
		expect(server.vaultFiles().get("n.md"), "locked while the request may still land").toBe("v1");
		clock.advance(LOCK_MAX_MS);
		await A.sync();
		expect(server.vaultFiles().get("n.md")).toBe("v2");
		expect(A.engine.problems()).toEqual([]);
	});

	it("asks for a follow-up after a cycle that did something, and not after one that did nothing", async () => {
		const { clock, A } = await setup();
		A.write("a.md", "a");
		// Not written within the last seconds (a racy mtime is re-checked once more).
		clock.advance(5_000);
		const [busy, quiet] = await A.sync();
		expect(busy?.counts["upload-new"]).toBe(1);
		expect(busy?.followUp).toBe(true);
		expect(quiet?.followUp).toBe(false);
		expect(Object.values(quiet?.counts ?? {}).every((n) => !n)).toBe(true);
	});

	it("stopRequested is set by requestStop and cleared when the next cycle starts", async () => {
		const { A } = await setup();
		expect(A.engine.stopRequested).toBe(false);
		A.engine.requestStop();
		expect(A.engine.stopRequested).toBe(true);
		await A.cycle();
		expect(A.engine.stopRequested).toBe(false);
	});

	it("recovers from a crash between an action and saving the state (no re-upload, no duplicate)", async () => {
		const { server, A, B } = await setup();
		await B.sync();
		A.write("one.md", "1");
		A.write("two.md", "2");
		const before = A.storage.snapshot();
		await A.sync();
		// The plugin died before the new base reached the disk.
		A.storage.restore(before);
		await A.restart();
		await A.sync();
		expect(server.uploads).toHaveLength(2);
		expect(server.vaultFiles().size).toBe(2);
		await quiesce([A, B]);
		expectConverged(server, A, B);
	});

	it("an edit arriving right after a download is fetched within seconds (the wait for a trustworthy mtime asks for a follow-up)", async () => {
		const { A, B } = await setup();
		A.write("n.md", "v1");
		await A.sync();
		await B.sync();
		A.write("n.md", "v2");
		await A.sync();
		const results = await B.sync();
		expect(B.read("n.md")).toBe("v2");
		expect(results.length, "a few follow-ups one second apart, not the next poll").toBeGreaterThan(1);
	});

	it("syncs empty files the same whether or not Drive reports their checksum", async () => {
		for (const omitEmptyMd5 of [true, false]) {
			const { server, A, B } = await setup();
			server.omitEmptyMd5 = omitEmptyMd5;
			A.write("empty.md", "");
			await syncAll(A, B);
			B.write("empty too.md", "");
			await quiesce([A, B]);
			expect(B.read("empty.md"), `omitEmptyMd5 = ${omitEmptyMd5}`).toBe("");
			expect(A.read("empty too.md"), `omitEmptyMd5 = ${omitEmptyMd5}`).toBe("");
			expect(server.uploads, "each uploaded once, never again").toHaveLength(2);
			expect(conflictCopies(A)).toEqual([]);
			expectConverged(server, A, B);
		}
	});

	it("logs a plan warning once while it stays the same, not on every cycle", async () => {
		const { clock, server, A } = await setup();
		server.put("../escape.md", "x", server.vaultFolderId() ?? "");
		await A.sync();
		clock.advance(5_000);
		A.write("other.md", "1");
		await A.sync();
		const lines = A.logger.format().split("\n").filter((line) => line.includes("Plan warning"));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("unsafe-remote-name");
	});
});

// ------------------------------------------------------------------ review 2: unknown outcomes, locks, pending deletions

/** Lets settled promises run their callbacks (a lock is released in a `then`). */
async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Two synced files; then A deletes Plan.md and renames "Plan v2.md" onto its path (a pending deletion by id). */
async function displacedDeletion(world: World): Promise<{ oldId: string; newId: string }> {
	const { server, A, B } = world;
	A.write("Plan.md", "old plan");
	A.write("Plan v2.md", "new plan");
	await syncAll(A, B);
	const oldId = onlyId(server, "Plan.md");
	const newId = onlyId(server, "Plan v2.md");
	A.remove("Plan.md");
	A.rename("Plan v2.md", "Plan.md");
	return { oldId, newId };
}

describe("creates whose outcome is unknown (CONCURRENCY-03)", () => {
	const creates = (server: FakeDrive): number => server.uploads.filter((u) => u.method === "createFile").length;

	it("a create whose answer was lost is found by its id: a rename made meanwhile renames it, never a second upload", async () => {
		const { server, A, B } = await setup();
		await B.sync();
		A.write("a.md", "text");
		A.drive.faults.dropNext("createFile");
		expect((await A.trySync()).error?.kind).toBe("network");
		const id = onlyId(server, "a.md");
		expect(A.state.pendingCreates()).toEqual([expect.objectContaining({ id, path: "a.md" })]);
		A.rename("a.md", "b.md");
		await quiesce([A, B]);
		expect(creates(server)).toBe(1);
		expect(onlyId(server, "b.md")).toBe(id);
		expect(A.state.pendingCreates()).toEqual([]);
		expectConverged(server, A, B);
	});

	it("a create whose answer was lost, of a note deleted meanwhile, goes to the Drive trash (also across a restart)", async () => {
		const { server, A, B } = await setup();
		await B.sync();
		A.write("a.md", "text");
		A.drive.faults.dropNext("createFile");
		expect((await A.trySync()).error?.kind).toBe("network");
		const id = onlyId(server, "a.md");
		A.remove("a.md");
		await A.state.flush();
		await A.restart();
		const results = await A.sync();
		expect(server.items.get(id)?.trashed, "trashed by the first cycle").toBe(true);
		expect(count(results, "download")).toBe(0);
		expect(A.read("a.md")).toBeNull();
		await quiesce([A, B]);
		expect(B.read("a.md")).toBeNull();
		expect(creates(server)).toBe(1);
		expectConverged(server, A, B);
	});

	it("a create that timed out but lands later is recorded once it lands; nothing is uploaded twice meanwhile", async () => {
		const { clock, server, A, B } = await setup();
		await B.sync();
		const stall = A.drive.faults.stallNext("createFile");
		A.write("a.md", "text");
		expect((await A.trySync()).error?.kind).toBe("timeout");
		clock.advance(60_000);
		await A.sync();
		expect(creates(server), "no second create while the first may still land").toBe(0);
		stall.land();
		await settle();
		await quiesce([A, B]);
		expect(creates(server)).toBe(1);
		expect(server.byName("a.md")).toHaveLength(1);
		expect(A.state.pendingCreates()).toEqual([]);
		expectConverged(server, A, B);
	});

	it("a damaged upload left on Drive is trashed by the next cycle and never downloaded (ERRORS-LOGGING-17)", async () => {
		const { server, A, B } = await setup();
		await syncAll(A, B);
		const damaged = server.put("n.md", "garbled bytes", server.vaultFolderId() ?? "");
		A.state.noteCleanup({ id: damaged.id, hash: damaged.md5 ?? null, name: "n.md" });
		await A.state.flush();
		await A.restart();
		const results = await A.sync();
		expect(server.items.get(damaged.id)?.trashed).toBe(true);
		expect(count(results, "download")).toBe(0);
		expect(A.read("n.md")).toBeNull();
		expect(A.state.cleanups()).toEqual([]);
		await quiesce([A, B]);
		expectConverged(server, A, B);
	});

	it("a damaged upload another device has made a version of its own since is no longer trashed", async () => {
		const { server, A, B } = await setup();
		await syncAll(A, B);
		const damaged = server.put("n.md", "garbled bytes", server.vaultFolderId() ?? "");
		A.state.noteCleanup({ id: damaged.id, hash: damaged.md5 ?? null, name: "n.md" });
		await A.state.flush();
		// B took it for a new file, and its user fixed the text.
		await B.sync();
		B.write("n.md", "fixed by hand");
		await B.sync();
		await A.restart();
		await A.sync();
		expect(server.items.get(damaged.id)).toMatchObject({ trashed: false });
		expect(A.state.cleanups()).toEqual([]);
		await quiesce([A, B]);
		expect(A.read("n.md")).toBe("fixed by hand");
		expectConverged(server, A, B);
	});
});

describe("locks of abandoned requests (DL-30, K8)", () => {
	it("a restarted plugin still waits for a request the previous instance gave up on", async () => {
		const { clock, server, A, B } = await setup();
		A.write("n.md", "v1");
		await syncAll(A, B);
		const stall = A.drive.faults.stallNext("updateFile");
		A.write("n.md", "v2");
		expect((await A.trySync()).error?.kind).toBe("timeout");
		await A.state.flush();
		await A.restart();
		clock.advance(60_000);
		await A.sync();
		expect(server.uploads, "the new instance does not send v2 again").toEqual([expect.objectContaining({ method: "createFile" })]);
		expect(A.engine.problems()).toContainEqual(expect.objectContaining({ path: "n.md", message: expect.stringContaining("earlier request") as unknown }));
		stall.land();
		await settle();
		await quiesce([A, B]);
		expect(server.uploads.filter((u) => u.method === "updateFile")).toHaveLength(1);
		expect(conflictCopies(A)).toEqual([]);
		expect(A.engine.problems()).toEqual([]);
		expectConverged(server, A, B);
	});

	it("a lock lasts the abandoned request's own time budget plus a grace period when that is longer than the default bound", async () => {
		const world = await setup();
		const { clock, server, A } = world;
		const budgetMs = 40 * 60_000;
		const stall = A.drive.faults.stallNext("trash", budgetMs);
		const { oldId } = await displacedDeletion(world);
		expect((await A.trySync()).error?.kind).toBe("timeout");
		const trashCalls = server.calls.get("trash") ?? 0;
		clock.advance(LOCK_MAX_MS + 60_000);
		await A.sync();
		expect(server.calls.get("trash") ?? 0, "past the default bound, but within the request's budget").toBe(trashCalls);
		clock.advance(budgetMs + 5 * 60_000 - LOCK_MAX_MS);
		await A.sync();
		expect(server.items.get(oldId)?.trashed).toBe(true);
		stall.fail();
	});

	it("without an explicit registry, engines of one vault share their locks (a reload inherits them)", async () => {
		const { A } = await setup();
		const make = (installId: string): SyncEngine =>
			new SyncEngine({
				vault: A.vault,
				drive: A.drive as unknown as DriveClient,
				state: A.state,
				remote: A.remote,
				scanner: A.scanner,
				logger: A.logger,
				installId,
				isHot: () => false,
				expectEvent: () => undefined,
			});
		const locksOf = (engine: SyncEngine): LockRegistry => (engine as unknown as { locks: LockRegistry }).locks;
		const installId = "install-shared-registry-test";
		expect(locksOf(make(installId))).toBe(locksOf(make(installId)));
		expect(locksOf(make(installId))).not.toBe(locksOf(make(`${installId}-other`)));
	});
});

describe("pending deletions and failure records (K5, SETTINGS-UX-02, adv-core#6/#7/#8/#10)", () => {
	it("a pending deletion goes through the executor's checks and counts as a remote deletion", async () => {
		const world = await setup();
		const { server, A, B } = world;
		const { oldId, newId } = await displacedDeletion(world);
		const results = await A.sync();
		expect(server.items.get(oldId)?.trashed).toBe(true);
		expect(count(results, "delete-remote")).toBe(1);
		expect(onlyId(server, "Plan.md")).toBe(newId);
		await quiesce([A, B]);
		expectConverged(server, A, B);
	});

	it("an edit made on another device while the pending deletion is trashed wins (the file is restored)", async () => {
		const world = await setup();
		const { server, A, B } = world;
		const { oldId } = await displacedDeletion(world);
		// B's edit of the old Plan.md lands right after A's trash request.
		A.drive.faults.onCall = (method, phase) => {
			if (method !== "trash" || phase !== "after") return;
			A.drive.faults.onCall = null;
			server.untrashNow(oldId);
			server.updateFileNow(oldId, new TextEncoder().encode("old plan, edited on B").buffer);
		};
		await A.sync();
		expect(server.items.get(oldId)?.trashed, "restored: the edit wins over the deletion").toBe(false);
		expect(A.state.pendingDeletions().size).toBe(0);
		await quiesce([A, B]);
		expect(server.text(server.items.get(oldId) ?? ({} as never))).toBe("old plan, edited on B");
		for (const device of [A, B]) expect(Object.values(sorted(device.syncedFiles())).sort()).toEqual(["new plan", "old plan, edited on B"]);
		expectConverged(server, A, B);
	});

	it("a pending deletion that fails backs off by Drive id: the file now at that path still syncs", async () => {
		const world = await setup();
		const { clock, server, A, B } = world;
		const { oldId, newId } = await displacedDeletion(world);
		A.drive.faults.failNext("trash", new SyncError("client", "trash: HTTP 403 insufficientFilePermissions", { status: 403 }));
		await A.sync();
		expect(server.items.get(oldId)?.trashed).toBe(false);
		expect(A.engine.problems()).toContainEqual(expect.objectContaining({ path: "Plan.md", kind: "failing" }));
		// The renamed file at that path is not frozen by its predecessor's failure.
		A.write("Plan.md", "new plan, edited");
		await A.sync();
		expect(server.text(server.items.get(newId) ?? ({} as never))).toBe("new plan, edited");
		clock.advance(31_000);
		await A.sync();
		expect(server.items.get(oldId)?.trashed).toBe(true);
		expect(A.engine.problems()).toEqual([]);
		await quiesce([A, B]);
		expectConverged(server, A, B);
	});

	it("a pending deletion of a path excluded since is dropped, never trashed (I9)", async () => {
		const world = await setup();
		const { server, A } = world;
		const { oldId } = await displacedDeletion(world);
		const isExcluded = A.config.isExcluded;
		A.config.isExcluded = (path) => path === "Plan.md" || isExcluded(path);
		await A.sync();
		expect(server.items.get(oldId)?.trashed).toBe(false);
		expect(A.state.pendingDeletions().size).toBe(0);
	});

	it("approved deletions stay approved when the cycle that runs them is cut short (adv-core#6)", async () => {
		const { server, A, B } = await setup();
		const paths = Array.from({ length: 40 }, (_, i) => `n${i}.md`);
		for (const path of paths) A.write(path, `note ${path}`);
		await syncAll(A, B);
		for (const path of paths.slice(0, 15)) A.remove(path);
		const [held] = await A.sync();
		expect(held?.holdReason).toBe("mass-deletion");
		A.engine.approveDeletions(held?.heldDeletions ?? []);
		A.drive.faults.failNext("trash", new SyncError("network", "trash: network unreachable"));
		expect((await A.trySync()).error?.kind).toBe("network");
		// Enough left to count as a mass deletion again.
		expect(server.vaultFiles().size).toBeGreaterThanOrEqual(25 + 10);
		const results = await A.sync();
		expect(results.flatMap((r) => r.heldDeletions), "not asked again").toEqual([]);
		expect(server.vaultFiles().size).toBe(25);
	});

	it("a file whose request alone keeps failing on Drive's side is charged after two cycles; the sync goes on (adv-core#7)", async () => {
		const { clock, A, B } = await setup();
		A.write("n.md", "v1");
		await syncAll(A, B);
		A.drive.faults.failNext("updateFile", new SyncError("server", "updateFile: HTTP 500", { status: 500 }), 2);
		A.write("n.md", "v2");
		expect((await A.trySync()).error?.kind, "alone, a 5xx may be an outage: stop uncharged").toBe("server");
		expect(A.failing()).toEqual([]);
		clock.advance(30_000);
		const second = await A.trySync();
		expect(second.error).toBeNull();
		expect(A.failing()).toEqual(["n.md"]);
	});

	it("a failure record of a path the plan no longer touches is dropped once its backoff is over (adv-core#8)", async () => {
		const { clock, server, A, B } = await setup();
		A.write("n.md", "v1");
		await syncAll(A, B);
		A.drive.faults.failNext("updateFile", new SyncError("client", "updateFile: HTTP 400", { status: 400 }));
		A.write("n.md", "v2");
		await A.sync();
		expect(A.failing()).toEqual(["n.md"]);
		A.rename("n.md", "m.md");
		clock.advance(31_000);
		await A.sync();
		expect(A.engine.problems()).toEqual([]);
		let idle = false;
		for (let i = 0; i < 3 && !idle; i++) {
			clock.advance(31_000);
			idle = (await A.sync()).every((r) => r.idle);
		}
		expect(idle, "nothing left to retry: the idle fast path is back").toBe(true);
		await quiesce([A, B]);
		expect(server.vaultFiles().get("m.md")).toBe("v2");
		expectConverged(server, A, B);
	});

	it("a deletion deferred until the listing is confirmed says when a cycle can apply it (adv-core#10)", async () => {
		const { clock, A, B } = await setup();
		A.write("x.md", "x");
		A.write("y.md", "y");
		await syncAll(A, B);
		await B.state.flush();
		await B.restart();
		A.remove("x.md");
		await A.sync();
		const first = await B.cycle();
		expect(B.read("x.md"), "the first listing after a start may lag: no deletion on it").toBe("x");
		expect(first.confirmDueAt).not.toBeNull();
		expect(first.confirmDueAt ?? 0).toBeGreaterThan(clock.now());
		expect(first.confirmDueAt ?? Infinity).toBeLessThanOrEqual(clock.now() + CONFIRM_LISTING_MS);
		clock.advance((first.confirmDueAt ?? 0) - clock.now());
		const later = await B.cycle();
		expect(count([later], "delete-local")).toBe(1);
		expect(later.confirmDueAt).toBeNull();
	});
});

describe("joining a folder that already holds files (SEC-M3)", () => {
	it("asks before a vault with files first links to a folder with files; nothing is synced until the user agrees", async () => {
		const { server, A, B } = await setup({ b: { autoJoin: false } });
		A.write("a.md", "from A");
		await A.sync();
		B.write("b.md", "from B");
		const { error } = await B.trySync();
		expect(error?.kind).toBe("config");
		expect(error?.reason).toBe("confirm-join");
		expect(error?.details).toEqual({ folderId: server.vaultFolderId(), name: "Vault", createdTime: expect.any(String) as unknown, files: 1 });
		expect(server.byName("b.md")).toHaveLength(0);
		expect(B.read("a.md")).toBeNull();
		expect(B.state.getBinding()).toBeNull();
		expect((await B.trySync()).error?.reason, "asked again until answered").toBe("confirm-join");

		B.config.joinApprovedFolderId = String(error?.details?.folderId);
		await quiesce([A, B]);
		expect(sorted(B.syncedFiles())).toEqual({ "a.md": "from A", "b.md": "from B" });
		expectConverged(server, A, B);
	});

	it("never asks for a folder it created, an empty vault, an empty folder, or a vault already linked", async () => {
		const first = await setup({ a: { autoJoin: false }, b: { autoJoin: false } });
		first.A.write("a.md", "x");
		await first.A.sync();
		// B's vault is empty: nothing to merge.
		await first.B.sync();
		expect(first.B.read("a.md")).toBe("x");
		// Linked now: files added later and a restart never bring the question back.
		first.B.write("b.md", "y");
		await first.B.state.flush();
		await first.B.restart();
		await first.B.sync();
		expect(first.server.byName("b.md")).toHaveLength(1);

		// The folder is empty: nothing to merge either.
		const second = await setup({ b: { autoJoin: false } });
		second.B.write("b.md", "y");
		await second.B.sync();
		expect(second.server.byName("b.md")).toHaveLength(1);
	});

	it("an empty first listing proves nothing: the link waits for a listing that can, and then asks (K7)", async () => {
		const { clock, server, A, B } = await setup({ b: { autoJoin: false } });
		A.write("a.md", "from A");
		await A.sync();
		// Search has not caught up with A's file yet: B's first listing of the folder misses it.
		server.hideFromListing(onlyId(server, "a.md"), 1);
		B.write("b.md", "from B");
		const first = await B.cycle();
		expect(first.joinPending).toBe(true);
		expect(first.confirmDueAt ?? 0).toBeGreaterThan(clock.now());
		expect(server.byName("b.md"), "nothing merged on an unconfirmed empty listing").toHaveLength(0);
		expect(B.state.getBinding()).toBeNull();
		clock.advance((first.confirmDueAt ?? 0) - clock.now());
		const { error } = await B.trySync();
		expect(error?.reason).toBe("confirm-join");
		expect(error?.details?.files).toBe(1);
		expect(server.byName("b.md")).toHaveLength(0);
	});

	it("linking by hand ('Create'/'Link' in settings) asks right away instead of waiting", async () => {
		const { server, A, B } = await setup({ b: { autoJoin: false } });
		A.write("a.md", "from A");
		await A.sync();
		server.hideFromListing(onlyId(server, "a.md"), 1);
		B.write("b.md", "from B");
		await expect(B.engine.bind(B.config, true)).rejects.toMatchObject({ kind: "config", reason: "confirm-join" });
		expect(B.state.getBinding()).toBeNull();
	});
});

describe("looking at the folder without linking it (the move from Google Drive Sync)", () => {
	it("tells a missing folder, one with files and the linked one apart, and links or uploads nothing", async () => {
		const clock = new Clock();
		const server = new FakeDrive(clock);
		const A = await Device.create({ name: "A", server, clock });
		const B = await Device.create({ name: "B", server, clock, autoJoin: false });
		expect(await B.engine.inspect(B.config)).toEqual({ kind: "missing", name: "Vault" });
		await A.setupRemote();
		expect(await A.engine.inspect(A.config)).toEqual({ kind: "linked", name: "Vault" });
		A.write("a.md", "from A");
		await A.sync();
		B.write("b.md", "from B");
		expect(await B.engine.inspect(B.config)).toEqual({
			kind: "exists",
			name: "Vault",
			folderId: server.vaultFolderId(),
			files: 1,
			createdTime: expect.any(String) as unknown,
		});
		expect(B.state.getBinding()).toBeNull();
		expect(server.byName("b.md")).toHaveLength(0);
		expect(B.read("a.md")).toBeNull();
	});

	it("an empty first listing proves nothing: it says when to look again", async () => {
		const { clock, server, A, B } = await setup({ b: { autoJoin: false } });
		A.write("a.md", "from A");
		await A.sync();
		// Search has not caught up with A's file yet.
		server.hideFromListing(onlyId(server, "a.md"), 1);
		const first = await B.engine.inspect(B.config);
		expect(first.kind).toBe("checking");
		const dueAt = first.kind === "checking" ? first.dueAt : 0;
		expect(dueAt).toBeGreaterThan(clock.now());
		clock.advance(dueAt - clock.now());
		expect(await B.engine.inspect(B.config)).toMatchObject({ kind: "exists", files: 1 });
		expect(B.state.getBinding()).toBeNull();
	});
});

describe("the remote vault folder", () => {
	it("is created under the Synx root folder", async () => {
		const { server } = await setup();
		const folder = server.items.get(server.vaultFolderId() ?? "");
		const root = server.items.get(folder?.parents[0] ?? "");
		expect(ROOT_FOLDER_NAME).toBe("Synx");
		expect(root?.name).toBe(ROOT_FOLDER_NAME);
		expect(folder?.name).toBe("Vault");
	});

	it("after it is trashed: needs setup, and 'Create' makes a new folder and uploads everything", async () => {
		const { server, A, B } = await setup();
		A.write("a.md", "a");
		await syncAll(A, B);
		const old = server.vaultFolderId() ?? "";
		server.trashNow(old);

		expect((await A.trySync()).error?.kind).toBe("config");
		// Still needs setup on the next attempt (no stale "verified" binding)…
		const again = await A.trySync();
		expect(again.error?.kind).toBe("config");
		expect(again.error?.message).toContain("deleted or moved to the trash");
		// …and "Create the folder" really creates one.
		await A.setupRemote();
		const fresh = server.vaultFolderId();
		expect(fresh).toBeDefined();
		expect(fresh).not.toBe(old);
		await A.sync();
		expect(sorted(server.vaultFiles())).toEqual({ "a.md": "a" });

		// B notices its folder is gone and finds the new one by name: a safe first sync.
		await B.sync();
		expect(B.state.getBinding()?.vaultFolderId).toBe(fresh);
		await quiesce([A, B]);
		expect([...syncTrash(A), ...syncTrash(B)]).toEqual([]);
		expectConverged(server, A, B);
	});

	it("moves to an older twin as soon as the change feed shows one (restored from Drive's trash)", async () => {
		const { server, A, B } = await setup();
		A.write("a.md", "a");
		await syncAll(A, B);
		const old = server.vaultFolderId() ?? "";
		server.trashNow(old);
		expect((await A.trySync()).error?.kind).toBe("config");
		await A.setupRemote();
		A.write("b.md", "b");
		await A.sync();
		expect(A.state.getBinding()?.vaultFolderId).not.toBe(old);

		// The user restores the old folder: it is older, so every device must meet there.
		server.untrashNow(old);
		await A.sync();
		expect(A.state.getBinding()?.vaultFolderId).toBe(old);
		await quiesce([A, B]);
		expect(B.state.getBinding()?.vaultFolderId).toBe(old);
		expect(sorted(server.vaultFiles())).toEqual({ "a.md": "a", "b.md": "b" });
		expectConverged(server, A, B);
	});

	it("devices that created twin folders unknowingly end up in the oldest one (deterministic discovery)", async () => {
		const clock = new Clock();
		const server = new FakeDrive(clock);
		const A = await Device.create({ name: "A", server, clock });
		const B = await Device.create({ name: "B", server, clock });
		await A.setupRemote();
		const first = server.vaultFolderId() ?? "";
		// Search does not show A's folder yet when B sets up: B creates a twin.
		server.hideFromSearch(first);
		clock.advance(1000);
		await B.setupRemote();
		expect(server.vaultFolders()).toHaveLength(2);
		expect(B.state.getBinding()?.vaultFolderId).not.toBe(first);
		server.hideFromSearch(first, false);

		A.write("from-a.md", "A");
		B.write("from-b.md", "B");
		await syncAll(A, B, A);
		// A saw the twin in its change feed and checked: its own folder is the older one.
		expect(A.state.getBinding()?.vaultFolderId).toBe(first);
		// B moves at its next discovery (every 30 minutes, or at the next start).
		clock.advance(31 * 60_000);
		await quiesce([A, B]);
		expect(B.state.getBinding()?.vaultFolderId).toBe(first);
		expect(sorted(server.vaultFiles())).toEqual({ "from-a.md": "A", "from-b.md": "B" });
		expect([...syncTrash(A), ...syncTrash(B)]).toEqual([]);
		expectConverged(server, A, B);
	});

	it("creating the folder never yields to a newer twin (both devices could trash their own)", async () => {
		const clock = new Clock();
		const server = new FakeDrive(clock);
		const A = await Device.create({ name: "A", server, clock });
		let twin: string | null = null;
		A.drive.faults.onCall = (method, phase) => {
			if (method !== "createFolder" || phase !== "after" || twin !== null) return;
			const created = [...server.items.values()].at(-1);
			if (created?.name !== "Vault") return;
			// Search lags: A's own new folder is not listed yet, a slightly newer twin is.
			server.hideFromSearch(created.id);
			clock.advance(1000);
			twin = server.createFolderNow("Vault", created.parents[0] ?? null).id;
		};
		await A.setupRemote();
		A.drive.faults.onCall = null;
		const mine = A.state.getBinding()?.vaultFolderId ?? "";
		expect(twin).not.toBeNull();
		expect(mine).not.toBe(twin);
		expect(server.items.get(mine)?.trashed).toBe(false);
	});

	it("never binds to a folder whose name differs only in letter case (search may ignore case)", async () => {
		const clock = new Clock();
		const server = new FakeDrive(clock);
		server.searchIgnoresCase = true;
		const other = await Device.create({ name: "O", server, clock });
		other.config.vaultName = "vault";
		await other.setupRemote();
		other.write("theirs.md", "another vault");
		await other.sync();

		const A = await Device.create({ name: "A", server, clock });
		const attempt = await A.trySync();
		expect(attempt.error?.kind).toBe("config");
		await A.setupRemote();
		expect(A.state.getBinding()?.vaultFolderId).not.toBe(other.state.getBinding()?.vaultFolderId);
		await A.sync();
		expect(A.read("theirs.md")).toBeNull();
	});

	it("applying a folder name that leads to the same folder keeps the sync state", async () => {
		const { clock, server, A, B } = await setup();
		A.write("a.md", "a");
		A.write("b.md", "b");
		await syncAll(A, B);
		const before = A.state.snapshot();
		// Meanwhile B deletes a note.
		B.remove("a.md");
		await B.sync();

		// The user types the vault's own name (the default) and applies it.
		A.config.remoteVaultName = "Vault";
		A.engine.resetBinding();
		expect(A.state.snapshot()).toEqual(before);
		// A name with no folder: needs setup, nothing forgotten; back to the default.
		A.config.remoteVaultName = "Elsewhere";
		A.engine.resetBinding();
		expect((await A.trySync()).error?.kind).toBe("config");
		expect(A.state.snapshot()).toEqual(before);
		A.config.remoteVaultName = "";
		A.engine.resetBinding();
		// (A's index stems from its first listing moments ago: remote deletions wait for the next.)
		clock.advance(CONFIRM_LISTING_MS);
		await A.sync();
		// The base survived: B's deletion arrives as a deletion, not as a re-upload.
		expect(A.read("a.md")).toBeNull();
		expect(server.byName("a.md")).toHaveLength(0);
		expectConverged(server, A, B);
	});
});

describe("REGRESSION (docs/AUDIT.md §1): typing into a new note while sync cycles run", () => {
	it("never inserts anything into the note; every device only ever holds versions the user typed", async () => {
		const { clock, server, A, B } = await setup();
		const path = "Untitled.md";
		A.isHot = (p) => p === path;
		await syncAll(A, B);

		const typedVersions = new Set<string>();
		const text = "Fri Dec 04 2026: a quick note, typed right after creating it. Nothing may ever be added to it.";
		let typed = "";
		const type = (): void => {
			typed = text.slice(0, typed.length + 3);
			A.write(path, typed);
			typedVersions.add(typed);
		};
		const checkDevices = (): void => {
			for (const device of [A, B]) {
				const content = device.read(path);
				if (content !== null) expect(typedVersions.has(content), `${device.name} holds "${content}"`).toBe(true);
			}
		};

		// Obsidian creates the note empty, then the user starts typing.
		A.write(path, "");
		typedVersions.add("");
		const points: DriveMethod[] = ["listChanges", "getFile", "createFile", "updateFile", "listChanges"];
		let midCycle = 0;
		for (let i = 0; typed.length < text.length; i++) {
			const point = points[i % points.length];
			const phase = i % 2 === 0 ? "before" : "after";
			let typedMidCycle = false;
			A.drive.faults.onCall = (method, at) => {
				if (!typedMidCycle && method === point && at === phase) {
					typedMidCycle = true;
					type();
				}
			};
			// Sometimes the editor saves while the scanner or the uploader reads the file.
			A.vault.onRead =
				i % 4 === 3
					? () => {
							if (!typedMidCycle) {
								typedMidCycle = true;
								type();
							}
						}
					: null;
			// Partial cycles: some stop after their first action.
			await A.cycle(i % 3 === 0 ? () => A.engine.requestStop() : undefined);
			if (typedMidCycle) midCycle++;
			else type();
			checkDevices();
			clock.advance(400);
			if (i % 4 === 0) {
				await B.sync();
				checkDevices();
			}
		}
		A.drive.faults.onCall = null;
		A.vault.onRead = null;
		// The edits really did land in the middle of cycles, at several points.
		expect(midCycle).toBeGreaterThan(10);
		await quiesce([A, B]);
		checkDevices();

		// The typing device's note is only ever written by the user.
		expect(A.vault.syncOps.filter((op) => op.path === path)).toEqual([]);
		// Everything the sync wrote anywhere, or uploaded, is a version the user typed.
		for (const op of B.vault.syncOps) if (op.op === "write") expect(typedVersions.has(op.text), op.text).toBe(true);
		for (const upload of server.uploads) expect(typedVersions.has(upload.text), upload.text).toBe(true);
		for (const device of [A, B]) {
			for (const content of device.vault.files({ hidden: true }).values()) expect(content).not.toMatch(/^---|lastSync:/m);
		}
		// Converged on the last version typed, without conflict copies.
		expect(A.read(path)).toBe(text);
		expect(B.read(path)).toBe(text);
		expect(sorted(server.vaultFiles())).toEqual({ [path]: text });
		expect(conflictCopies(A)).toEqual([]);
		expect(conflictCopies(B)).toEqual([]);
		expectConverged(server, A, B);
	});
});
