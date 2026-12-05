import type { Logger } from "../util/logger";
import { md5Hex } from "../util/md5";
import type { StoragePort } from "../vault/VaultPort";
import type { BaseEntry } from "./types";

/** Slot format: one JSON header line ({version, generation, checksum}), then the data JSON. */
export const STATE_VERSION = 3;

export interface RemoteBinding {
	rootFolderId: string;
	vaultFolderId: string;
	vaultFolderName: string;
}

/**
 * Who the base belongs to. A base is only meaningful for the device, account,
 * OAuth client and remote folder it was recorded with: reused anywhere else
 * (vault copied with its plugin folder, account switched) it would turn
 * ordinary differences into deletions.
 */
export interface StateIdentity {
	/** Per device + vault, stored outside the vault (never copied with it). */
	installId: string;
	/** Google account (Drive `about.user.permissionId`). */
	permissionId: string;
	/** OAuth client id of the build: `drive.file` visibility is per client. */
	clientId: string;
}

/**
 * A tracked file the user deleted locally whose base entry was then taken over
 * by another file renamed onto the same path. The deletion must still reach
 * Drive, but the path no longer describes it, so it is kept by Drive id.
 */
export interface PendingDeletion {
	/** The local path the deleted file had (for display; another file lives there now). */
	path: string;
	/** Content hash at the last sync: the remote file is trashed only if it still holds it. */
	hash: string;
	/** Drive name at the last sync: renamed elsewhere meanwhile, the file is kept. */
	remoteName: string;
}

/**
 * An upload of a new file whose outcome is unknown (timeout or lost
 * response): the file was created under a Drive id chosen before the request,
 * so the next cycle can look it up by that id instead of guessing by name.
 * Kept until it is resolved; renames and deletions of the local file are
 * applied to it meanwhile.
 */
export interface PendingCreate {
	/** The client-generated Drive id the create was sent with. */
	id: string;
	/** Where the local file lives now (follows local renames). */
	path: string;
	/** MD5 of the content that was uploaded. */
	hash: string;
	/**
	 * The Drive name the create was sent with (the path planned at cycle
	 * start). A file found under another name was renamed on another device:
	 * that rename must be seen as one (K4), not taken for the file's own name.
	 * Defaults to `path` as given to notePendingCreate.
	 */
	createdName?: string;
	/**
	 * The Drive id the path's base entry had when this create was planned (a
	 * re-create after that file vanished): that entry is the same local file,
	 * not another one renamed onto the path.
	 */
	baseId?: string;
	/** The local file was deleted since: a file that did get created is trashed, not adopted. */
	deleted?: boolean;
}

/**
 * An upload into an existing Drive file whose lost-update check (K2) has not
 * completed: recorded before the content is sent, dropped once the check has
 * run (and saved what it found). Kept when the outcome of the upload or the
 * check is unknown, so the check runs later, by Drive id, even after a
 * restart. Several may exist for one file (one per upload).
 */
export interface PendingUpdate {
	/** Unique per record: the Drive id, the time and the content uploaded. */
	key: string;
	/** Drive id of the file uploaded into. */
	id: string;
	/** The local path at upload time (copies of recovered versions go next to the file). */
	path: string;
	/** The head revision assertRemoteUnchanged saw: the version knowingly replaced. */
	seenRevisionId?: string;
	/** Drive's modifiedTime of that version (ms): bounds the search when Drive pruned it. */
	seenModifiedTime: number;
	/** MD5 of the version knowingly replaced. */
	baseMd5: string;
	/** MD5 of the content uploaded (as Drive reported it, once it answered). */
	hash: string;
	/** The revision the upload made, once Drive answered with it. */
	revisionId?: string;
	/** When the record was made (ms): an unresolved one is given up after a while. */
	createdAt: number;
}

/**
 * A trash request on Drive that is out or whose re-check has not completed
 * (K3): another device's edit or rename may have landed just before it, and
 * then the file must come back. Dropped once the file was looked at again.
 */
export interface TrashInFlight {
	id: string;
	/** The content the file was trashed with (null: Drive reported no checksum). */
	hash: string | null;
	/** The Drive name the file was trashed under. */
	remoteName: string;
	createdAt: number;
}

/**
 * A file this device created with damaged content and could not trash yet.
 * It goes to the trash only while it still holds that content and name: once
 * another device has made it a version of its own, it is an ordinary file.
 */
export interface CleanupRecord {
	id: string;
	/** MD5 Drive reported for the damaged content (null: none was reported). */
	hash: string | null;
	/** The Drive name it was created under. */
	name: string;
}

interface StateData {
	identity: StateIdentity | null;
	binding: RemoteBinding | null;
	entries: Record<string, BaseEntry>;
	/** Pending deletions by Drive id (omitted when there are none). */
	deleted?: Record<string, PendingDeletion>;
	/** Creates with an unknown outcome (omitted when there are none). */
	creating?: PendingCreate[];
	/** Damaged creates this device could not trash yet (omitted when there are none). */
	cleanup?: CleanupRecord[];
	/** Uploads whose lost-update check has not completed (omitted when there are none). */
	updating?: PendingUpdate[];
	/** Trash requests whose re-check has not completed (omitted when there are none). */
	trashing?: TrashInFlight[];
}

/**
 * The in-flight journal: just the records of requests that are about to be
 * sent or whose outcome is not settled, written before such a request goes
 * out. Small (a few records) where the whole state can be megabytes.
 */
interface FlightData {
	/** Generation of the last state slot written when this was written: an older journal is stale. */
	stateGeneration: number;
	/** The folder the records belong to. */
	vaultFolderId: string | null;
	creating: PendingCreate[];
	updating: PendingUpdate[];
	trashing: TrashInFlight[];
}

/** First line of a slot file; the data JSON follows on the next line, exactly as checksummed. */
interface SlotHeader {
	version: number;
	generation: number;
	/** MD5 of the UTF-8 bytes of the data JSON. */
	checksum: string;
}

/** A renamed path (or folder prefix), or a local deletion, observed during the current cycle. */
type JournalEntry = { kind: "rename"; from: string; to: string; folder: boolean } | { kind: "delete"; path: string };

const encoder = new TextEncoder();
const HASH_RE = /^[0-9a-f]{32}$/;

/** While a sync cycle runs, changes are saved at most this often (the cycle flushes at its end anyway). */
export const CYCLE_SAVE_MS = 15_000;

const isUnder = (path: string, folder: string): boolean => path.startsWith(`${folder}/`);

function isEntry(value: unknown): value is BaseEntry {
	if (value === null || typeof value !== "object") return false;
	const e = value as Record<string, unknown>;
	return (
		typeof e.id === "string" &&
		e.id.length > 0 &&
		typeof e.hash === "string" &&
		HASH_RE.test(e.hash) &&
		typeof e.size === "number" &&
		Number.isFinite(e.size) &&
		typeof e.mtime === "number" &&
		Number.isFinite(e.mtime) &&
		typeof e.remoteName === "string" &&
		e.remoteName.length > 0
	);
}

function isBinding(value: unknown): value is RemoteBinding {
	if (value === null || typeof value !== "object") return false;
	const b = value as Record<string, unknown>;
	return typeof b.rootFolderId === "string" && typeof b.vaultFolderId === "string" && typeof b.vaultFolderName === "string";
}

/** A stored identity, or null when it is incomplete (the next check then starts afresh). */
function parseIdentity(value: unknown): StateIdentity | null {
	if (value === null || typeof value !== "object") return null;
	const i = value as Record<string, unknown>;
	if (typeof i.installId !== "string" || typeof i.permissionId !== "string" || typeof i.clientId !== "string") return null;
	return { installId: i.installId, permissionId: i.permissionId, clientId: i.clientId };
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isOptionalText = (value: unknown): boolean => value === undefined || isText(value);
const isHash = (value: unknown): value is string => typeof value === "string" && HASH_RE.test(value);

function isPendingCreate(value: unknown): value is PendingCreate {
	if (value === null || typeof value !== "object") return false;
	const c = value as Record<string, unknown>;
	return (
		isText(c.id) &&
		isText(c.path) &&
		isHash(c.hash) &&
		isOptionalText(c.createdName) &&
		isOptionalText(c.baseId) &&
		(c.deleted === undefined || typeof c.deleted === "boolean")
	);
}

/** A stored pending create, copied field by field (nothing unknown is carried along). */
function copyCreate(c: PendingCreate): PendingCreate {
	return {
		id: c.id,
		path: c.path,
		hash: c.hash,
		createdName: c.createdName ?? c.path,
		...(c.baseId !== undefined ? { baseId: c.baseId } : {}),
		...(c.deleted ? { deleted: true } : {}),
	};
}

function isPendingUpdate(value: unknown): value is PendingUpdate {
	if (value === null || typeof value !== "object") return false;
	const u = value as Record<string, unknown>;
	return (
		isText(u.key) &&
		isText(u.id) &&
		isText(u.path) &&
		isOptionalText(u.seenRevisionId) &&
		typeof u.seenModifiedTime === "number" &&
		Number.isFinite(u.seenModifiedTime) &&
		isHash(u.baseMd5) &&
		isHash(u.hash) &&
		isOptionalText(u.revisionId) &&
		typeof u.createdAt === "number" &&
		Number.isFinite(u.createdAt)
	);
}

function copyUpdate(u: PendingUpdate): PendingUpdate {
	return {
		key: u.key,
		id: u.id,
		path: u.path,
		...(u.seenRevisionId !== undefined ? { seenRevisionId: u.seenRevisionId } : {}),
		seenModifiedTime: u.seenModifiedTime,
		baseMd5: u.baseMd5,
		hash: u.hash,
		...(u.revisionId !== undefined ? { revisionId: u.revisionId } : {}),
		createdAt: u.createdAt,
	};
}

function isTrashInFlight(value: unknown): value is TrashInFlight {
	if (value === null || typeof value !== "object") return false;
	const t = value as Record<string, unknown>;
	return isText(t.id) && (t.hash === null || isHash(t.hash)) && isText(t.remoteName) && typeof t.createdAt === "number" && Number.isFinite(t.createdAt);
}

function isCleanupRecord(value: unknown): value is CleanupRecord {
	if (value === null || typeof value !== "object") return false;
	const c = value as Record<string, unknown>;
	return isText(c.id) && (c.hash === null || isHash(c.hash)) && isText(c.name);
}

function isPendingDeletion(value: unknown): value is PendingDeletion {
	if (value === null || typeof value !== "object") return false;
	const d = value as Record<string, unknown>;
	return (
		typeof d.path === "string" &&
		d.path.length > 0 &&
		typeof d.hash === "string" &&
		HASH_RE.test(d.hash) &&
		typeof d.remoteName === "string" &&
		d.remoteName.length > 0
	);
}

/** Retry delays for a failed state write: 2 s, 4 s … capped at 5 min. */
const RETRY_BASE_MS = 2000;
const RETRY_MAX_MS = 5 * 60_000;

export type IdentityCheck = "same" | "new" | "reset";

/**
 * Persistent base state: one entry per synced path, with the invariant that a
 * Drive id belongs to at most one path. Lives in the plugin folder, never in
 * data.json and never in the vault index.
 *
 * Durability: two slots (`<name>.a.json`, `<name>.b.json`) carrying a
 * generation and a checksum. A write always replaces the older slot, so a torn
 * write leaves the previous state intact. If both slots are unreadable, sync
 * restarts from an empty base, which is safe: with no base nothing is ever
 * deleted, equal files are re-adopted by checksum and differing ones become
 * conflict copies.
 *
 * Cost: every write serialises the whole state once (a header line, then the
 * data JSON). Outside cycles changes are debounced; during a cycle (every
 * commit marks the state dirty) they are written at most every CYCLE_SAVE_MS,
 * and the engine flushes when the cycle ends. Losing in-cycle progress in a
 * crash is safe: the next cycle recognises what was done (adopt, forget, or a
 * pending create looked up by id).
 *
 * Commit by planned path: the executor commits results under the path it
 * planned with; renames that happened meanwhile (Obsidian events) are recorded
 * in a per-cycle journal and applied, so a commit never resurrects an old path.
 *
 * A Drive id is tracked by an entry, held as a pending deletion (see
 * PendingDeletion), as a pending create (see PendingCreate) or as a damaged
 * create to clean up: never two of them. Pending updates and trash requests in
 * flight are about files that may be tracked as well.
 *
 * In-flight journal: a create, an upload into an existing file and a trash
 * leave a record that a later cycle needs if their outcome stays unknown.
 * Coalesced in-cycle saves could lose it when the app is killed right after
 * the request was sent, so `persistInFlight()` writes those records alone
 * (two slots `<name>.flight.a.json`/`.b.json`, like the state) before the
 * request goes out: a few hundred bytes instead of the whole state. On load
 * a journal newer than the state slot adds its records.
 */
export class StateStore {
	private entries = new Map<string, BaseEntry>();
	private byId = new Map<string, string>();
	/** Confirmed local deletions displaced from their path by a rename, by Drive id. */
	private deleted = new Map<string, PendingDeletion>();
	/** Creates with an unknown outcome, by Drive id. */
	private creating = new Map<string, PendingCreate>();
	/** Damaged uploads still to be trashed on Drive, by Drive id. */
	private cleanup = new Map<string, CleanupRecord>();
	/** Uploads whose lost-update check has not completed, by record key. */
	private updating = new Map<string, PendingUpdate>();
	/** Trash requests whose re-check has not completed, by Drive id. */
	private trashing = new Map<string, TrashInFlight>();
	private identity: StateIdentity | null = null;
	private binding: RemoteBinding | null = null;
	/** Renames and deletions observed during the current cycle, in order. */
	private journal: JournalEntry[] = [];
	private inCycle = false;

	private generation = 0;
	/** Generation of the newest state slot serialised so far (written or not): what the journal compares with. */
	private serializedGeneration = 0;
	private nextSlot: "a" | "b" = "a";
	private dirty = false;
	private disposed = false;
	private saveTimer: number | null = null;
	private saving: Promise<void> = Promise.resolve();
	/** Consecutive failed writes; drives the retry delay. */
	private writeFailures = 0;

	private flightGeneration = 0;
	private nextFlightSlot: "a" | "b" = "a";
	/** The journal write queued and not started yet: callers arriving meanwhile share it. */
	private flightQueued: Promise<void> | null = null;
	private flightTail: Promise<void> = Promise.resolve();

	constructor(
		private readonly storage: StoragePort,
		/** Path prefix of the slot files, e.g. `<pluginDir>/sync-state`. */
		private readonly basePath: string,
		private readonly logger: Logger,
		private readonly debounceMs = 1000,
	) {}

	private slotPath(slot: "a" | "b"): string {
		return `${this.basePath}.${slot}.json`;
	}

	private flightPath(slot: "a" | "b"): string {
		return `${this.basePath}.flight.${slot}.json`;
	}

	async load(): Promise<void> {
		const candidates: { slot: "a" | "b"; generation: number; data: StateData }[] = [];
		for (const slot of ["a", "b"] as const) {
			const parsed = await this.readSlot(slot);
			if (parsed) candidates.push({ slot, ...parsed });
		}
		candidates.sort((x, y) => y.generation - x.generation);
		const best = candidates[0];
		this.reset();
		const flight = await this.readFlight();
		if (!best) return;
		this.generation = best.generation;
		this.serializedGeneration = best.generation;
		this.nextSlot = best.slot === "a" ? "b" : "a";
		this.identity = parseIdentity(best.data.identity);
		this.binding = isBinding(best.data.binding) ? best.data.binding : null;
		let dropped = 0;
		for (const [path, entry] of Object.entries(best.data.entries ?? {})) {
			if (!isEntry(entry)) {
				dropped++;
				continue;
			}
			const holder = this.byId.get(entry.id);
			if (holder !== undefined) {
				// Invariant repair: keep the first path, drop the duplicate (safe: it re-syncs as untracked).
				dropped++;
				continue;
			}
			this.putRaw(path, { ...entry });
		}
		const deleted: unknown = best.data.deleted;
		if (deleted !== null && typeof deleted === "object") {
			for (const [id, pending] of Object.entries(deleted as Record<string, unknown>)) {
				// A tracked id is never also a pending deletion: the entry wins.
				if (!id || !isPendingDeletion(pending) || this.byId.has(id)) {
					dropped++;
					continue;
				}
				this.deleted.set(id, { path: pending.path, hash: pending.hash, remoteName: pending.remoteName });
			}
		}
		dropped += this.loadInFlight(best.data.creating, best.data.updating, best.data.trashing);
		const cleanup: unknown = best.data.cleanup;
		if (Array.isArray(cleanup)) {
			for (const record of cleanup as unknown[]) {
				if (!isCleanupRecord(record) || this.isClaimed(record.id)) {
					dropped++;
					continue;
				}
				this.cleanup.set(record.id, { id: record.id, hash: record.hash, name: record.name });
			}
		}
		// The journal is newer than this slot when it was written after the slot was
		// serialised (a crash before the next save): its records were sent, or about to be.
		if (flight && flight.data.stateGeneration >= best.generation && flight.data.vaultFolderId === (this.binding?.vaultFolderId ?? null)) {
			const added = this.loadInFlight(flight.data.creating, flight.data.updating, flight.data.trashing, true);
			if (added) this.logger.info("Recovered records of requests that were in flight when Synx last stopped");
			this.dirty = true;
		}
		if (dropped) {
			this.logger.warn(`Dropped ${dropped} invalid sync state entries`);
			this.dirty = true;
		}
	}

	/**
	 * Adds stored in-flight records. Returns how many were invalid, or, with
	 * `merge` (the journal on top of the state), how many were added: records
	 * the state already has are skipped silently there.
	 */
	private loadInFlight(creating: unknown, updating: unknown, trashing: unknown, merge = false): number {
		let count = 0;
		if (Array.isArray(creating)) {
			for (const pending of creating as unknown[]) {
				const valid = isPendingCreate(pending);
				if (valid && merge && this.creating.has(pending.id)) continue;
				if (!valid || this.isClaimed(pending.id)) {
					if (!merge) count++;
					continue;
				}
				this.creating.set(pending.id, copyCreate(pending));
				if (merge) count++;
			}
		}
		if (Array.isArray(updating)) {
			for (const pending of updating as unknown[]) {
				const valid = isPendingUpdate(pending);
				if (valid && merge && this.updating.has(pending.key)) continue;
				if (!valid) {
					if (!merge) count++;
					continue;
				}
				this.updating.set(pending.key, copyUpdate(pending));
				if (merge) count++;
			}
		}
		if (Array.isArray(trashing)) {
			for (const pending of trashing as unknown[]) {
				const valid = isTrashInFlight(pending);
				if (valid && merge && this.trashing.has(pending.id)) continue;
				if (!valid) {
					if (!merge) count++;
					continue;
				}
				this.trashing.set(pending.id, { id: pending.id, hash: pending.hash, remoteName: pending.remoteName, createdAt: pending.createdAt });
				if (merge) count++;
			}
		}
		return count;
	}

	/** Reads one slot file: the header line, then the data JSON exactly as checksummed. */
	private async readChecked(path: string): Promise<{ generation: number; body: unknown } | null> {
		let text: string | null;
		try {
			text = await this.storage.read(path);
		} catch (error) {
			this.logger.warn(`Reading ${path} failed`, error);
			return null;
		}
		if (text === null) return null;
		try {
			// JSON never contains a raw line break, so the first one ends the header.
			const newline = text.indexOf("\n");
			if (newline < 0) throw new Error("malformed slot (no header line)");
			const header = JSON.parse(text.slice(0, newline)) as Partial<SlotHeader>;
			if (header.version !== STATE_VERSION) throw new Error(`unsupported version ${String(header.version)}`);
			if (typeof header.generation !== "number") throw new Error("malformed slot");
			const body = text.slice(newline + 1);
			if (md5Hex(encoder.encode(body)) !== header.checksum) throw new Error("checksum mismatch");
			return { generation: header.generation, body: JSON.parse(body) as unknown };
		} catch (error) {
			this.logger.warn(`Ignoring sync state slot ${path}`, error);
			return null;
		}
	}

	private async readSlot(slot: "a" | "b"): Promise<{ generation: number; data: StateData } | null> {
		const parsed = await this.readChecked(this.slotPath(slot));
		if (!parsed) return null;
		const data = parsed.body as StateData | null;
		if (data === null || typeof data !== "object" || typeof data.entries !== "object") {
			this.logger.warn(`Ignoring sync state slot ${this.slotPath(slot)}: malformed data`);
			return null;
		}
		return { generation: parsed.generation, data };
	}

	/** The newest valid journal slot (and where the next journal write goes). */
	private async readFlight(): Promise<{ generation: number; data: FlightData } | null> {
		let best: { slot: "a" | "b"; generation: number; data: FlightData } | null = null;
		for (const slot of ["a", "b"] as const) {
			const parsed = await this.readChecked(this.flightPath(slot));
			const data = parsed?.body as Partial<FlightData> | null | undefined;
			if (!parsed || data === null || typeof data !== "object" || typeof data.stateGeneration !== "number") continue;
			if (best && best.generation >= parsed.generation) continue;
			best = {
				slot,
				generation: parsed.generation,
				data: {
					stateGeneration: data.stateGeneration,
					vaultFolderId: typeof data.vaultFolderId === "string" ? data.vaultFolderId : null,
					creating: Array.isArray(data.creating) ? data.creating : [],
					updating: Array.isArray(data.updating) ? data.updating : [],
					trashing: Array.isArray(data.trashing) ? data.trashing : [],
				},
			};
		}
		if (!best) return null;
		this.flightGeneration = best.generation;
		this.nextFlightSlot = best.slot === "a" ? "b" : "a";
		return best;
	}

	private reset(): void {
		this.entries = new Map();
		this.byId = new Map();
		this.deleted = new Map();
		this.creating = new Map();
		this.cleanup = new Map();
		this.updating = new Map();
		this.trashing = new Map();
		this.identity = null;
		this.binding = null;
		this.journal = [];
	}

	/** Whether an id is already tracked or held for a deletion (each id has one role). */
	private isClaimed(id: string): boolean {
		return this.byId.has(id) || this.deleted.has(id) || this.creating.has(id) || this.cleanup.has(id);
	}

	/** Drops everything bound to Drive ids (it only makes sense for the old device/account/folder). */
	private dropEntries(): void {
		this.entries.clear();
		this.byId.clear();
		this.deleted.clear();
		this.creating.clear();
		this.cleanup.clear();
		this.updating.clear();
		this.trashing.clear();
	}

	// ------------------------------------------------------------------ identity

	/**
	 * Compares the stored identity with the current one. A mismatch drops the
	 * base (and the binding when the account or OAuth client changed).
	 */
	checkIdentity(current: StateIdentity): IdentityCheck {
		const stored = this.identity;
		if (stored && stored.installId === current.installId && stored.permissionId === current.permissionId && stored.clientId === current.clientId) {
			return "same";
		}
		const hadState = this.entries.size > 0 || this.binding !== null;
		// drive.file visibility is per account and OAuth client: the folder may be invisible now.
		if (stored && (stored.permissionId !== current.permissionId || stored.clientId !== current.clientId)) this.binding = null;
		if (this.entries.size) {
			this.logger.warn(`Sync state belongs to another device, account or OAuth client; dropping ${this.entries.size} base entries`);
		}
		this.dropEntries();
		this.identity = { ...current };
		this.markDirty();
		return stored && hadState ? "reset" : "new";
	}

	// ------------------------------------------------------------------ reads

	get size(): number {
		return this.entries.size;
	}

	snapshot(): ReadonlyMap<string, BaseEntry> {
		return new Map(this.entries);
	}

	get(path: string): BaseEntry | undefined {
		return this.entries.get(path);
	}

	has(path: string): boolean {
		return this.entries.has(path);
	}

	pathOfId(id: string): string | undefined {
		return this.byId.get(id);
	}

	getBinding(): RemoteBinding | null {
		return this.binding;
	}

	/**
	 * Tracked paths inside `folder` (and paths of pending creates there), found
	 * without copying the base: a deleted folder may hold a large part of the vault.
	 */
	pathsUnder(folder: string): string[] {
		const out: string[] = [];
		for (const path of this.entries.keys()) if (isUnder(path, folder)) out.push(path);
		for (const pending of this.creating.values()) if (isUnder(pending.path, folder) && !out.includes(pending.path)) out.push(pending.path);
		return out;
	}

	/** Confirmed local deletions that lost their path to a renamed file, by Drive id (a copy). */
	pendingDeletions(): ReadonlyMap<string, PendingDeletion> {
		return new Map(this.deleted);
	}

	/** Creates whose outcome is still unknown (copies). */
	pendingCreates(): readonly PendingCreate[] {
		return [...this.creating.values()].map((pending) => ({ ...pending }));
	}

	/** Damaged uploads still to be trashed on Drive (copies). */
	cleanups(): readonly CleanupRecord[] {
		return [...this.cleanup.values()].map((record) => ({ ...record }));
	}

	/** Uploads whose lost-update check has not completed, oldest first (copies). */
	pendingUpdates(): readonly PendingUpdate[] {
		return [...this.updating.values()].map(copyUpdate);
	}

	/** Trash requests whose re-check has not completed (copies). */
	trashesInFlight(): readonly TrashInFlight[] {
		return [...this.trashing.values()].map((record) => ({ ...record }));
	}

	// ------------------------------------------------------------------ writes

	private putRaw(path: string, entry: BaseEntry): void {
		const previous = this.entries.get(path);
		if (previous && this.byId.get(previous.id) === path) this.byId.delete(previous.id);
		const holder = this.byId.get(entry.id);
		if (holder !== undefined && holder !== path) this.entries.delete(holder);
		this.entries.set(path, entry);
		this.byId.set(entry.id, path);
		// Tracked again (or adopted): whatever was pending for this id is moot.
		this.deleted.delete(entry.id);
		this.creating.delete(entry.id);
		this.cleanup.delete(entry.id);
	}

	private deleteRaw(path: string): boolean {
		const entry = this.entries.get(path);
		if (!entry) return false;
		this.entries.delete(path);
		if (this.byId.get(entry.id) === path) this.byId.delete(entry.id);
		return true;
	}

	/** Sets the entry at `path` exactly (no journal); enforces one path per id. */
	set(path: string, entry: BaseEntry): void {
		this.putRaw(path, { ...entry });
		this.markDirty();
	}

	delete(path: string): void {
		if (this.deleteRaw(path)) this.markDirty();
	}

	/** Starts a sync cycle: renames and deletions are journaled from here on, and saves are spaced out. */
	beginCycle(): void {
		this.journal = [];
		this.inCycle = true;
	}

	/**
	 * The cycle is over (the engine has flushed): changes are debounced normally
	 * again, and the journal goes (paths given from now on are current paths).
	 */
	endCycle(): void {
		this.inCycle = false;
		this.journal = [];
	}

	/** Journals a step for commits by planned path; outside a cycle there is no plan to follow it. */
	private journalStep(step: JournalEntry): void {
		if (this.inCycle) this.journal.push(step);
	}

	/** Where a path planned at cycle start lives now, following renames observed since. */
	resolvePath(planned: string): string {
		let path = planned;
		for (const step of this.journal) if (step.kind === "rename") path = renamed(path, step);
		return path;
	}

	/** Records the result of an action planned for `plannedPath`. */
	commit(plannedPath: string, entry: BaseEntry): string {
		const path = this.resolvePath(plannedPath);
		this.set(path, entry);
		return path;
	}

	/** Drops the entry planned at `plannedPath`, but only if it still refers to `id` (when given). */
	forget(plannedPath: string, id?: string): void {
		const path = this.resolvePath(plannedPath);
		const entry = this.entries.get(path);
		if (entry && (id === undefined || entry.id === id)) this.delete(path);
	}

	/**
	 * A local rename observed via an Obsidian event. The entry keeps its
	 * remoteName, so the planner sees a pending remote rename.
	 *
	 * Obsidian never renames onto an existing file, so a tracked entry already
	 * at the target belongs to a file the user deleted (its deletion not synced
	 * yet). Overwriting it would leave its Drive file unclaimed: every device
	 * would then see two files with that name and bring the deleted one back.
	 * It is kept as a pending deletion instead, which still reaches Drive.
	 */
	noteRename(from: string, to: string, isFolder: boolean): void {
		const step: JournalEntry = { kind: "rename", from, to, folder: isFolder };
		this.journalStep(step);
		const createsChanged = this.applyToCreates(step);
		const moves: { from: string; to: string; entry: BaseEntry }[] = [];
		if (isFolder) {
			for (const [path, entry] of this.entries) {
				if (isUnder(path, from)) moves.push({ from: path, to: `${to}/${path.slice(from.length + 1)}`, entry });
			}
		} else {
			const entry = this.entries.get(from);
			if (entry) moves.push({ from, to, entry });
		}
		if (!moves.length) {
			if (createsChanged) this.markDirty();
			return;
		}
		for (const move of moves) this.deleteRaw(move.from);
		for (const move of moves) {
			const displaced = this.entries.get(move.to);
			if (displaced && displaced.id !== move.entry.id) {
				this.deleteRaw(move.to);
				this.deleted.set(displaced.id, { path: move.to, hash: displaced.hash, remoteName: displaced.remoteName });
			}
			this.putRaw(move.to, move.entry);
		}
		this.markDirty();
	}

	/**
	 * A local file (or folder) was deleted: a create still pending for it must
	 * not bring it back. Journaled, so a create whose outcome becomes unknown
	 * later in this cycle is marked too.
	 */
	noteLocalDelete(path: string): void {
		const step: JournalEntry = { kind: "delete", path };
		this.journalStep(step);
		if (this.applyToCreates(step)) this.markDirty();
	}

	/** The pending deletion of `id` is done (trashed, or no longer applicable). */
	dropPendingDeletion(id: string): void {
		if (this.deleted.delete(id)) this.markDirty();
	}

	/**
	 * A Drive file that must go to the trash although no entry tracks it: an
	 * upload that did land after all for a local file deleted meanwhile.
	 */
	notePendingDeletion(id: string, deletion: PendingDeletion): void {
		if (this.byId.has(id)) return;
		this.creating.delete(id);
		this.deleted.set(id, { path: deletion.path, hash: deletion.hash, remoteName: deletion.remoteName });
		this.markDirty();
	}

	/**
	 * Records a create whose outcome is unknown. `path` is the path planned at
	 * cycle start (like commit): renames and deletions journaled since are applied.
	 */
	notePendingCreate(pending: PendingCreate): void {
		if (this.isClaimed(pending.id)) return;
		// The name sent is the planned path, before the journal moves the record along.
		const record = copyCreate(pending);
		for (const step of this.journal) applyStep(record, step);
		this.creating.set(record.id, record);
		this.markDirty();
	}

	/** The pending create of `id` is resolved (adopted, trashed, or never happened). */
	dropPendingCreate(id: string): void {
		if (this.creating.delete(id)) this.markDirty();
	}

	/** Records an upload into an existing file before it is sent (see PendingUpdate). */
	notePendingUpdate(update: Omit<PendingUpdate, "key">): PendingUpdate {
		const record = copyUpdate({ ...update, key: `${update.id}@${update.createdAt}:${update.hash}` });
		this.updating.set(record.key, record);
		this.markDirty();
		return copyUpdate(record);
	}

	/** Drive answered the upload: what it holds now (its checksum, the revision it made). */
	amendPendingUpdate(key: string, patch: { hash?: string; revisionId?: string }): void {
		const record = this.updating.get(key);
		if (!record) return;
		if (patch.hash !== undefined && HASH_RE.test(patch.hash)) record.hash = patch.hash;
		if (patch.revisionId) record.revisionId = patch.revisionId;
		this.markDirty();
	}

	/** The lost-update check of this upload has run (or no longer can). */
	dropPendingUpdate(key: string): void {
		if (this.updating.delete(key)) this.markDirty();
	}

	/** Records a trash request before it is sent (see TrashInFlight). */
	noteTrash(record: TrashInFlight): void {
		this.trashing.set(record.id, { id: record.id, hash: record.hash, remoteName: record.remoteName, createdAt: record.createdAt });
		this.markDirty();
	}

	/** The trash of `id` was looked at again (and undone if it hit another device's change). */
	dropTrash(id: string): void {
		if (this.trashing.delete(id)) this.markDirty();
	}

	/** Remembers a damaged upload that still has to be trashed on Drive. */
	noteCleanup(record: CleanupRecord): void {
		if (this.isClaimed(record.id)) return;
		this.cleanup.set(record.id, { id: record.id, hash: record.hash, name: record.name });
		this.markDirty();
	}

	/** The damaged upload `id` is trashed (or gone). */
	dropCleanup(id: string): void {
		if (this.cleanup.delete(id)) this.markDirty();
	}

	/** Applies a rename or deletion to the pending creates; true if any changed. */
	private applyToCreates(step: JournalEntry): boolean {
		let changed = false;
		for (const pending of this.creating.values()) {
			const before = `${pending.path}\u0000${String(pending.deleted)}`;
			applyStep(pending, step);
			if (`${pending.path}\u0000${String(pending.deleted)}` !== before) changed = true;
		}
		return changed;
	}

	/**
	 * Binding to a different remote folder invalidates every entry (ids belong
	 * to the old folder); the same folder under a new name keeps them.
	 */
	setBinding(binding: RemoteBinding | null): void {
		const same = binding !== null && this.binding !== null && binding.vaultFolderId === this.binding.vaultFolderId;
		const held = this.deleted.size + this.creating.size + this.cleanup.size + this.updating.size + this.trashing.size;
		if (!same && (this.entries.size || held)) {
			this.logger.warn(`Remote folder changed; clearing ${this.entries.size} base entries`);
			this.dropEntries();
		}
		this.binding = binding;
		this.markDirty();
	}

	/** Forgets everything except the identity: the next cycle is a safe first sync. */
	clear(): void {
		this.dropEntries();
		this.binding = null;
		this.markDirty();
	}

	// ------------------------------------------------------------------ persistence

	private markDirty(): void {
		this.dirty = true;
		// Mid-cycle every action commits: writing the whole state each second would cost
		// far more than the progress it protects (the cycle flushes at its end).
		this.scheduleSave(this.inCycle ? Math.max(this.debounceMs, CYCLE_SAVE_MS) : this.debounceMs);
	}

	private scheduleSave(delayMs: number): void {
		if (this.saveTimer !== null || this.disposed) return;
		this.saveTimer = window.setTimeout(() => {
			this.saveTimer = null;
			void this.flush().catch((error: unknown) => this.logger.error("Saving sync state failed", error));
		}, delayMs);
	}

	/** Writes pending changes now. Safe to call concurrently. */
	flush(): Promise<void> {
		if (this.saveTimer !== null) {
			window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		this.saving = this.saving.catch(() => undefined).then(() => this.write());
		return this.saving;
	}

	/** Final flush; afterwards the store refuses to write (plugin unloaded). */
	async dispose(): Promise<void> {
		try {
			await this.flush();
		} finally {
			this.disposed = true;
			if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
	}

	/**
	 * Writes the in-flight journal (see the class comment) and resolves once
	 * it is on disk. Call it after recording a request and before sending it.
	 * Concurrent callers share a write that has not started yet. Never
	 * rejects: a failed write is logged and the request goes out anyway (as
	 * without a journal; the state itself still saves its records).
	 */
	persistInFlight(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		if (this.flightQueued) return this.flightQueued;
		const run = this.flightTail.then(async () => {
			// Records added from here on need a write of their own.
			this.flightQueued = null;
			try {
				await this.writeFlight();
			} catch (error) {
				this.logger.warn("Saving the record of a request in flight failed", error);
			}
		});
		this.flightQueued = run;
		this.flightTail = run;
		return run;
	}

	private async writeFlight(): Promise<void> {
		if (this.disposed) return;
		const data: FlightData = {
			stateGeneration: this.serializedGeneration,
			vaultFolderId: this.binding?.vaultFolderId ?? null,
			creating: [...this.creating.values()],
			updating: [...this.updating.values()],
			trashing: [...this.trashing.values()],
		};
		const text = JSON.stringify(data);
		const header: SlotHeader = { version: STATE_VERSION, generation: this.flightGeneration + 1, checksum: md5Hex(encoder.encode(text)) };
		const slot = this.nextFlightSlot;
		await this.storage.write(this.flightPath(slot), `${JSON.stringify(header)}\n${text}`);
		this.flightGeneration = header.generation;
		this.nextFlightSlot = slot === "a" ? "b" : "a";
	}

	private async write(): Promise<void> {
		if (!this.dirty || this.disposed) return;
		this.dirty = false;
		const data: StateData = {
			identity: this.identity,
			binding: this.binding,
			entries: Object.fromEntries(this.entries),
			...(this.deleted.size ? { deleted: Object.fromEntries(this.deleted) } : {}),
			...(this.creating.size ? { creating: [...this.creating.values()] } : {}),
			...(this.cleanup.size ? { cleanup: [...this.cleanup.values()] } : {}),
			...(this.updating.size ? { updating: [...this.updating.values()] } : {}),
			...(this.trashing.size ? { trashing: [...this.trashing.values()] } : {}),
		};
		// Serialised once: the header carries the checksum of exactly these bytes.
		const text = JSON.stringify(data);
		const header: SlotHeader = { version: STATE_VERSION, generation: this.generation + 1, checksum: md5Hex(encoder.encode(text)) };
		// A journal written from now on is newer than this slot; one written before is not.
		this.serializedGeneration = header.generation;
		const slot = this.nextSlot;
		try {
			await this.storage.write(this.slotPath(slot), `${JSON.stringify(header)}\n${text}`);
		} catch (error) {
			this.dirty = true;
			// Retry on its own: idle cycles never flush, and the next change may be far away.
			this.writeFailures++;
			this.scheduleSave(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.writeFailures - 1)));
			throw error;
		}
		this.writeFailures = 0;
		this.generation = header.generation;
		this.nextSlot = slot === "a" ? "b" : "a";
	}
}

/** `path` after a rename: a file rename moves that file, a folder rename everything under the folder. */
function renamed(path: string, step: { from: string; to: string; folder: boolean }): string {
	if (!step.folder) return path === step.from ? step.to : path;
	return isUnder(path, step.from) ? `${step.to}/${path.slice(step.from.length + 1)}` : path;
}

/** Applies one journaled rename or deletion to a pending create. */
function applyStep(pending: PendingCreate, step: JournalEntry): void {
	if (step.kind === "delete") {
		if (pending.path === step.path || isUnder(pending.path, step.path)) pending.deleted = true;
		return;
	}
	const next = renamed(pending.path, step);
	if (next !== pending.path) {
		pending.path = next;
		return;
	}
	// Obsidian never renames onto an existing file: another file taking this path means
	// the created one is gone (deleted without an event we heard).
	if (!step.folder && step.to === pending.path) pending.deleted = true;
}
