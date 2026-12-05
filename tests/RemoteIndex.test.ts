import { afterEach, describe, expect, it, vi } from "vitest";
import type { DriveChange, DriveClient, DriveFile } from "../src/drive/DriveClient";
import { FOLDER_MIME } from "../src/drive/mime";
import { SyncError } from "../src/net/errors";
import {
	CONFIRM_LISTING_MS,
	FULL_RESCAN_INTERVAL_MS,
	MAX_LISTING_CHECKS,
	RemoteIndex,
	isVaultFolderGone,
	toRemoteFile,
} from "../src/sync/RemoteIndex";
import { Logger } from "../src/util/logger";
import { EMPTY_MD5 } from "../src/util/md5";

const FOLDER = "vault-folder";
const MD5_A = "0123456789abcdef0123456789abcdef";
const MD5_B = "fedcba9876543210fedcba9876543210";

function driveFile(id: string, extra: Partial<DriveFile> = {}): DriveFile {
	return {
		id,
		name: `${id}.md`,
		mimeType: "text/markdown",
		md5Checksum: MD5_A,
		size: "10",
		modifiedTime: "2026-01-02T03:04:05.000Z",
		createdTime: "2026-01-01T00:00:00.000Z",
		parents: [FOLDER],
		trashed: false,
		...extra,
	};
}

function changed(file: DriveFile): DriveChange {
	return { fileId: file.id, removed: false, file };
}

const folderNamed = (id: string, name: string, extra: Partial<DriveFile> = {}): DriveFile => ({
	id,
	name,
	mimeType: FOLDER_MIME,
	parents: ["root"],
	...extra,
});

type Feed = { changes: DriveChange[]; newStartPageToken: string } | Error;

/** Only the DriveClient methods RemoteIndex uses; records every call in order. */
class FakeDrive {
	readonly calls: string[] = [];
	folder: DriveFile | null = { id: FOLDER, name: "My Vault", mimeType: FOLDER_MIME, parents: ["obsidian"] };
	/** What getFile returns for ids other than FOLDER (strongly consistent); unknown ids are gone. */
	readonly items = new Map<string, DriveFile>();
	listing: DriveFile[] = [];
	startToken = "t0";
	/** Feed per page token; unknown tokens return no changes and the same token. */
	readonly feeds = new Map<string, Feed>();

	getFile(id: string): Promise<DriveFile | null> {
		this.calls.push(`getFile:${id}`);
		return Promise.resolve(id === FOLDER ? this.folder : (this.items.get(id) ?? null));
	}

	getStartPageToken(): Promise<string> {
		this.calls.push("getStartPageToken");
		return Promise.resolve(this.startToken);
	}

	listFolder(folderId: string): Promise<DriveFile[]> {
		this.calls.push(`listFolder:${folderId}`);
		return Promise.resolve([...this.listing]);
	}

	listChanges(token: string): Promise<{ changes: DriveChange[]; newStartPageToken: string }> {
		this.calls.push(`listChanges:${token}`);
		const feed = this.feeds.get(token) ?? { changes: [], newStartPageToken: token };
		if (feed instanceof Error) return Promise.reject(feed);
		return Promise.resolve(feed);
	}

	/** Files that exist (by id) and are listed. */
	live(...files: DriveFile[]): void {
		for (const file of files) this.items.set(file.id, file);
		this.listing = [...files];
	}

	takeCalls(): string[] {
		return this.calls.splice(0);
	}
}

/** A full listing; `replayToken` is where the change feed is replayed from (the previous token, if any). */
const FULL_SCAN_CALLS = (replayToken: string, folder = FOLDER): string[] => [
	`getFile:${folder}`,
	"getStartPageToken",
	`listFolder:${folder}`,
	`listChanges:${replayToken}`,
];

function setup(): { index: RemoteIndex; drive: FakeDrive; clock: { now: number } } {
	const drive = new FakeDrive();
	const clock = { now: 1_000_000 };
	const index = new RemoteIndex(drive as unknown as DriveClient, new Logger("test"), () => clock.now);
	return { index, drive, clock };
}

/** An index after its first full scan of [a, b], positioned at token "t1" (unconfirmed). */
async function scanned(): Promise<ReturnType<typeof setup>> {
	const env = setup();
	env.drive.live(driveFile("a"), driveFile("b"));
	env.drive.feeds.set("t0", { changes: [], newStartPageToken: "t1" });
	await env.index.refresh(FOLDER);
	env.drive.takeCalls();
	return env;
}

/** The same, confirmed by a second listing CONFIRM_LISTING_MS later; still at token "t1". */
async function confirmedIndex(): Promise<ReturnType<typeof setup>> {
	const env = await scanned();
	env.clock.now += CONFIRM_LISTING_MS;
	await env.index.refresh(FOLDER);
	expect(env.drive.takeCalls()).toEqual(FULL_SCAN_CALLS("t1"));
	expect(env.index.confirmed).toBe(true);
	return env;
}

const ids = (index: RemoteIndex): string[] => [...index.snapshot().keys()].sort();

afterEach(() => {
	vi.restoreAllMocks();
});

describe("toRemoteFile", () => {
	it("converts a regular file", () => {
		expect(toRemoteFile(driveFile("a", { md5Checksum: MD5_A.toUpperCase(), size: "1234" }))).toEqual({
			id: "a",
			name: "a.md",
			md5: MD5_A,
			size: 1234,
			modifiedTime: Date.parse("2026-01-02T03:04:05.000Z"),
			createdTime: Date.parse("2026-01-01T00:00:00.000Z"),
		});
	});

	it("drops trashed items and folders", () => {
		expect(toRemoteFile(driveFile("a", { trashed: true }))).toBeNull();
		expect(toRemoteFile(driveFile("f", { mimeType: FOLDER_MIME, md5Checksum: undefined, size: undefined }))).toBeNull();
	});

	it("keeps Google Docs and shortcuts with md5 null (present but not syncable)", () => {
		const doc = toRemoteFile(
			driveFile("doc", { mimeType: "application/vnd.google-apps.document", md5Checksum: undefined, size: undefined }),
		);
		expect(doc).toMatchObject({ id: "doc", md5: null, size: 0 });
		// Even an (unexpected) checksum on a Google Apps item is not trusted.
		const shortcut = toRemoteFile(driveFile("sc", { mimeType: "application/vnd.google-apps.shortcut", size: "0" }));
		expect(shortcut).toMatchObject({ id: "sc", md5: null });
	});

	it("keeps a non-empty blob without a checksum with md5 null", () => {
		expect(toRemoteFile(driveFile("blob", { md5Checksum: undefined, size: "5000" }))).toMatchObject({
			md5: null,
			size: 5000,
		});
	});

	it("uses the MD5 of empty content for a size-0 blob without a checksum", () => {
		expect(toRemoteFile(driveFile("empty", { md5Checksum: undefined, size: "0" }))).toMatchObject({
			md5: EMPTY_MD5,
			size: 0,
		});
	});

	it("does not invent EMPTY_MD5 when the size is unknown", () => {
		expect(toRemoteFile(driveFile("unknown", { md5Checksum: undefined, size: undefined }))).toMatchObject({
			md5: null,
			size: 0,
		});
	});

	it("rejects malformed checksums and sizes", () => {
		expect(toRemoteFile(driveFile("a", { md5Checksum: "not-a-md5" }))?.md5).toBeNull();
		expect(toRemoteFile(driveFile("a", { size: "-5" }))?.size).toBe(0);
		expect(toRemoteFile(driveFile("a", { size: "abc" }))?.size).toBe(0);
	});

	it("maps missing or invalid timestamps to 0", () => {
		const remote = toRemoteFile(driveFile("a", { modifiedTime: undefined, createdTime: "garbage" }));
		expect(remote).toMatchObject({ modifiedTime: 0, createdTime: 0 });
	});
});

describe("RemoteIndex full scan", () => {
	it("first refresh: getFile(folder), start token, listing, then replays changes from that token", async () => {
		const { index, drive } = setup();
		drive.live(driveFile("a"), driveFile("b"));
		drive.feeds.set("t0", { changes: [], newStartPageToken: "t1" });

		const result = await index.refresh(FOLDER);

		expect(drive.takeCalls()).toEqual(FULL_SCAN_CALLS("t0"));
		expect(result).toEqual({ fullScan: true, changed: 2 });
		expect(ids(index)).toEqual(["a", "b"]);
		expect(index.size).toBe(2);
		// Nothing to check this listing against: search may have missed something.
		expect(index.confirmed).toBe(false);

		// The next refresh uses the change feed from the replayed token.
		await expect(index.refresh(FOLDER)).resolves.toEqual({ fullScan: false, changed: 0 });
		expect(drive.takeCalls()).toEqual(["listChanges:t1"]);
	});

	it("keeps unsyncable items and drops trashed items and folders from the listing", async () => {
		const { index, drive } = setup();
		drive.listing = [
			driveFile("note"),
			driveFile("doc", { mimeType: "application/vnd.google-apps.document", md5Checksum: undefined, size: undefined }),
			driveFile("nomd5", { md5Checksum: undefined, size: "99" }),
			driveFile("trashed", { trashed: true }),
			driveFile("sub", { mimeType: FOLDER_MIME, md5Checksum: undefined }),
			driveFile("empty", { md5Checksum: undefined, size: "0" }),
		];

		const result = await index.refresh(FOLDER);

		expect(ids(index)).toEqual(["doc", "empty", "nomd5", "note"]);
		expect(result.changed).toBe(4);
		const snapshot = index.snapshot();
		expect(snapshot.get("doc")?.md5).toBeNull();
		expect(snapshot.get("nomd5")?.md5).toBeNull();
		expect(snapshot.get("empty")?.md5).toBe(EMPTY_MD5);
	});

	it("the replay fills gaps of the eventually consistent listing", async () => {
		const { index, drive } = setup();
		// "late" was uploaded just before the listing but search does not show it yet;
		// "gone" is still listed although it was trashed meanwhile.
		drive.listing = [driveFile("a"), driveFile("gone")];
		drive.feeds.set("t0", {
			changes: [changed(driveFile("late")), changed(driveFile("gone", { trashed: true }))],
			newStartPageToken: "t1",
		});

		await index.refresh(FOLDER);

		expect(ids(index)).toEqual(["a", "late"]);
	});

	it("fails with a 'vault folder gone' config error when the vault folder is missing or trashed", async () => {
		const missing = setup();
		missing.drive.folder = null;
		const error: unknown = await missing.index.refresh(FOLDER).catch((e: unknown) => e);
		expect(error).toMatchObject({ kind: "config" });
		expect(isVaultFolderGone(error)).toBe(true);
		expect(missing.drive.takeCalls()).toEqual([`getFile:${FOLDER}`]);

		const trashed = setup();
		trashed.drive.folder = { id: FOLDER, name: "My Vault", mimeType: FOLDER_MIME, trashed: true };
		const again: unknown = await trashed.index.refresh(FOLDER).catch((e: unknown) => e);
		expect(isVaultFolderGone(again)).toBe(true);
		expect(isVaultFolderGone(new SyncError("config", "other config trouble"))).toBe(false);
	});

	it("settles a change without parents seen while replaying by a lookup by id", async () => {
		const { index, drive } = setup();
		drive.listing = [driveFile("a")];
		drive.items.set("x", driveFile("x"));
		drive.feeds.set("t0", {
			changes: [changed(driveFile("x", { parents: undefined })), changed(driveFile("y", { parents: undefined }))],
			newStartPageToken: "t1",
		});

		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });

		// x is live in the folder; y is gone.
		expect(drive.takeCalls()).toEqual([...FULL_SCAN_CALLS("t0"), "getFile:x", "getFile:y"]);
		expect(ids(index)).toEqual(["a", "x"]);
	});

	it("too many ambiguous changes while replaying: the first ones are checked by id, the listing decides the rest", async () => {
		const { index, drive } = setup();
		drive.listing = [driveFile("a"), driveFile("m0")];
		const mystery = Array.from({ length: MAX_LISTING_CHECKS + 3 }, (_, i) => changed(driveFile(`m${i}`, { parents: undefined })));
		drive.feeds.set("t0", { changes: mystery, newStartPageToken: "t1" });

		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(drive.takeCalls().filter((c) => c.startsWith("getFile:m"))).toHaveLength(MAX_LISTING_CHECKS);
		// Unknown by id (the fake's getFile returns null for them): gone; nothing else is invented.
		expect(ids(index)).toEqual(["a"]);
		expect(index.confirmed).toBe(false);

		// The token moved on: the next refresh reads the feed from t1, not the same changes again.
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: false });
		expect(drive.takeCalls()).toEqual(["listChanges:t1"]);
	});

	// Was a bug (adv-core#2): with more than MAX_LISTING_CHECKS parentless changes the scan
	// threw and restored the old token, so every later scan replayed the same changes and
	// threw again: nothing synced until a reload.
	it("more than MAX_LISTING_CHECKS parentless changes in a later feed never stall the index", async () => {
		const { index, drive, clock } = await confirmedIndex();
		const moved = Array.from({ length: MAX_LISTING_CHECKS + 5 }, (_, i) => driveFile(`m${i}`, { parents: undefined }));
		for (const file of moved) drive.items.set(file.id, file);
		drive.feeds.set("t1", { changes: moved.map(changed), newStartPageToken: "t2" });
		drive.startToken = "t2";

		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(drive.takeCalls().filter((c) => c === "listChanges:t1")).toHaveLength(2);
		// Unchecked items keep the index unconfirmed until the next listing.
		expect(index.confirmed).toBe(false);
		expect(index.confirmableAt).toBe(clock.now + CONFIRM_LISTING_MS);

		clock.now += 1_000;
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: false });
		expect(drive.takeCalls()).toEqual(["listChanges:t2"]);

		clock.now += CONFIRM_LISTING_MS;
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(drive.takeCalls()).not.toContain("listChanges:t1");
		expect(index.confirmed).toBe(true);
		expect(index.confirmableAt).toBeNull();
		expect(ids(index)).toEqual(["a", "b"]);
	});

	it("switching to another folder resets the index", async () => {
		const { index, drive } = setup();
		drive.listing = [driveFile("a")];
		await index.refresh(FOLDER);
		drive.takeCalls();

		drive.items.set("other-folder", { id: "other-folder", name: "Other", mimeType: FOLDER_MIME, parents: ["obsidian"] });
		drive.listing = [driveFile("z", { parents: ["other-folder"] })];
		drive.startToken = "o0";
		const result = await index.refresh("other-folder");

		expect(result.fullScan).toBe(true);
		// A fresh start: no replay from the other folder's token, nothing checked by id.
		expect(drive.takeCalls()).toEqual(FULL_SCAN_CALLS("o0", "other-folder"));
		expect(ids(index)).toEqual(["z"]);
		expect(index.confirmed).toBe(false);
	});

	it("requestFullScan and reset force a full listing", async () => {
		const { index, drive } = setup();
		await index.refresh(FOLDER);
		drive.takeCalls();

		index.requestFullScan();
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		drive.takeCalls();

		index.reset();
		expect(index.size).toBe(0);
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
	});

	it("snapshot is a copy", async () => {
		const { index, drive } = setup();
		drive.listing = [driveFile("a")];
		await index.refresh(FOLDER);
		const snapshot = index.snapshot() as Map<string, unknown>;
		snapshot.delete("a");
		expect(index.size).toBe(1);
	});
});

describe("RemoteIndex confirmation (search lag, PLAN A1)", () => {
	it("a first listing is confirmed only by a listing started CONFIRM_LISTING_MS later, which is then due", async () => {
		const { index, drive, clock } = setup();
		const start = clock.now;
		// "early" exists since before the first listing, but search does not show it yet.
		drive.items.set("early", driveFile("early"));
		drive.listing = [driveFile("a")];
		drive.items.set("a", driveFile("a"));
		await index.refresh(FOLDER);
		expect(index.confirmed).toBe(false);

		// Listing again right away proves nothing: search may still miss the same file.
		clock.now = start + 5_000;
		index.requestFullScan();
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(index.confirmed).toBe(false);
		expect(ids(index)).toEqual(["a"]);

		// Not due yet just before the wait is over (counted from the first listing)…
		clock.now = start + CONFIRM_LISTING_MS - 1;
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: false });
		// …due once it is: by then search shows everything created before the first listing.
		clock.now = start + CONFIRM_LISTING_MS;
		drive.live(driveFile("a"), driveFile("early"));
		drive.takeCalls();
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(ids(index)).toEqual(["a", "early"]);
		expect(index.confirmed).toBe(true);

		// Confirmed: no more listings until the periodic one.
		clock.now += CONFIRM_LISTING_MS;
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: false });
	});

	it("a start costs exactly two listings (the blind one and its confirmation), then only the feed until the periodic one", async () => {
		const { index, drive, clock } = setup();
		const start = clock.now;
		drive.live(driveFile("a"));
		await index.refresh(FOLDER);
		expect(index.confirmableAt).toBe(start + CONFIRM_LISTING_MS);
		const listings = (): number => drive.calls.filter((c) => c.startsWith("listFolder:")).length;
		for (let t = 1_000; t <= FULL_RESCAN_INTERVAL_MS - 1_000; t += 30_000) {
			clock.now = start + t;
			await index.refresh(FOLDER);
		}
		expect(listings()).toBe(2);
		expect(index.confirmed).toBe(true);
	});

	it("a confirmed index stays confirmed across listings, but not while a listing is requested", async () => {
		const { index, drive } = await confirmedIndex();
		index.requestFullScan();
		expect(index.confirmed).toBe(false);
		await index.refresh(FOLDER);
		expect(drive.takeCalls()).toEqual(FULL_SCAN_CALLS("t1"));
		expect(index.confirmed).toBe(true);
	});

	it("replays from the previous token: a file created after it that the listing misses is kept", async () => {
		const { index, drive } = await confirmedIndex();
		drive.items.set("late", driveFile("late"));
		drive.feeds.set("t1", { changes: [changed(driveFile("late"))], newStartPageToken: "t2" });
		drive.startToken = "t2";
		index.requestFullScan();

		await index.refresh(FOLDER);

		expect(drive.takeCalls()).toEqual(FULL_SCAN_CALLS("t1"));
		expect(ids(index)).toEqual(["a", "b", "late"]);
		expect(index.confirmed).toBe(true);
	});

	it("checks known items the listing lacks by id: live ones are kept, gone ones dropped", async () => {
		const { index, drive } = await confirmedIndex();
		drive.listing = [];
		drive.items.set("b", driveFile("b", { trashed: true }));
		index.requestFullScan();

		await index.refresh(FOLDER);

		expect(drive.takeCalls()).toEqual([...FULL_SCAN_CALLS("t1"), "getFile:a", "getFile:b"]);
		expect(ids(index)).toEqual(["a"]);
		expect(index.confirmed).toBe(true);
	});

	it("an item moved to another folder is dropped by the check by id", async () => {
		const { index, drive } = await confirmedIndex();
		drive.listing = [driveFile("a")];
		drive.items.set("b", driveFile("b", { parents: ["elsewhere"] }));
		index.requestFullScan();
		await index.refresh(FOLDER);
		expect(ids(index)).toEqual(["a"]);
	});

	it("more missing items than it may check leave the index unconfirmed until a later listing", async () => {
		const { index, drive, clock } = setup();
		const files = Array.from({ length: MAX_LISTING_CHECKS + 5 }, (_, i) => driveFile(`f${String(i).padStart(2, "0")}`));
		drive.live(...files);
		await index.refresh(FOLDER);
		clock.now += CONFIRM_LISTING_MS;
		await index.refresh(FOLDER);
		expect(index.confirmed).toBe(true);
		drive.takeCalls();

		// A listing that shows nothing at all.
		drive.listing = [];
		index.requestFullScan();
		const scanAt = clock.now;
		await index.refresh(FOLDER);
		expect(drive.takeCalls().filter((c) => c.startsWith("getFile:f"))).toHaveLength(MAX_LISTING_CHECKS);
		expect(index.size).toBe(MAX_LISTING_CHECKS);
		expect(index.confirmed).toBe(false);

		// The wait starts again from this listing.
		clock.now = scanAt + CONFIRM_LISTING_MS - 1;
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: false });
		clock.now = scanAt + CONFIRM_LISTING_MS;
		drive.live(...files);
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(index.size).toBe(files.length);
		expect(index.confirmed).toBe(true);
	});

	it("a listing that cannot replay from the previous token is not confirmed", async () => {
		const { index, drive, clock } = await confirmedIndex();
		drive.feeds.set("t1", new SyncError("client", "invalid page token", { status: 410 }));
		drive.startToken = "fresh";
		index.requestFullScan();

		await index.refresh(FOLDER);

		// Changes between the old token and the listing are lost: the listing may have missed them.
		expect(drive.takeCalls()).toEqual([...FULL_SCAN_CALLS("t1"), "listChanges:fresh"]);
		expect(index.confirmed).toBe(false);
		clock.now += CONFIRM_LISTING_MS;
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(index.confirmed).toBe(true);
	});

	it("a failed listing keeps the previous view and token and lists again", async () => {
		const { index, drive } = await confirmedIndex();
		drive.listing = [];
		drive.feeds.set("t1", new SyncError("server", "backend", { status: 503 }));
		index.requestFullScan();

		await expect(index.refresh(FOLDER)).rejects.toMatchObject({ kind: "server" });
		expect(ids(index)).toEqual(["a", "b"]);
		expect(index.confirmed).toBe(false);

		drive.feeds.delete("t1");
		drive.listing = [driveFile("a"), driveFile("b")];
		drive.takeCalls();
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(drive.takeCalls()).toEqual(FULL_SCAN_CALLS("t1"));
		expect(index.confirmed).toBe(true);
	});
});

describe("RemoteIndex change feed", () => {
	it("applies additions, modifications and removals and advances the token", async () => {
		const { index, drive } = await scanned();
		drive.feeds.set("t1", {
			changes: [
				changed(driveFile("c")),
				changed(driveFile("a", { md5Checksum: MD5_B, name: "renamed.md" })),
				{ fileId: "b", removed: true },
			],
			newStartPageToken: "t2",
		});

		await expect(index.refresh(FOLDER)).resolves.toEqual({ fullScan: false, changed: 3 });

		expect(ids(index)).toEqual(["a", "c"]);
		expect(index.snapshot().get("a")).toMatchObject({ md5: MD5_B, name: "renamed.md" });
		await index.refresh(FOLDER);
		expect(drive.takeCalls()).toEqual(["listChanges:t1", "listChanges:t2"]);
	});

	it("removes a file moved out of the vault folder", async () => {
		const { index, drive } = await scanned();
		drive.feeds.set("t1", { changes: [changed(driveFile("a", { parents: ["elsewhere"] }))], newStartPageToken: "t2" });

		await expect(index.refresh(FOLDER)).resolves.toEqual({ fullScan: false, changed: 1 });
		expect(ids(index)).toEqual(["b"]);
	});

	it("removes a file trashed in place and a change without a file", async () => {
		const { index, drive } = await scanned();
		drive.feeds.set("t1", {
			changes: [changed(driveFile("a", { trashed: true })), { fileId: "b" }],
			newStartPageToken: "t2",
		});
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ changed: 2 });
		expect(ids(index)).toEqual([]);
	});

	it("does not count changes outside the vault folder", async () => {
		const { index, drive } = await scanned();
		drive.feeds.set("t1", {
			changes: [
				changed(driveFile("foreign", { parents: ["another-vault"] })),
				{ fileId: "unknown", removed: true },
				// The vault folder itself changing (e.g. renamed) is not a file change.
				changed({ id: FOLDER, name: "Renamed Vault", mimeType: FOLDER_MIME, parents: ["obsidian"] }),
			],
			newStartPageToken: "t2",
		});

		await expect(index.refresh(FOLDER)).resolves.toEqual({ fullScan: false, changed: 0 });
		expect(ids(index)).toEqual(["a", "b"]);
	});

	it("a change without parents triggers a full listing that replays the feed and settles it by id", async () => {
		const { index, drive } = await scanned();
		drive.feeds.set("t1", {
			changes: [changed(driveFile("c")), changed(driveFile("mystery", { parents: undefined }))],
			newStartPageToken: "t2",
		});
		drive.startToken = "t9";
		drive.live(driveFile("a"), driveFile("b"), driveFile("c"), driveFile("mystery"));

		const result = await index.refresh(FOLDER);

		expect(result.fullScan).toBe(true);
		// The token stayed at t1 (the feed was not applied to its end): the listing replays from there.
		expect(drive.takeCalls()).toEqual(["listChanges:t1", ...FULL_SCAN_CALLS("t1"), "getFile:mystery"]);
		expect(ids(index)).toEqual(["a", "b", "c", "mystery"]);
		await index.refresh(FOLDER);
		expect(drive.takeCalls()).toEqual(["listChanges:t2"]);
	});

	it("vault folder trashed or removed in the feed is a 'vault folder gone' config error", async () => {
		const trashed = await scanned();
		trashed.drive.feeds.set("t1", {
			changes: [changed({ id: FOLDER, name: "My Vault", mimeType: FOLDER_MIME, trashed: true, parents: ["obsidian"] })],
			newStartPageToken: "t2",
		});
		const error: unknown = await trashed.index.refresh(FOLDER).catch((e: unknown) => e);
		expect(error).toMatchObject({ kind: "config" });
		expect(isVaultFolderGone(error)).toBe(true);

		const removed = await scanned();
		removed.drive.feeds.set("t1", { changes: [{ fileId: FOLDER, removed: true }], newStartPageToken: "t2" });
		await expect(removed.index.refresh(FOLDER)).rejects.toMatchObject({ kind: "config" });
	});

	it.each([400, 410])("a rejected page token (HTTP %i) leads to a full listing, known items checked by id", async (status) => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { index, drive } = await scanned();
		drive.feeds.set("t1", new SyncError("client", "invalid page token", { status }));
		drive.startToken = "fresh";
		drive.listing = [driveFile("a")];
		drive.items.delete("b");

		const result = await index.refresh(FOLDER);

		expect(result).toEqual({ fullScan: true, changed: 1 });
		expect(drive.takeCalls()).toEqual(["listChanges:t1", ...FULL_SCAN_CALLS("fresh"), "getFile:b"]);
		expect(ids(index)).toEqual(["a"]);
	});

	it("a not-found page token also leads to a full listing", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { index, drive } = await scanned();
		drive.feeds.set("t1", new SyncError("not-found", "gone", { status: 404 }));
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
	});

	it("other change-feed errors propagate and keep the token", async () => {
		const { index, drive } = await scanned();
		drive.feeds.set("t1", new SyncError("server", "backend", { status: 503 }));
		await expect(index.refresh(FOLDER)).rejects.toMatchObject({ kind: "server" });
		expect(drive.takeCalls()).toEqual(["listChanges:t1"]);

		drive.feeds.set("t1", { changes: [], newStartPageToken: "t2" });
		await expect(index.refresh(FOLDER)).resolves.toEqual({ fullScan: false, changed: 0 });
		expect(drive.takeCalls()).toEqual(["listChanges:t1"]);
	});

	it("does a periodic full listing every 30 minutes", async () => {
		const { index, drive, clock } = await confirmedIndex();
		const scannedAt = clock.now;

		clock.now = scannedAt + FULL_RESCAN_INTERVAL_MS - 1;
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: false });
		expect(drive.takeCalls()).toEqual(["listChanges:t1"]);

		clock.now = scannedAt + FULL_RESCAN_INTERVAL_MS;
		drive.startToken = "t30";
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: true });
		expect(drive.takeCalls()).toEqual(FULL_SCAN_CALLS("t1"));

		// The interval restarts from the latest full listing.
		clock.now = scannedAt + 2 * FULL_RESCAN_INTERVAL_MS - 1;
		await expect(index.refresh(FOLDER)).resolves.toMatchObject({ fullScan: false });
	});

	it("hints at a twin once when the feed shows another live folder named like the vault folder", async () => {
		const { index, drive } = await scanned();
		// Same name in another normalization form still counts; trashed or other names do not.
		const nfd = "Café";
		drive.feeds.set("t1", {
			changes: [
				changed(folderNamed("trashed-twin", "Café", { trashed: true })),
				changed(folderNamed("other", "Other vault")),
				changed(driveFile("note-named-like-it", { name: "Café", parents: ["elsewhere"] })),
			],
			newStartPageToken: "t2",
		});
		await index.refresh(FOLDER, "Café");
		expect(index.takeTwinHint()).toBe(false);

		drive.feeds.set("t2", { changes: [changed(folderNamed("twin", nfd))], newStartPageToken: "t3" });
		await index.refresh(FOLDER, "Café");
		expect(index.takeTwinHint()).toBe(true);
		expect(index.takeTwinHint()).toBe(false);
		// The twin is not a file of this vault.
		expect(ids(index)).toEqual(["a", "b"]);
	});
});
