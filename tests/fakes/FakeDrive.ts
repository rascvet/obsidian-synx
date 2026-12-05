import { ID_EXISTS_REASON, type DriveAbout, type DriveChange, type DriveFile, type DriveRevision } from "../../src/drive/DriveClient";
import { FOLDER_MIME } from "../../src/drive/mime";
import { SyncError } from "../../src/net/errors";
import { ROOT_FOLDER_NAME } from "../../src/sync/SyncEngine";
import { md5Hex } from "../../src/util/md5";
import type { Clock } from "./Clock";
import { decode, toArrayBuffer } from "./FakeVault";

export type DriveMethod =
	| "about"
	| "getFile"
	| "findFolders"
	| "createFolder"
	| "listFolder"
	| "getStartPageToken"
	| "listChanges"
	| "download"
	| "createFile"
	| "updateFile"
	| "rename"
	| "trash"
	| "untrash"
	| "listRevisions"
	| "downloadRevision"
	| "generateIds";

export type CallHook = (method: DriveMethod, phase: "before" | "after") => void | Promise<void>;

/** One stored version of a file's content (Drive keeps one per content write, none for metadata changes). */
export interface FakeRevision {
	id: string;
	md5Checksum: string;
	/** ms since epoch, server clock. */
	modifiedTime: number;
	size: number;
	bytes: Uint8Array;
}

/** One object (file or folder) on the fake Drive. */
export interface DriveItem {
	id: string;
	name: string;
	mimeType: string;
	parents: string[];
	/** Content; null for folders. */
	data: Uint8Array | null;
	md5: string | null;
	createdTime: number;
	modifiedTime: number;
	trashed: boolean;
	/** Content history, oldest first; the last one is the head revision. Empty for folders. */
	revisions: FakeRevision[];
	/** listFolder calls this item stays invisible for (search index lag)… */
	hiddenFor: number;
	/** …but no longer than until this time: search catches up within seconds (PLAN A1). */
	hiddenUntil: number;
	/** Folder search (findFolders) does not show this folder yet (search index lag). */
	hiddenFromSearch: boolean;
}

/**
 * A request the client gave up on (timeout) while the server still works on
 * it: nothing happens on the server until the test calls land() (the request
 * finally runs) or fail() (it dies without effect). Either one settles the
 * `settled` promise the timeout error carries, as the real HTTP layer does.
 */
export class Stall {
	readonly settled: Promise<void>;
	/** waiting: armed, no request yet; stalled: a request is hanging; landed / failed: it finished. */
	status: "waiting" | "stalled" | "landed" | "failed" = "waiting";
	private apply: (() => void) | null = null;
	private resolve: () => void = () => undefined;

	constructor(
		readonly method: DriveMethod,
		/** The client-side timeout reported with the error (SyncError.budgetMs). */
		readonly budgetMs: number,
	) {
		this.settled = new Promise<void>((resolve) => {
			this.resolve = resolve;
		});
	}

	/** Called by the fake when the request arrives: returns the client's timeout error. */
	hang(apply: () => void): SyncError {
		this.apply = apply;
		this.status = "stalled";
		const error = new SyncError("timeout", `${this.method}: no response within ${this.budgetMs} ms`);
		error.settled = this.settled;
		error.budgetMs = this.budgetMs;
		return error;
	}

	/** The abandoned request reaches the server now and finishes (its change is applied). */
	land(): void {
		if (this.status !== "stalled") throw new Error(`no stalled ${this.method} request to land (${this.status})`);
		try {
			this.apply?.();
		} catch {
			// The server rejected it (e.g. the file is gone): finished without effect.
		}
		this.status = "landed";
		this.resolve();
	}

	/** The abandoned request finishes without any effect. */
	fail(): void {
		if (this.status !== "stalled") throw new Error(`no stalled ${this.method} request to fail (${this.status})`);
		this.status = "failed";
		this.resolve();
	}
}

export interface UploadRecord {
	method: "createFile" | "updateFile";
	id: string;
	name: string;
	text: string;
}

/** Longest search lag of a new file under `listingLag` (shorter than CONFIRM_LISTING_MS). */
export const MAX_SEARCH_LAG_MS = 10_000;

const iso = (ms: number): string => new Date(ms).toISOString();
const notFound = (what: string): SyncError => new SyncError("not-found", `${what} failed: HTTP 404 notFound`, { status: 404, reason: "notFound" });

/** Fault injection for one connection (or, on FakeDrive itself, for everybody). */
export class Faults {
	/** Every request fails with a network error before reaching the server. */
	offline = false;
	/** Called before the request reaches the server and after it was applied. */
	onCall: CallHook | null = null;
	private readonly failures = new Map<DriveMethod, SyncError[]>();
	private readonly drops = new Map<DriveMethod, number>();
	private readonly stalls = new Map<DriveMethod, Stall[]>();

	/** The next `times` calls of `method` fail with `error` without reaching the server. */
	failNext(method: DriveMethod, error: SyncError, times = 1): void {
		const queue = this.failures.get(method) ?? [];
		for (let i = 0; i < times; i++) queue.push(error);
		this.failures.set(method, queue);
	}

	/** The next `times` calls of `method` are applied by the server, but the response is lost. */
	dropNext(method: DriveMethod, times = 1): void {
		this.drops.set(method, (this.drops.get(method) ?? 0) + times);
	}

	/**
	 * The next call of `method` times out on the client while the request keeps
	 * running: it takes effect only when the returned handle's land() is called.
	 */
	stallNext(method: DriveMethod, budgetMs = 60_000): Stall {
		const stall = new Stall(method, budgetMs);
		const queue = this.stalls.get(method) ?? [];
		queue.push(stall);
		this.stalls.set(method, queue);
		return stall;
	}

	takeFailure(method: DriveMethod): SyncError | undefined {
		return this.failures.get(method)?.shift();
	}

	takeDrop(method: DriveMethod): boolean {
		const left = this.drops.get(method) ?? 0;
		if (left <= 0) return false;
		this.drops.set(method, left - 1);
		return true;
	}

	takeStall(method: DriveMethod): Stall | undefined {
		return this.stalls.get(method)?.shift();
	}

	/** Back to a healthy connection. Requests already stalled keep hanging until landed or failed. */
	clear(): void {
		this.offline = false;
		this.onCall = null;
		this.failures.clear();
		this.drops.clear();
		this.stalls.clear();
	}
}

/** The DriveClient surface used by the sync code, over a FakeDrive server. */
abstract class DriveApi {
	readonly faults = new Faults();

	protected abstract server(): FakeDrive;
	/** Fault sets consulted for each request, outermost first. */
	protected abstract chain(): Faults[];

	about(): Promise<DriveAbout> {
		return this.invoke("about", (s) => ({ permissionId: s.permissionId, displayName: "Test User", emailAddress: "user@example.test" }));
	}

	getFile(id: string): Promise<DriveFile | null> {
		return this.invoke("getFile", (s) => s.getFileNow(id));
	}

	findFolders(name: string, parentId: string | null): Promise<DriveFile[]> {
		return this.invoke("findFolders", (s) => s.findFoldersNow(name, parentId));
	}

	createFolder(name: string, parentId: string | null): Promise<DriveFile> {
		return this.invoke("createFolder", (s) => s.createFolderNow(name, parentId));
	}

	listFolder(folderId: string): Promise<DriveFile[]> {
		return this.invoke("listFolder", (s) => s.listFolderNow(folderId));
	}

	getStartPageToken(): Promise<string> {
		return this.invoke("getStartPageToken", (s) => s.startPageTokenNow());
	}

	listChanges(pageToken: string): Promise<{ changes: DriveChange[]; newStartPageToken: string }> {
		return this.invoke("listChanges", (s) => s.listChangesNow(pageToken));
	}

	download(id: string): Promise<ArrayBuffer> {
		return this.invoke("download", (s) => s.downloadNow(id));
	}

	/** With `id` (from generateIds) the file gets that id; reusing one fails with reason "id-exists". */
	createFile(name: string, parentId: string, data: ArrayBuffer, mimeType: string, id?: string): Promise<DriveFile> {
		return this.invoke("createFile", (s) => s.createFileNow(name, parentId, data, mimeType, id));
	}

	updateFile(id: string, data: ArrayBuffer): Promise<DriveFile> {
		return this.invoke("updateFile", (s) => s.updateFileNow(id, data));
	}

	listRevisions(fileId: string): Promise<DriveRevision[]> {
		return this.invoke("listRevisions", (s) => s.listRevisionsNow(fileId));
	}

	downloadRevision(fileId: string, revisionId: string, _expectedSize?: number): Promise<ArrayBuffer> {
		return this.invoke("downloadRevision", (s) => s.downloadRevisionNow(fileId, revisionId));
	}

	generateIds(count: number): Promise<string[]> {
		return this.invoke("generateIds", (s) => s.generateIdsNow(count));
	}

	rename(id: string, name: string): Promise<DriveFile> {
		return this.invoke("rename", (s) => s.renameNow(id, name));
	}

	trash(id: string): Promise<void> {
		return this.invoke("trash", (s) => s.trashNow(id));
	}

	untrash(id: string): Promise<DriveFile> {
		return this.invoke("untrash", (s) => s.untrashNow(id));
	}

	private async invoke<T>(method: DriveMethod, op: (server: FakeDrive) => T): Promise<T> {
		const server = this.server();
		const chain = this.chain();
		server.calls.set(method, (server.calls.get(method) ?? 0) + 1);
		for (const faults of chain) await faults.onCall?.(method, "before");
		for (const faults of chain) {
			if (faults.offline) throw new SyncError("network", `${method}: network unreachable`);
			const failure = faults.takeFailure(method);
			if (failure) throw failure;
		}
		for (const faults of chain) {
			const stall = faults.takeStall(method);
			if (stall) throw stall.hang(() => void op(server));
		}
		const result = op(server);
		let dropped = false;
		for (const faults of chain) if (faults.takeDrop(method)) dropped = true;
		for (const faults of chain) await faults.onCall?.(method, "after");
		if (dropped) throw new SyncError("network", `${method}: connection lost before the response arrived`);
		return result;
	}
}

/**
 * In-memory Google Drive: files and folders with parents, trash, real MD5
 * checksums, server-side created/modified times, a change feed, and fault
 * injection (offline, failures, lost responses, search-index lag).
 *
 * The FakeDrive object is itself a client (with global faults); `connect()`
 * returns a per-device client with its own faults. Cast either one to
 * DriveClient for the sync code.
 */
export class FakeDrive extends DriveApi {
	/** The fake account's identity (Drive `about.user.permissionId`). */
	readonly permissionId = "perm-test-user";
	/**
	 * Newly created files stay out of listFolder results for this many listings,
	 * within at most MAX_SEARCH_LAG_MS (the engine relies on search catching up
	 * before RemoteIndex's CONFIRM_LISTING_MS).
	 */
	listingLag = 0;
	/** Drive may omit md5Checksum for empty files; the sync must cope. */
	omitEmptyMd5 = true;
	/** Folder search matches names ignoring letter case (as Drive's `name =` reportedly does). */
	searchIgnoresCase = false;
	readonly items = new Map<string, DriveItem>();
	readonly calls = new Map<DriveMethod, number>();
	/** Content that reached the server through createFile / updateFile. */
	readonly uploads: UploadRecord[] = [];
	private readonly changeLog: string[] = [];
	/** Ids handed out by generateIds (or used by add): never given out twice. */
	private nextId = 1;
	private nextRevision = 1;

	constructor(readonly clock: Clock) {
		super();
	}

	protected server(): FakeDrive {
		return this;
	}

	protected chain(): Faults[] {
		return [this.faults];
	}

	/** A client for one device: global faults plus its own. */
	connect(): DriveConnection {
		return new DriveConnection(this);
	}

	// ------------------------------------------------------------------ server side (no faults)

	getFileNow(id: string): DriveFile | null {
		const item = this.items.get(id);
		return item ? this.describe(item) : null;
	}

	findFoldersNow(name: string, parentId: string | null): DriveFile[] {
		const matches = (candidate: string): boolean => (this.searchIgnoresCase ? candidate.toLowerCase() === name.toLowerCase() : candidate === name);
		return [...this.items.values()]
			.filter((i) => i.mimeType === FOLDER_MIME && !i.trashed && !i.hiddenFromSearch && matches(i.name) && (parentId === null || i.parents.includes(parentId)))
			.sort((a, b) => a.createdTime - b.createdTime || (a.id < b.id ? -1 : 1))
			.map((i) => ({ id: i.id, name: i.name, createdTime: iso(i.createdTime), parents: [...i.parents] }));
	}

	createFolderNow(name: string, parentId: string | null): DriveFile {
		const item = this.add(name, parentId, FOLDER_MIME, null);
		return { id: item.id, name: item.name, createdTime: iso(item.createdTime), parents: [...item.parents] };
	}

	listFolderNow(folderId: string): DriveFile[] {
		const out: DriveFile[] = [];
		for (const item of this.items.values()) {
			if (item.trashed || !item.parents.includes(folderId)) continue;
			if (item.hiddenFor > 0 && this.clock.now() < item.hiddenUntil) {
				item.hiddenFor--;
				continue;
			}
			out.push(this.describe(item));
		}
		return out;
	}

	startPageTokenNow(): string {
		return String(this.changeLog.length);
	}

	listChangesNow(pageToken: string): { changes: DriveChange[]; newStartPageToken: string } {
		const start = Number(pageToken);
		if (!Number.isInteger(start) || start < 0 || start > this.changeLog.length) {
			throw new SyncError("client", "listChanges failed: HTTP 400 invalid page token", { status: 400 });
		}
		// Like Drive: one entry per changed item, carrying its current state.
		const order: string[] = [];
		const seen = new Set<string>();
		for (let i = this.changeLog.length - 1; i >= start; i--) {
			const id = this.changeLog[i];
			if (id === undefined || seen.has(id)) continue;
			seen.add(id);
			order.unshift(id);
		}
		const changes = order.map((fileId): DriveChange => {
			const item = this.items.get(fileId);
			return item ? { fileId, file: this.describe(item) } : { fileId, removed: true };
		});
		return { changes, newStartPageToken: String(this.changeLog.length) };
	}

	downloadNow(id: string): ArrayBuffer {
		const item = this.items.get(id);
		if (!item?.data) throw notFound("download");
		return toArrayBuffer(item.data);
	}

	createFileNow(name: string, parentId: string, data: ArrayBuffer, mimeType: string, id?: string): DriveFile {
		if (id !== undefined && this.items.has(id)) {
			// Drive answers 409 for a client-chosen id that is taken (e.g. a create that did land
			// before); DriveClient turns it into this final error.
			throw new SyncError("server", `createFile: a file with id ${id} already exists`, { status: 409, reason: ID_EXISTS_REASON, transient: false });
		}
		if (!this.items.has(parentId)) throw notFound("createFile");
		const item = this.add(name, parentId, mimeType, new Uint8Array(toArrayBuffer(new Uint8Array(data))), id);
		this.uploads.push({ method: "createFile", id: item.id, name, text: decode(item.data ?? new Uint8Array()) });
		return this.describe(item);
	}

	updateFileNow(id: string, data: ArrayBuffer): DriveFile {
		const item = this.items.get(id);
		if (!item?.data) throw notFound("updateFile");
		item.data = new Uint8Array(toArrayBuffer(new Uint8Array(data)));
		item.md5 = md5Hex(item.data);
		item.modifiedTime = this.clock.now();
		this.addRevision(item);
		this.changeLog.push(id);
		this.uploads.push({ method: "updateFile", id, name: item.name, text: decode(item.data) });
		return this.describe(item);
	}

	/** Every stored revision, oldest first (all pages at once). */
	listRevisionsNow(fileId: string): DriveRevision[] {
		const item = this.items.get(fileId);
		if (!item?.data) throw notFound("listRevisions");
		return item.revisions.map((r) => ({ id: r.id, md5Checksum: r.md5Checksum, modifiedTime: iso(r.modifiedTime), size: String(r.size) }));
	}

	downloadRevisionNow(fileId: string, revisionId: string): ArrayBuffer {
		const revision = this.items.get(fileId)?.revisions.find((r) => r.id === revisionId);
		if (!revision) throw notFound("downloadRevision");
		return toArrayBuffer(revision.bytes);
	}

	/** Ids for files created later with createFile(…, id); taken from the same sequence as server-made ids. */
	generateIdsNow(count: number): string[] {
		return Array.from({ length: count }, () => this.newId());
	}

	renameNow(id: string, name: string): DriveFile {
		const item = this.items.get(id);
		if (!item) throw notFound("rename");
		item.name = name;
		item.modifiedTime = this.clock.now();
		this.changeLog.push(id);
		return this.describe(item);
	}

	/** Missing items count as trashed (the client accepts 404). */
	trashNow(id: string): void {
		const item = this.items.get(id);
		if (!item) return;
		item.trashed = true;
		this.changeLog.push(id);
	}

	untrashNow(id: string): DriveFile {
		const item = this.items.get(id);
		if (!item) throw notFound("untrash");
		item.trashed = false;
		this.changeLog.push(id);
		return this.describe(item);
	}

	// ------------------------------------------------------------------ test helpers

	/** Puts a file straight onto the server (another app, a hostile name…). */
	put(name: string, text: string, parentId: string): DriveItem {
		return this.add(name, parentId, "text/markdown", new TextEncoder().encode(text));
	}

	/** Keeps an item out of the next `listings` folder listings (search lag), however long they take. */
	hideFromListing(id: string, listings: number): void {
		const item = this.items.get(id);
		if (!item) return;
		item.hiddenFor = listings;
		item.hiddenUntil = Infinity;
	}

	/** Keeps a folder out of (or back in) folder search results (search lag). */
	hideFromSearch(id: string, hidden = true): void {
		const item = this.items.get(id);
		if (item) item.hiddenFromSearch = hidden;
	}

	/** The canonical live vault folder Synx/<name>, if any: the oldest over every root, like discovery. */
	vaultFolderId(name = "Vault"): string | undefined {
		return this.vaultFolders(name)[0]?.id;
	}

	/** Every live Synx/<name> folder (exact name), oldest first. */
	vaultFolders(name = "Vault"): DriveItem[] {
		const roots = [...this.items.values()].filter((i) => i.mimeType === FOLDER_MIME && !i.trashed && i.name === ROOT_FOLDER_NAME && i.parents.length === 0);
		return [...this.items.values()]
			.filter((i) => i.mimeType === FOLDER_MIME && !i.trashed && i.name === name && roots.some((r) => i.parents.includes(r.id)))
			.sort((a, b) => a.createdTime - b.createdTime || (a.id < b.id ? -1 : 1));
	}

	/** Non-folder items directly inside `folderId`. */
	filesIn(folderId: string, options: { trashed?: boolean } = {}): DriveItem[] {
		return [...this.items.values()].filter(
			(i) => i.data !== null && i.parents.includes(folderId) && i.trashed === (options.trashed ?? false),
		);
	}

	/** name → text of the live files in the vault folder. */
	vaultFiles(name = "Vault"): Map<string, string> {
		const folder = this.vaultFolderId(name);
		const out = new Map<string, string>();
		if (!folder) return out;
		for (const item of this.filesIn(folder)) out.set(item.name, this.text(item));
		return out;
	}

	text(item: DriveItem): string {
		return decode(item.data ?? new Uint8Array());
	}

	/** Live files in the vault folder with this exact name. */
	byName(name: string, vault = "Vault"): DriveItem[] {
		const folder = this.vaultFolderId(vault);
		return folder ? this.filesIn(folder).filter((i) => i.name === name) : [];
	}

	// ------------------------------------------------------------------ internals

	private newId(): string {
		return `F${String(this.nextId++).padStart(7, "0")}`;
	}

	private add(name: string, parentId: string | null, mimeType: string, data: Uint8Array | null, id?: string): DriveItem {
		const now = this.clock.now();
		const item: DriveItem = {
			id: id ?? this.newId(),
			name,
			mimeType,
			parents: parentId ? [parentId] : [],
			data,
			md5: data ? md5Hex(data) : null,
			createdTime: now,
			modifiedTime: now,
			trashed: false,
			revisions: [],
			hiddenFor: data ? this.listingLag : 0,
			hiddenUntil: now + MAX_SEARCH_LAG_MS,
			hiddenFromSearch: false,
		};
		this.addRevision(item);
		this.items.set(item.id, item);
		this.changeLog.push(item.id);
		return item;
	}

	/** Records the item's current content as its new head revision. */
	private addRevision(item: DriveItem): void {
		if (!item.data || item.md5 === null) return;
		item.revisions.push({
			id: `R${String(this.nextRevision++).padStart(7, "0")}`,
			md5Checksum: item.md5,
			modifiedTime: item.modifiedTime,
			size: item.data.byteLength,
			bytes: new Uint8Array(toArrayBuffer(item.data)),
		});
	}

	private describe(item: DriveItem): DriveFile {
		const file: DriveFile = {
			id: item.id,
			name: item.name,
			mimeType: item.mimeType,
			createdTime: iso(item.createdTime),
			modifiedTime: iso(item.modifiedTime),
			parents: [...item.parents],
			trashed: item.trashed,
		};
		if (item.data) {
			file.size = String(item.data.byteLength);
			if (item.md5 && !(this.omitEmptyMd5 && item.data.byteLength === 0)) file.md5Checksum = item.md5;
			const head = item.revisions.at(-1);
			if (head) file.headRevisionId = head.id;
		}
		return file;
	}
}

/** One device's connection to a shared FakeDrive, with its own faults. */
export class DriveConnection extends DriveApi {
	constructor(private readonly target: FakeDrive) {
		super();
	}

	protected server(): FakeDrive {
		return this.target;
	}

	protected chain(): Faults[] {
		return [this.target.faults, this.faults];
	}
}
