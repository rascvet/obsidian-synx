import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncError } from "../src/net/errors";
import { isConflictCopy } from "../src/sync/conflict";
import { Clock } from "./fakes/Clock";
import { Device, quiesce } from "./fakes/Device";
import { FakeDrive, type DriveMethod } from "./fakes/FakeDrive";

/*
 * Races between devices that Drive cannot prevent: it has no conditional
 * write, so another device's change can land between one device's check and
 * its write. Each scenario puts the other device's whole sync cycle into that
 * window (inside the first device's request) and checks that no version a
 * user kept is lost, and that every device ends with the same files.
 */

// ------------------------------------------------------------------ harness

interface World {
	clock: Clock;
	server: FakeDrive;
	A: Device;
	B: Device;
}

/** Two devices on one Drive, in sync with `files`. */
async function setup(files: Record<string, string>): Promise<World> {
	const clock = new Clock();
	const server = new FakeDrive(clock);
	const A = await Device.create({ name: "A", server, clock });
	const B = await Device.create({ name: "B", server, clock });
	await A.setupRemote();
	for (const [path, text] of Object.entries(files)) A.write(path, text);
	await A.sync();
	await B.sync();
	await quiesce([A, B]);
	return { clock, server, A, B };
}

/** Runs `between` once, inside `device`'s first request of `method` (before or after Drive applied it). */
function during(device: Device, method: DriveMethod, phase: "before" | "after", between: () => Promise<unknown>): { ran: () => boolean } {
	let ran = false;
	device.drive.faults.onCall = async (m, p) => {
		if (ran || m !== method || p !== phase) return;
		ran = true;
		device.drive.faults.onCall = null;
		await between();
	};
	return { ran: () => ran };
}

const sorted = (files: ReadonlyMap<string, string>): Record<string, string> =>
	Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Every device holds exactly the live files of the Drive vault folder; no two files share a name there. */
function expectConverged(server: FakeDrive, ...devices: Device[]): void {
	const folder = server.vaultFolderId() ?? "";
	const names = server.filesIn(folder).map((i) => i.name.toLowerCase());
	expect(new Set(names).size, `duplicate names on Drive: ${names.join(", ")}`).toBe(names.length);
	const drive = sorted(server.vaultFiles());
	for (const device of devices) expect(sorted(device.syncedFiles()), `device ${device.name}`).toEqual(drive);
}

const texts = (device: Device): string[] => [...device.syncedFiles().values()].sort();
const copiesOn = (device: Device): string[] => device.vault.paths().filter((p) => isConflictCopy(p));

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	vi.spyOn(console, "warn").mockImplementation(() => undefined);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(console, "debug").mockImplementation(() => undefined);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// ------------------------------------------------------------------ lost updates

describe("an upload racing another device's upload (K2: CC-M05, DATA-LOSS-03, DRIVE-API-07)", () => {
	it("B's version, landed between A's check and A's upload, survives as a conflict copy on every device", async () => {
		const { server, A, B } = await setup({ "n.md": "v1" });
		A.write("n.md", "edited on A");
		B.write("n.md", "edited on B");
		const race = during(A, "updateFile", "before", () => B.sync());
		await A.sync();
		expect(race.ran()).toBe(true);
		// Drive holds A's version now: B's was replaced, then recovered from the revision history.
		expect(server.vaultFiles().get("n.md")).toBe("edited on A");
		await quiesce([A, B]);

		for (const device of [A, B]) {
			expect(device.read("n.md"), device.name).toBe("edited on A");
			expect(copiesOn(device), device.name).toHaveLength(1);
			expect(texts(device), device.name).toEqual(["edited on A", "edited on B"]);
		}
		expectConverged(server, A, B);
		// Further cycles add nothing.
		await quiesce([A, B]);
		expect(server.vaultFiles().size).toBe(2);
	});

	it("A's answer is lost: the next cycle still finds B's replaced version and recovers it", async () => {
		const { server, A, B } = await setup({ "n.md": "v1" });
		A.write("n.md", "edited on A");
		B.write("n.md", "edited on B");
		A.drive.faults.dropNext("updateFile");
		during(A, "updateFile", "before", () => B.sync());
		expect((await A.trySync()).error?.kind).toBe("network");
		expect(A.state.pendingUpdates()).toHaveLength(1);
		const results = await A.sync();
		expect(results[0]?.conflicts.map((c) => c.kind)).toEqual(["recovered"]);
		expect(A.state.pendingUpdates()).toEqual([]);
		await quiesce([A, B]);
		for (const device of [A, B]) expect(texts(device), device.name).toEqual(["edited on A", "edited on B"]);
		expectConverged(server, A, B);
	});

	it("A's upload timed out and lands after B's upload: once it is over, B's version is recovered", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1" });
		A.write("n.md", "edited on A");
		B.write("n.md", "edited on B");
		const stall = A.drive.faults.stallNext("updateFile", 120_000);
		expect((await A.trySync()).error?.kind).toBe("timeout");
		await B.sync();
		await A.sync();
		expect(A.state.pendingUpdates(), "waits while the request may still land").toHaveLength(1);
		stall.land();
		await Promise.resolve();
		clock.advance(5_000);
		await quiesce([A, B]);
		expect(A.state.pendingUpdates()).toEqual([]);
		for (const device of [A, B]) expect(texts(device), device.name).toEqual(["edited on A", "edited on B"]);
		expectConverged(server, A, B);
	});

	it("the app is killed while A's upload is out: after the restart the check still runs (journal on disk first)", async () => {
		const { server, A, B } = await setup({ "n.md": "v1" });
		A.write("n.md", "edited on A");
		B.write("n.md", "edited on B");
		let disk: ReadonlyMap<string, string> | null = null;
		during(A, "updateFile", "before", async () => {
			await B.sync();
			// What is on disk when the app dies with the request out (it still lands).
			disk = A.storage.snapshot();
		});
		A.drive.faults.dropNext("updateFile");
		await A.trySync();
		A.storage.restore(disk ?? new Map());
		await A.restart();
		expect(A.state.pendingUpdates()).toHaveLength(1);
		await quiesce([A, B]);
		for (const device of [A, B]) expect(texts(device), device.name).toEqual(["edited on A", "edited on B"]);
		expectConverged(server, A, B);
	});

	it("a check that fails is tried again in a later cycle (with backoff), never dropped silently", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1" });
		A.write("n.md", "edited on A");
		B.write("n.md", "edited on B");
		during(A, "updateFile", "before", () => B.sync());
		A.drive.faults.failNext("listRevisions", new SyncError("server", "HTTP 500 backendError"), 2);
		await A.sync();
		expect(A.state.pendingUpdates()).toHaveLength(1);
		expect(copiesOn(A)).toEqual([]);
		clock.advance(31_000);
		await A.sync();
		expect(A.state.pendingUpdates()).toEqual([]);
		await quiesce([A, B]);
		for (const device of [A, B]) expect(texts(device), device.name).toEqual(["edited on A", "edited on B"]);
		expectConverged(server, A, B);
	});

	it("a check that cannot complete for a week is given up (Drive keeps 30 days; the log says so)", async () => {
		const { clock, A, B } = await setup({ "n.md": "v1" });
		A.write("n.md", "edited on A");
		during(A, "updateFile", "before", () => B.sync());
		A.drive.faults.failNext("listRevisions", new SyncError("client", "HTTP 403 forbidden"), 1000);
		await A.sync();
		expect(A.state.pendingUpdates()).toHaveLength(1);
		clock.advance(7 * 24 * 3_600_000);
		await A.sync();
		expect(A.state.pendingUpdates()).toEqual([]);
		expect(A.logger.getEntries().some((e) => e.level === "warn" && e.message.startsWith("Gave up checking"))).toBe(true);
	});

	it("no copy when the racing upload carried the same content", async () => {
		const { server, A, B } = await setup({ "n.md": "v1" });
		A.write("n.md", "same edit");
		B.write("n.md", "same edit");
		during(A, "updateFile", "before", () => B.sync());
		await A.sync();
		await quiesce([A, B]);
		for (const device of [A, B]) expect(copiesOn(device), device.name).toEqual([]);
		expect(sorted(server.vaultFiles())).toEqual({ "n.md": "same edit" });
		expectConverged(server, A, B);
	});
});

// ------------------------------------------------------------------ deletion against edit or rename

describe("a deletion racing another device's change (K3: DL-28)", () => {
	it("B's edit, landed between A's check and A's trash, wins: the file is restored everywhere", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1", "other.md": "x" });
		A.remove("n.md");
		B.write("n.md", "edited on B");
		clock.advance(61_000);
		const race = during(A, "trash", "before", () => B.sync());
		await A.sync();
		expect(race.ran()).toBe(true);
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "n.md": "edited on B", "other.md": "x" });
		expectConverged(server, A, B);
	});

	it("B's edit, landed right after A's trash, wins too", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1", "other.md": "x" });
		A.remove("n.md");
		B.write("n.md", "edited on B");
		clock.advance(61_000);
		during(A, "trash", "after", () => B.sync());
		await A.sync();
		await quiesce([A, B]);
		for (const device of [A, B]) expect(device.read("n.md"), device.name).toBe("edited on B");
		expectConverged(server, A, B);
	});

	it("A's trash timed out and lands after B's edit: the next look restores the file", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1", "o.md": "o" });
		A.remove("n.md");
		B.write("n.md", "edited on B");
		clock.advance(61_000);
		const stall = A.drive.faults.stallNext("trash", 30_000);
		expect((await A.trySync()).error?.kind).toBe("timeout");
		await B.sync();
		stall.land();
		await Promise.resolve();
		clock.advance(5_000);
		await quiesce([A, B]);
		expect(A.state.trashesInFlight()).toEqual([]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "n.md": "edited on B", "o.md": "o" });
		expectConverged(server, A, B);
	});

	it("A's look after the trash fails: B's edit, landed in between, is restored by a later cycle", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1", "o.md": "o" });
		A.remove("n.md");
		B.write("n.md", "edited on B");
		clock.advance(61_000);
		during(A, "trash", "before", async () => {
			await B.sync();
			A.drive.faults.onCall = (m, p) => {
				if (m !== "trash" || p !== "after") return;
				A.drive.faults.onCall = null;
				A.drive.faults.failNext("getFile", new SyncError("network", "getFile: network unreachable"));
			};
		});
		expect((await A.trySync()).error?.kind).toBe("network");
		expect(A.state.trashesInFlight()).toHaveLength(1);
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "n.md": "edited on B", "o.md": "o" });
		expectConverged(server, A, B);
	});

	it("the app is killed before A could look again: after the restart the file is restored", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1", "o.md": "o" });
		A.remove("n.md");
		B.write("n.md", "edited on B");
		clock.advance(61_000);
		let disk: ReadonlyMap<string, string> | null = null;
		during(A, "trash", "before", async () => {
			await B.sync();
			A.drive.faults.onCall = (m, p) => {
				if (m !== "trash" || p !== "after") return;
				A.drive.faults.onCall = null;
				// The trash landed; the app dies before it can look at the file again.
				disk = A.storage.snapshot();
				A.drive.faults.offline = true;
			};
		});
		const id = server.byName("n.md")[0]?.id ?? "";
		await A.trySync();
		A.drive.faults.offline = false;
		expect(server.items.get(id)?.trashed, "B's edit went to the trash").toBe(true);
		A.storage.restore(disk ?? new Map());
		await A.restart();
		expect(A.state.trashesInFlight()).toHaveLength(1);
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "n.md": "edited on B", "o.md": "o" });
		expectConverged(server, A, B);
	});

	it("a pending deletion's trash that times out and lands after B's edit: the edit wins", async () => {
		const { clock, server, A, B } = await setup({ "a.md": "A1", "b.md": "B1" });
		A.remove("a.md");
		A.rename("b.md", "a.md");
		B.write("a.md", "A edited on B");
		clock.advance(61_000);
		const stall = A.drive.faults.stallNext("trash", 30_000);
		expect((await A.trySync()).error?.kind).toBe("timeout");
		await B.sync();
		stall.land();
		await Promise.resolve();
		clock.advance(5_000);
		await quiesce([A, B]);
		const all = new Set([...A.syncedFiles().values(), ...B.syncedFiles().values()]);
		expect(all.has("A edited on B"), "B's edit survives").toBe(true);
		expect(all.has("B1"), "the renamed file survives").toBe(true);
		expectConverged(server, A, B);
	});

	it("B's rename, landed between A's check and A's trash, keeps the file under its new name", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1", "other.md": "x" });
		A.remove("n.md");
		B.rename("n.md", "kept.md");
		clock.advance(61_000);
		during(A, "trash", "before", () => B.sync());
		await A.sync();
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "kept.md": "v1", "other.md": "x" });
		expectConverged(server, A, B);
	});
});

// ------------------------------------------------------------------ a file renamed onto the path mid-cycle

describe("a file renamed onto the path while a transfer runs (adv-core#5)", () => {
	it("during an upload: the newcomer keeps the path everywhere, the deleted note goes to the Drive trash", async () => {
		const { server, A, B } = await setup({ "n.md": "v1", "x.md": "the newcomer" });
		const oldId = server.byName("n.md")[0]?.id ?? "";
		A.write("n.md", "v2");
		during(A, "updateFile", "after", () => {
			A.remove("n.md");
			A.rename("x.md", "n.md");
			return Promise.resolve();
		});
		await A.sync();
		expect(server.items.get(oldId)?.trashed, "the deletion reached Drive").toBe(true);
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "n.md": "the newcomer" });
		expectConverged(server, A, B);
	});

	it("before an upload starts: the newcomer's content never goes into the deleted note's Drive file", async () => {
		const { server, A, B } = await setup({ "n.md": "v1", "x.md": "the newcomer", "y.md": "y" });
		const oldId = server.byName("n.md")[0]?.id ?? "";
		A.write("n.md", "v2");
		A.rename("y.md", "z.md");
		// The plan is made: rename y.md on Drive, then upload n.md. The user acts in between.
		const race = during(A, "rename", "after", () => {
			A.remove("n.md");
			A.rename("x.md", "n.md");
			return Promise.resolve();
		});
		await A.sync();
		expect(race.ran()).toBe(true);
		expect(server.uploads.filter((u) => u.id === oldId).map((u) => u.text)).not.toContain("the newcomer");
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "n.md": "the newcomer", "z.md": "y" });
		expectConverged(server, A, B);
	});

	it("during a create: the new file is not left on Drive next to the newcomer", async () => {
		const { server, A, B } = await setup({ "x.md": "the newcomer" });
		A.write("new.md", "short-lived");
		during(A, "createFile", "after", () => {
			A.remove("new.md");
			A.rename("x.md", "new.md");
			return Promise.resolve();
		});
		await A.sync();
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "new.md": "the newcomer" });
		expectConverged(server, A, B);
	});

	it("a create whose answer was lost, then a rename onto its path: one file on Drive, the newcomer's (CONCURRENCY-03)", async () => {
		const { server, A, B } = await setup({ "x.md": "the newcomer" });
		A.write("new.md", "short-lived");
		A.drive.faults.dropNext("createFile");
		expect((await A.trySync()).error?.kind).toBe("network");
		A.remove("new.md");
		A.rename("x.md", "new.md");
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "new.md": "the newcomer" });
		expect(A.state.pendingCreates()).toEqual([]);
		expectConverged(server, A, B);
	});

	it("a create whose answer was lost, deleted here, renamed on another device: the rename wins (K4)", async () => {
		const { server, A, B } = await setup({});
		A.write("a.md", "text");
		A.drive.faults.dropNext("createFile");
		expect((await A.trySync()).error?.kind).toBe("network");
		await B.sync();
		expect(B.read("a.md")).toBe("text");
		B.rename("a.md", "b.md");
		await B.sync();
		A.remove("a.md");
		await A.sync();
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "b.md": "text" });
		expectConverged(server, A, B);
	});

	it("a create whose answer was lost, renamed on another device before this one found it: the rename reaches this device (K4)", async () => {
		const { server, A, B } = await setup({});
		A.write("a.md", "text");
		A.drive.faults.dropNext("createFile");
		expect((await A.trySync()).error?.kind).toBe("network");
		await B.sync();
		B.rename("a.md", "from-b.md");
		await B.sync();
		A.write("other.md", "o");
		await A.sync();
		await quiesce([A, B]);
		// The other device's rename reaches this one (the Drive name moved since the create).
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "from-b.md": "text", "other.md": "o" });
		expectConverged(server, A, B);
	});

	it("a re-create (the edit wins over another device's deletion) whose answer was lost is kept, not trashed (K4)", async () => {
		const { clock, server, A, B } = await setup({ "n.md": "v1" });
		const creates = (): number => server.uploads.filter((u) => u.method === "createFile").length;
		const before = creates();
		B.remove("n.md");
		clock.advance(61_000);
		await B.sync();
		A.write("n.md", "v2 edited on A");
		A.drive.faults.dropNext("createFile");
		expect((await A.trySync()).error?.kind).toBe("network");
		const createdId = A.state.pendingCreates()[0]?.id ?? "";
		await A.sync();
		expect(server.items.get(createdId)?.trashed).toBe(false);
		expect(A.state.get("n.md")?.id).toBe(createdId);
		await quiesce([A, B]);
		for (const device of [A, B]) expect(sorted(device.syncedFiles()), device.name).toEqual({ "n.md": "v2 edited on A" });
		expect(creates() - before, "one re-create, never a second one").toBe(1);
		expectConverged(server, A, B);
	});

	it("a pending deletion Drive keeps refusing is given up after a few tries: the renamed file still reaches Drive", async () => {
		const { clock, server, A, B } = await setup({ "a.md": "A1", "b.md": "B1" });
		A.remove("a.md");
		A.rename("b.md", "a.md");
		clock.advance(61_000);
		A.drive.faults.failNext("trash", new SyncError("client", "HTTP 403 insufficientFilePermissions", { status: 403 }), 5);
		for (let i = 0; i < 5; i++) {
			await A.sync();
			clock.advance(3_600_000);
		}
		expect(A.state.pendingDeletions().size).toBe(0);
		expect(A.logger.getEntries().some((e) => e.message.startsWith("Gave up moving the deleted a.md"))).toBe(true);
		await quiesce([A, B]);
		// Nothing a user kept is lost; both devices agree on what is there.
		expect(texts(A)).toContain("B1");
		expectConverged(server, A, B);
	});

	it("during a download of another device's edit: no version is lost, and the devices agree", async () => {
		const { server, A, B } = await setup({ "n.md": "v1", "x.md": "the newcomer" });
		B.write("n.md", "edited on B");
		await B.sync();
		during(A, "download", "after", () => {
			A.remove("n.md");
			A.rename("x.md", "n.md");
			return Promise.resolve();
		});
		await A.sync();
		await quiesce([A, B]);
		// The edit wins over A's deletion; the newcomer keeps the name A gave it or a conflict name.
		for (const device of [A, B]) expect(texts(device), device.name).toEqual(["edited on B", "the newcomer"]);
		expectConverged(server, A, B);
	});
});
