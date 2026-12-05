import type { DriveAbout, DriveClient, DriveFile } from "../drive/DriveClient";
import { FOLDER_MIME } from "../drive/mime";
import { SyncError, toSyncError } from "../net/errors";
import { effectiveRemoteName } from "../settings/values";
import type { Logger } from "../util/logger";
import { checkRemotePath, foldCase, normalizeVaultPath } from "../util/paths";
import type { VaultPort } from "../vault/VaultPort";
import { Executor, type ActionFailure, type ExecutionResult } from "./Executor";
import type { LocalScanner } from "./LocalScanner";
import { plan, type RemoteNameResolution } from "./planner";
import { ABORT_KINDS, IdPool, driveTime, isLiveIn, md5Of } from "./remote";
import { isVaultFolderGone, type RefreshResult, type RemoteIndex } from "./RemoteIndex";
import type { PendingDeletion, RemoteBinding, StateStore } from "./StateStore";
import type { Action, ActionType, ConflictRecord, PlanWarning, RemoteFile } from "./types";

/**
 * Name of the shared root folder on Drive. Synx has its own OAuth client, and
 * `drive.file` only shows a client its own files, so the old plugin's
 * "obsidian" folder is invisible here anyway (PLAN A22).
 */
export const ROOT_FOLDER_NAME = "Synx";

export interface EngineConfig {
	/** Local vault name; the remote folder name unless overridden. */
	vaultName: string;
	remoteVaultName: string;
	/** User + built-in exclusions, attachment eligibility included. */
	isExcluded: (path: string) => boolean;
	maxFileSize: number;
	confirmMassDeletion: boolean;
	windowsPaths: boolean;
	/** OAuth client id of the build: part of the state identity (drive.file visibility is per client). */
	clientId: string;
	/**
	 * The existing remote folder the user agreed to sync this vault with (SEC-M3).
	 * Without it, a first link to a folder that holds files while the vault holds
	 * files too stops with reason "confirm-join" and syncs nothing.
	 */
	joinApprovedFolderId: string | null;
}

export type DeletionAction = Extract<Action, { type: "delete-local" | "delete-remote" }>;

export interface CycleResult {
	/** Nothing changed anywhere: scan and plan were skipped. */
	idle: boolean;
	counts: Partial<Record<ActionType, number>>;
	/** Conflict copies made this cycle (see ConflictKind for which version each one holds). */
	conflicts: ConflictRecord[];
	warnings: PlanWarning[];
	/** Deletions held back for the user's decision (mass deletion or incomplete snapshot). */
	heldDeletions: DeletionAction[];
	/** Why deletions are held, when they are. */
	holdReason: "mass-deletion" | "incomplete-snapshot" | null;
	tooLarge: string[];
	/** Run another cycle soon: this one executed actions or left work for the next one. */
	followUp: boolean;
	/**
	 * Remote deletions wait for a listing that confirms the remote index (the
	 * first listing after a start may lag behind): a cycle from this time (ms)
	 * can apply them. Null when nothing waits for it. Unlike `followUp` this is
	 * worth a cycle even with automatic sync off: it finishes a sync the user started.
	 * Also set with `joinPending`: the cycle from then decides the first link.
	 */
	confirmDueAt: number | null;
	/**
	 * Nothing was synced: this is the first link to an existing folder, and its
	 * first listing came back empty. Search lags, so that proves nothing (the
	 * folder may hold another vault's files); a listing from `confirmDueAt` on
	 * tells whether it is empty (then the link proceeds) or not (then the user
	 * is asked, reason "confirm-join").
	 */
	joinPending?: boolean;
}

/**
 * Where this vault stands on Google Drive, as `SyncEngine.inspect` and the
 * folder link see it.
 * - `linked`: this device syncs with the folder already.
 * - `missing`: there is no folder for this vault yet.
 * - `exists`: a folder for this vault exists and holds `files` files (0 only
 *   once a listing confirmed it is empty).
 * - `checking`: a folder exists, but its first listing came back empty, which
 *   proves nothing yet (search lags); ask again from `dueAt`.
 */
export type RemoteInspection =
	| { kind: "linked"; name: string }
	| { kind: "missing"; name: string }
	| { kind: "exists"; name: string; folderId: string; files: number; createdTime: string }
	| { kind: "checking"; name: string; dueAt: number };

/** Locks of abandoned requests (see EngineDeps.locks). */
export class LockRegistry {
	readonly paths = new Map<string, Lock>();
	readonly ids = new Map<string, Lock>();
	/** A lock settled since an engine last looked: the request may have changed the remote file. */
	settled = false;
}

export interface EngineDeps {
	vault: VaultPort;
	drive: DriveClient;
	state: StateStore;
	remote: RemoteIndex;
	scanner: LocalScanner;
	logger: Logger;
	/** Per device + vault, stored outside the vault. */
	installId: string;
	isHot: (path: string) => boolean;
	expectEvent: (path: string) => void;
	now?: () => number;
	/**
	 * Where locks of abandoned requests live. Defaults to a registry shared by
	 * every plugin instance of this vault in this window, so a reloaded plugin
	 * still waits for requests the previous instance gave up on (DL-30).
	 */
	locks?: LockRegistry;
}

export interface FileProblem {
	path: string;
	kind: "failing" | "loop";
	count: number;
	retryAt: number;
	message: string;
}

interface FailureRecord {
	count: number;
	retryAt: number;
	error: SyncError;
}

/** A path or id kept untouched while an abandoned request may still land. */
interface Lock {
	done: Promise<void>;
	/** Given up on after this: a request still pending then is assumed dead. */
	until: number;
}

interface Candidate {
	root: string;
	vault: DriveFile;
}

type PendingAction = Extract<DeletionAction, { type: "delete-remote" }>;

/** Deletions beyond this need confirmation: ≥ MIN and ≥ RATIO of tracked files, or ≥ ABS. */
const MASS_DELETE = { min: 10, ratio: 0.1, abs: 50 } as const;
/**
 * I4: a side on which more than RATIO of the tracked files are missing is a
 * suspect snapshot (index not loaded, files evicted, listing truncated), as
 * long as at least MIN files are missing (a single deletion is never suspect).
 */
const SNAPSHOT_GUARD = { minMissing: 3, ratio: 0.5 } as const;
/** A file missing locally counts as deleted only after this long without an event. */
const MISSING_CONFIRM_MS = 60_000;
/** Without any local event, still scan the vault this often. */
const LOCAL_RESCAN_MS = 10 * 60_000;
/** Loop detection: an upload this soon after a download of the same file is one round. */
const LOOP = { windowMs: 30_000, rounds: 3, periodMs: 3_600_000, quarantineMs: 3_600_000 } as const;
/** Look for the canonical (oldest) remote vault folder again this often while bound. */
const REDISCOVER_MS = 30 * 60_000;
/** A request abandoned after a timeout that has not finished after this long is assumed dead… */
export const LOCK_MAX_MS = 15 * 60_000;
/** …or, for a request given longer than that, this long after its own time budget. */
const LOCK_GRACE_MS = 5 * 60_000;
/** A single 5xx on the same file that stopped this many cycles in a row is charged to that file. */
const LONE_SERVER_CHARGE_AFTER = 2;
/**
 * A pending deletion whose trash failed this many times in a row is given up:
 * it would otherwise keep the name it blocks (the file renamed onto its path)
 * from reaching Drive for good. The file stays on Drive.
 */
const DELETION_MAX_ATTEMPTS = 5;
/**
 * An upload's lost-update check (K2) that cannot be completed is given up
 * after this long. Drive keeps replaced versions for 30 days, so a check
 * this late still finds them; one failing all that time never will.
 */
const UPDATE_CHECK_MAX_MS = 7 * 24 * 3_600_000;

/**
 * Thrown by bind while a first link waits for a listing that can tell
 * whether the folder holds files (see CycleResult.joinPending).
 */
export class JoinCheckPending extends Error {
	constructor(readonly dueAt: number) {
		super("Waiting for a listing that confirms whether the remote folder holds files");
	}
}

function isMassDeletion(count: number, tracked: number): boolean {
	return count >= MASS_DELETE.abs || (count >= MASS_DELETE.min && count >= tracked * MASS_DELETE.ratio);
}

export function deletionKey(action: DeletionAction): string {
	return action.type === "delete-local"
		? `local:${action.path}:${action.local.hash ?? ""}`
		: `remote:${action.remote.id}:${action.remote.md5}`;
}

const isDeletion = (a: Action): a is DeletionAction => a.type === "delete-local" || a.type === "delete-remote";
const exactName = (a: string, b: string): boolean => a.normalize("NFC") === b.normalize("NFC");
const isLiveFolder = (file: DriveFile | null): file is DriveFile =>
	file !== null && !file.trashed && (file.mimeType === undefined || file.mimeType === FOLDER_MIME);
/** Retry delay after the `count`-th failure in a row: 30 s, 1 min, 2 min … capped at 1 h. */
const failureDelay = (count: number): number => Math.min(3_600_000, 30_000 * 2 ** (count - 1));

const LOCKS_KEY = "__synxLocks";
/** The lock registry of one vault on this device, shared across plugin reloads in this window. */
function sharedLockRegistry(installId: string): LockRegistry {
	const holder = window as unknown as Record<string, Map<string, LockRegistry> | undefined>;
	const all = holder[LOCKS_KEY] ?? new Map<string, LockRegistry>();
	holder[LOCKS_KEY] = all;
	let registry = all.get(installId);
	if (!registry) {
		registry = new LockRegistry();
		all.set(installId, registry);
	}
	return registry;
}

/** Runs sync cycles: snapshot both sides, plan, guard, execute, persist. */
export class SyncEngine {
	private readonly now: () => number;
	private readonly failures = new Map<string, FailureRecord>();
	/** Failed trashes of pending deletions, by Drive id: their path belongs to another file now. */
	private readonly deletionFailures = new Map<string, FailureRecord & { path: string }>();
	/** Approved deletion keys; kept until the deletion ran or is no longer planned. */
	private readonly approved = new Set<string>();
	private readonly locks: LockRegistry;
	/** Local deletions seen as Obsidian events this session. */
	private readonly observedDeletes = new Set<string>();
	/** Tracked paths missing from the local snapshot, and since when. */
	private readonly missingSince = new Map<string, number>();
	/** Loop detection. */
	private readonly lastDownload = new Map<string, number>();
	private readonly loopRounds = new Map<string, number[]>();
	private readonly quarantine = new Map<string, number>();
	/**
	 * Drive ids generated ahead for new files. Owned here, not by the executor
	 * (one per cycle): ids fetched in one cycle are not wasted by the next.
	 */
	private ids: IdPool;
	/** The path whose lone 5xx stopped the last cycles, and how many in a row. */
	private loneServer: { path: string; count: number } | null = null;
	/** Plan warnings last written to the log (they repeat every cycle while their cause stays). */
	private loggedWarnings = "";
	/** Versions recovered by lost-update checks before the plan, not reported in a result yet. */
	private readonly recovered: ConflictRecord[] = [];
	/** Retry backoff of follow-up checks that failed ("update:<key>", "trash:<id>"). */
	private readonly settleFailures = new Map<string, { count: number; retryAt: number }>();

	private account: DriveAbout | null = null;
	private bindingVerified = false;
	/** Re-run folder discovery at the next bind (session start, name change, twin seen…). */
	private discoveryDue = true;
	private lastDiscovery = 0;
	private stopFlag = false;
	private localDirty = true;
	private pendingWork = true;
	private lastLocalScan = 0;
	private fullScanNeeded = false;

	constructor(private readonly deps: EngineDeps) {
		this.now = deps.now ?? Date.now;
		this.locks = deps.locks ?? sharedLockRegistry(deps.installId);
		this.ids = new IdPool(deps.drive);
	}

	// ------------------------------------------------------------------ inputs from the plugin

	/** Any vault event: the next cycle must scan. */
	markLocalDirty(): void {
		this.localDirty = true;
	}

	/** A delete event for `path` (confirms a local deletion immediately). */
	noteLocalDelete(path: string): void {
		this.observedDeletes.add(path);
		// A create of this file whose outcome is still unknown must not bring it back.
		this.deps.state.noteLocalDelete(path);
		this.localDirty = true;
	}

	/** Makes an in-flight cycle stop between actions. */
	requestStop(): void {
		this.stopFlag = true;
	}

	/** True between requestStop() and the start of the next cycle (lets Drive calls give up retrying). */
	get stopRequested(): boolean {
		return this.stopFlag;
	}

	/** Signed in with another account (or the sync state was reset): re-check identity and binding. */
	resetSession(): void {
		this.account = null;
		this.bindingVerified = false;
		this.discoveryDue = true;
		this.deps.remote.reset();
		this.pendingWork = true;
		this.forgetSessionRecords();
		// Generated ids belong to the account that generated them.
		this.ids = new IdPool(this.deps.drive);
	}

	/**
	 * The remote vault name setting changed: look the folder up again. Nothing
	 * is dropped here: a name that still leads to the bound folder keeps the
	 * whole sync state; only binding to another folder resets it (in bind).
	 */
	resetBinding(): void {
		this.bindingVerified = false;
		this.discoveryDue = true;
		this.pendingWork = true;
	}

	get signedInAs(): DriveAbout | null {
		return this.account;
	}

	problems(): FileProblem[] {
		const out: FileProblem[] = [];
		for (const [path, f] of this.failures) {
			out.push({ path, kind: "failing", count: f.count, retryAt: f.retryAt, message: f.error.message });
		}
		for (const f of this.deletionFailures.values()) {
			const message = `Moving the deleted file to the Google Drive trash failed: ${f.error.message}`;
			out.push({ path: f.path, kind: "failing", count: f.count, retryAt: f.retryAt, message });
		}
		for (const [path, until] of this.quarantine) {
			out.push({ path, kind: "loop", count: LOOP.rounds, retryAt: until, message: "Another plugin or app keeps changing this file after each download" });
		}
		for (const [path, lock] of this.locks.paths) {
			if (this.failures.has(path)) continue;
			out.push({ path, kind: "failing", count: 1, retryAt: lock.until, message: "Waiting for an earlier request to Google Drive to finish" });
		}
		return out;
	}

	/** Retry everything now (user action). */
	clearProblems(path?: string): void {
		if (path === undefined) {
			this.failures.clear();
			this.deletionFailures.clear();
			this.settleFailures.clear();
			this.quarantine.clear();
			this.loopRounds.clear();
		} else {
			this.failures.delete(path);
			for (const [id, f] of this.deletionFailures) if (f.path === path) this.deletionFailures.delete(id);
			this.quarantine.delete(path);
			this.loopRounds.delete(path);
		}
		this.pendingWork = true;
	}

	approveDeletions(actions: readonly DeletionAction[]): void {
		for (const action of actions) this.approved.add(deletionKey(action));
		this.pendingWork = true;
	}

	/** Undo held deletions: files deleted on one side come back from the other. */
	restoreDeletions(actions: readonly DeletionAction[]): void {
		const { state } = this.deps;
		for (const action of actions) {
			this.approved.delete(deletionKey(action));
			// A delete-remote whose base entry recorded another id (merged into a keeper this
			// cycle) is forgotten under that id, as the executor does when it carries it out.
			const id = action.type === "delete-local" ? action.id || undefined : (action.baseId ?? action.remote.id);
			if (action.type === "delete-remote") {
				state.dropPendingDeletion(action.remote.id);
				this.deletionFailures.delete(action.remote.id);
			}
			state.forget(action.path, id);
			this.observedDeletes.delete(action.path);
			this.missingSince.delete(action.path);
		}
		this.pendingWork = true;
	}

	/** Per-session bookkeeping that means nothing for another account or folder. */
	private forgetSessionRecords(): void {
		this.failures.clear();
		this.deletionFailures.clear();
		this.settleFailures.clear();
		this.approved.clear();
		this.quarantine.clear();
		this.loopRounds.clear();
		this.lastDownload.clear();
		this.loneServer = null;
	}

	// ------------------------------------------------------------------ binding

	private async ensureIdentity(config: EngineConfig): Promise<void> {
		if (this.account) return;
		const account = await this.deps.drive.about();
		const check = this.deps.state.checkIdentity({
			installId: this.deps.installId,
			permissionId: account.permissionId,
			clientId: config.clientId,
		});
		if (check === "reset") {
			this.deps.logger.warn("Sync state was recorded elsewhere (another device, account or OAuth client); starting a safe first sync");
			this.deps.remote.reset();
			this.bindingVerified = false;
			this.discoveryDue = true;
		}
		this.account = account;
	}

	/**
	 * Finds (or, with `create`, creates) the remote vault folder.
	 *
	 * Every device must end up in the same folder, so the choice is
	 * deterministic: the oldest live "Synx/<name>" folder (createdTime, then id).
	 * Search lags, so two devices can create twins at the same time or not see
	 * each other's folder yet; discovery therefore runs again at every session
	 * start, every REDISCOVER_MS and whenever the change feed shows a twin, and
	 * moves to an older twin when one turns up. Moving only ever goes to an
	 * older folder (the bound one is always a candidate), so devices cannot
	 * ping-pong; the move is a safe first sync (no base, nothing deleted).
	 *
	 * The first link of a vault that holds files to an existing folder that
	 * holds files too is the user's decision (another vault may share the
	 * name): it throws reason "confirm-join" until `joinApprovedFolderId` names
	 * that folder.
	 */
	async bind(config: EngineConfig, create: boolean): Promise<RemoteBinding> {
		await this.ensureIdentity(config);
		const { drive, state, logger } = this.deps;
		const name = effectiveRemoteName(config.remoteVaultName, config.vaultName);
		const current = state.getBinding();
		const sameName = current !== null && current.vaultFolderName === name;
		const due = this.discoveryDue || this.now() - this.lastDiscovery >= REDISCOVER_MS;
		if (current && sameName && this.bindingVerified && !due && !create) return current;

		// The bound folder is checked by id: search may not show it yet, or still show it trashed.
		let bound: Candidate | null = null;
		if (current && sameName) {
			const folder = await drive.getFile(current.vaultFolderId);
			if (isLiveFolder(folder)) bound = { root: folder.parents?.[0] ?? current.rootFolderId, vault: folder };
			else logger.warn(`The folder "${ROOT_FOLDER_NAME}/${name}" on Google Drive is gone; looking for it again`);
		}
		let found = await this.discover(name, bound);
		this.discoveryDue = false;
		this.lastDiscovery = this.now();
		let created = false;
		if (!found) {
			if (!create) {
				const message =
					current && sameName
						? `The folder "${ROOT_FOLDER_NAME}/${name}" on Google Drive was deleted or moved to the trash`
						: `No vault named "${name}" on Google Drive`;
				throw new SyncError("config", message, { reason: "remote-vault-missing" });
			}
			found = await this.createVaultFolder(name);
			created = true;
		}
		if (!current && !created && config.joinApprovedFolderId !== found.vault.id) await this.confirmJoin(config, name, found, create);

		const binding: RemoteBinding = { rootFolderId: found.root, vaultFolderId: found.vault.id, vaultFolderName: name };
		if (current?.vaultFolderId !== binding.vaultFolderId) {
			if (bound) logger.warn(`An older "${ROOT_FOLDER_NAME}/${name}" folder exists on Google Drive; syncing with it from now on (safe first sync)`);
			// (The remote index resets itself when it is refreshed for another folder.)
			this.pendingWork = true;
			if (current) this.forgetSessionRecords();
		}
		if (!current || current.vaultFolderId !== binding.vaultFolderId || current.vaultFolderName !== name || current.rootFolderId !== binding.rootFolderId) {
			// Keeps the base when only the name changed (same folder id), drops it otherwise.
			state.setBinding(binding);
			await state.flush().catch((error: unknown) => logger.error("Saving sync state failed", error));
		}
		this.bindingVerified = true;
		return binding;
	}

	/**
	 * Where this vault stands on Google Drive, without linking or creating
	 * anything. The move from Google Drive Sync decides from it whether this is
	 * the first device to move (no folder, or an empty one) or another device
	 * moved already (the folder holds files). Lists a found folder through the
	 * remote index, like `confirmJoin`, so the cycle after a link does not list
	 * it again.
	 */
	async inspect(config: EngineConfig): Promise<RemoteInspection> {
		await this.ensureIdentity(config);
		const { drive, state, remote } = this.deps;
		const name = effectiveRemoteName(config.remoteVaultName, config.vaultName);
		const current = state.getBinding();
		if (current && current.vaultFolderName === name && isLiveFolder(await drive.getFile(current.vaultFolderId))) return { kind: "linked", name };
		const found = await this.discover(name, null);
		if (!found) return { kind: "missing", name };
		await remote.refresh(found.vault.id, name);
		const files = remote.size;
		const dueAt = remote.confirmableAt;
		if (files === 0 && !remote.confirmed && dueAt !== null) return { kind: "checking", name, dueAt };
		return { kind: "exists", name, folderId: found.vault.id, files, createdTime: found.vault.createdTime ?? "" };
	}

	/**
	 * Stops a first link that would merge two sets of files the user may not
	 * know belong together: this vault has files, and so does the folder.
	 * Lists the folder through the remote index, so the cycle that follows an
	 * approval does not list it again.
	 *
	 * An empty listing proves nothing while it is unconfirmed (search lags: the
	 * folder may hold another vault's files that it does not show yet). A
	 * cycle then links nothing and waits for a listing that can confirm it
	 * (JoinCheckPending); a link the user asked for (`create`) asks instead of
	 * making them wait.
	 */
	private async confirmJoin(config: EngineConfig, name: string, found: Candidate, create: boolean): Promise<void> {
		const local = this.deps.vault.listFiles().some((file) => !config.isExcluded(file.path));
		if (!local) return;
		const { remote } = this.deps;
		await remote.refresh(found.vault.id, name);
		const files = remote.size;
		const details = { folderId: found.vault.id, name, createdTime: found.vault.createdTime ?? "", files };
		if (files === 0) {
			if (remote.confirmed) return;
			const dueAt = remote.confirmableAt;
			if (!create && dueAt !== null) throw new JoinCheckPending(dueAt);
			throw new SyncError(
				"config",
				`"${ROOT_FOLDER_NAME}/${name}" already exists on Google Drive, and Google Drive cannot tell yet whether it holds files; confirm that this vault should sync with it`,
				{ reason: "confirm-join", details },
			);
		}
		throw new SyncError(
			"config",
			`"${ROOT_FOLDER_NAME}/${name}" already exists on Google Drive and holds ${files} files; confirm that this vault should sync with it`,
			{ reason: "confirm-join", details },
		);
	}

	/** Root folders named exactly ROOT_FOLDER_NAME, oldest first (a vault named like the root is not a root). */
	private async findRoots(): Promise<DriveFile[]> {
		const all = (await this.deps.drive.findFolders(ROOT_FOLDER_NAME, null)).filter((f) => exactName(f.name, ROOT_FOLDER_NAME));
		const ids = new Set(all.map((f) => f.id));
		return all.filter((f) => !f.parents?.some((p) => ids.has(p))).sort(compareCreated);
	}

	/** The canonical folder: the oldest live "<root>/<name>" over every root, the bound one included. */
	private async discover(name: string, bound: Candidate | null): Promise<Candidate | null> {
		const { drive, logger } = this.deps;
		const candidates: Candidate[] = bound ? [bound] : [];
		for (const root of await this.findRoots()) {
			for (const vault of await drive.findFolders(name, root.id)) {
				// Drive's `name =` may ignore letter case: only the exact name is this vault.
				if (!exactName(vault.name, name) || candidates.some((c) => c.vault.id === vault.id)) continue;
				candidates.push({ root: root.id, vault });
			}
		}
		candidates.sort((a, b) => compareCreated(a.vault, b.vault));
		if (candidates.length > 1) logger.warn(`Found ${candidates.length} folders "${ROOT_FOLDER_NAME}/${name}" on Google Drive; using the oldest`);
		for (const candidate of candidates) {
			if (candidate === bound) return candidate;
			// Search may still list a folder that was just trashed or moved.
			const folder = await drive.getFile(candidate.vault.id);
			if (isLiveFolder(folder) && (folder.parents === undefined || folder.parents.includes(candidate.root))) {
				return { root: candidate.root, vault: folder };
			}
		}
		return null;
	}

	private async createVaultFolder(name: string): Promise<Candidate> {
		const { drive, logger } = this.deps;
		let root: DriveFile | null = null;
		for (const candidate of await this.findRoots()) {
			const folder = await drive.getFile(candidate.id);
			if (isLiveFolder(folder)) {
				root = folder;
				break;
			}
		}
		root ??= await this.createOnce(ROOT_FOLDER_NAME, null);
		const vault = await this.createOnce(name, root.id);
		logger.info(`Created remote vault folder "${ROOT_FOLDER_NAME}/${name}"`);
		return { root: root.id, vault };
	}

	/**
	 * Creates a folder, then yields to an older twin created concurrently by
	 * another device. Only an older one: if both devices yielded to whatever
	 * twin they happened to see (search lags differently), both could trash
	 * their own folder and bind to the other's trashed one.
	 */
	private async createOnce(name: string, parentId: string | null): Promise<DriveFile> {
		const { drive, logger } = this.deps;
		const created = await drive.createFolder(name, parentId);
		const twins = parentId === null ? await this.findRoots() : (await drive.findFolders(name, parentId)).filter((f) => exactName(f.name, name));
		const oldest = [created, ...twins.filter((t) => t.id !== created.id)].sort(compareCreated)[0];
		if (oldest && oldest.id !== created.id) {
			const twin = await drive.getFile(oldest.id);
			if (isLiveFolder(twin)) {
				// An empty folder left behind is harmless; discovery never prefers it (it is newer).
				await drive.trash(created.id).catch((error: unknown) => logger.warn(`Removing the redundant folder "${name}" failed`, error));
				return twin;
			}
		}
		return created;
	}

	/**
	 * Brings the remote index up to date. When the bound folder turns out to be
	 * gone, or the feed shows a same-named twin, the folder is looked up again
	 * right away (bind reports needs-setup if there is none any more).
	 */
	private async refreshRemote(config: EngineConfig, binding: RemoteBinding): Promise<{ binding: RemoteBinding; refreshed: RefreshResult }> {
		const { remote } = this.deps;
		let refreshed: RefreshResult;
		try {
			refreshed = await remote.refresh(binding.vaultFolderId, binding.vaultFolderName);
		} catch (error) {
			if (!isVaultFolderGone(error)) throw error;
			this.bindingVerified = false;
			this.discoveryDue = true;
			remote.reset();
			const next = await this.bind(config, false);
			return { binding: next, refreshed: await remote.refresh(next.vaultFolderId, next.vaultFolderName) };
		}
		if (!remote.takeTwinHint()) return { binding, refreshed };
		this.discoveryDue = true;
		const next = await this.bind(config, false);
		if (next.vaultFolderId === binding.vaultFolderId) return { binding, refreshed };
		return { binding: next, refreshed: await remote.refresh(next.vaultFolderId, next.vaultFolderName) };
	}

	// ------------------------------------------------------------------ the cycle

	async runCycle(config: EngineConfig, onProgress: (done: number, total: number) => void = () => {}): Promise<CycleResult> {
		const started = this.now();
		this.stopFlag = false;
		const { state, remote } = this.deps;
		if (this.locks.settled) {
			// An abandoned request finished (maybe under an earlier plugin instance): it may
			// have changed the remote file after all.
			this.locks.settled = false;
			this.pendingWork = true;
			this.fullScanNeeded = true;
		}

		let binding: RemoteBinding;
		try {
			binding = await this.bind(config, false);
		} catch (error) {
			if (!(error instanceof JoinCheckPending)) throw error;
			this.deps.logger.debug(error.message);
			return { ...emptyCycle(), joinPending: true, confirmDueAt: error.dueAt };
		}
		this.expireLocks(started);
		if (this.fullScanNeeded) {
			remote.requestFullScan();
			this.fullScanNeeded = false;
		}
		let refreshed: RefreshResult;
		try {
			({ binding, refreshed } = await this.refreshRemote(config, binding));
		} catch (error) {
			// Drive itself is failing: a lone 5xx of a file proves nothing about that file.
			this.loneServer = null;
			throw error;
		}
		const executor = this.executor(binding.vaultFolderId);
		// Requests whose outcome or follow-up check is not settled, oldest kind first: each
		// may change what the plan must be (a file restored, a create that did land…).
		const unsettledTrashes = await this.settleTrashes(started);
		const unsettled = await this.settleUnknownUploads(binding.vaultFolderId, executor);
		await this.settlePendingUpdates(executor, started);

		// Idle fast path: nothing happened on either side and nothing is pending. A full listing
		// always counts as news: it is the safety net for what the feed never reported, and it
		// may have turned up a deletion (its count is the folder's size, 0 once the last file went).
		const localDue = this.localDirty || started - this.lastLocalScan >= LOCAL_RESCAN_MS;
		// (A trash still unsettled needs no plan: it only keeps its file out of one.)
		const quiet = !refreshed.fullScan && refreshed.changed === 0 && !unsettled.ids.size && !this.recovered.length;
		if (!localDue && quiet && !this.pendingWork) {
			return { ...emptyCycle(), idle: true };
		}
		this.localDirty = false;
		state.beginCycle();
		try {
			return await this.cycle(config, binding, executor, { ...unsettled, frozenIds: unsettledTrashes }, started, onProgress);
		} finally {
			state.endCycle();
		}
	}

	/** The executor of one cycle (the settling before the plan uses it too). */
	private executor(folderId: string): Executor {
		const { vault, state, scanner, logger } = this.deps;
		return new Executor({
			vault,
			drive: this.deps.drive,
			state,
			scanner,
			logger,
			folderId,
			isHot: this.deps.isHot,
			expectEvent: this.deps.expectEvent,
			// budgetMs: for a request given more time than the default lock bound (K8).
			lock: (path: string, id: string | null, settled: Promise<void>, budgetMs?: number) => this.lock(path, id, settled, budgetMs),
			isLocked: (id) => this.locks.ids.has(id),
			takeId: () => this.ids.take(),
			requestFullScan: () => {
				this.fullScanNeeded = true;
			},
			shouldStop: () => this.stopFlag,
			now: this.now,
		});
	}

	private async cycle(
		config: EngineConfig,
		binding: RemoteBinding,
		executor: Executor,
		unsettled: { ids: ReadonlySet<string>; paths: ReadonlySet<string>; trashed: ReadonlySet<string>; frozenIds: ReadonlySet<string> },
		started: number,
		onProgress: (done: number, total: number) => void,
	): Promise<CycleResult> {
		const { state, remote, scanner, logger, vault } = this.deps;
		const remoteAll = remote.snapshot();
		const base = state.snapshot();
		const rules = { configDir: vault.configDir, windows: config.windowsPaths };
		const resolveRemoteName = (name: string): RemoteNameResolution => checkRemotePath(name, rules);

		// Confirmed local deletions displaced by a rename (StateStore.noteRename): handled by id
		// below and hidden from the planner, which would otherwise take them for new files. So
		// are uploads whose outcome is not settled yet: they belong to a local file already,
		// and damaged uploads trashed just now (the snapshot was taken before).
		const pending = this.pendingDeletions(remoteAll, config, remote.confirmed, started, resolveRemoteName);
		const hidden = new Set([...pending.hidden.keys(), ...unsettled.ids, ...unsettled.trashed]);
		const remoteFiles = hidden.size ? new Map([...remoteAll].filter(([id]) => !hidden.has(id))) : remoteAll;

		// Sizes that make hashing an untracked local file worthwhile.
		const remoteSizes = new Map<string, Set<number>>();
		for (const file of remoteFiles.values()) {
			const res = resolveRemoteName(file.name);
			if (!res.ok) continue;
			const key = foldCase(res.path);
			const sizes = remoteSizes.get(key) ?? new Set<number>();
			sizes.add(file.size);
			remoteSizes.set(key, sizes);
		}
		let missingBaseSizes: Set<number> | null = null;
		const scan = await scanner.scan(base, {
			isExcluded: config.isExcluded,
			maxFileSize: config.maxFileSize,
			needsHash: (path, size, listed) => {
				if (remoteSizes.get(foldCase(path))?.has(size)) return true;
				// Possibly a tracked file renamed while we were not watching.
				missingBaseSizes ??= new Set([...base].filter(([p]) => !listed.has(p)).map(([, b]) => b.size));
				return missingBaseSizes.has(size);
			},
		});
		this.lastLocalScan = this.now();

		// Local deletion confirmation: an event, or missing for a while.
		const now = this.now();
		for (const path of [...this.missingSince.keys()]) if (scan.all.has(path) || !base.has(path)) this.missingSince.delete(path);
		for (const path of [...this.observedDeletes]) if (scan.all.has(path) || !base.has(path)) this.observedDeletes.delete(path);
		for (const path of base.keys()) if (!scan.all.has(path) && !this.missingSince.has(path)) this.missingSince.set(path, now);
		const isLocalDeletionConfirmed = (path: string): boolean =>
			this.observedDeletes.has(path) || now - (this.missingSince.get(path) ?? now) >= MISSING_CONFIRM_MS;

		// Paths and ids nobody may touch this cycle.
		const frozen = new Set([...scan.frozen, ...unsettled.paths]);
		// Locked ids, and files a trash of which is not settled (they may be back on Drive any moment).
		const frozenIds = new Set([...this.locks.ids.keys(), ...unsettled.frozenIds]);
		const tooLarge = [...scan.tooLarge];
		for (const file of remoteFiles.values()) {
			if (file.size <= config.maxFileSize) continue;
			// By id as well: a base entry bound to it may sit under another path (pending rename).
			frozenIds.add(file.id);
			const res = resolveRemoteName(file.name);
			if (res.ok) {
				frozen.add(res.path);
				tooLarge.push(res.path);
			}
		}
		for (const [path, failure] of this.failures) if (failure.retryAt > now) frozen.add(path);
		for (const [path, until] of this.quarantine) {
			if (until > now) frozen.add(path);
			else this.quarantine.delete(path);
		}
		for (const path of this.locks.paths.keys()) frozen.add(path);

		const planned = plan({
			local: scan.files,
			localExists: (path) => scan.present.has(foldCase(path)),
			remote: remoteFiles,
			base,
			frozen,
			frozenIds,
			isExcluded: config.isExcluded,
			resolveRemoteName,
			isLocalDeletionConfirmed,
		});
		this.logWarnings(planned.warnings);
		let actions = planned.actions;
		// Everything a deletion approval may still be waiting for (before any deferral).
		const plannedDeletions = new Set([...pending.actions, ...actions.filter(isDeletion)].map(deletionKey));

		// A file gone from an unconfirmed index may only be missing from a lagging listing,
		// and a live replacement (e.g. the keeper of a resolved duplicate) may be missing
		// with it. Never delete on that: the index lists again once search has caught up
		// (CONFIRM_LISTING_MS after its blind listing; listing sooner would prove nothing).
		let deferredDeletes = 0;
		if (!remote.confirmed) {
			actions = actions.filter((a) => {
				const defer = a.type === "delete-local" && a.movedOut !== true;
				if (defer) deferredDeletes++;
				return !defer;
			});
			if (deferredDeletes) logger.debug(`Deferring ${deferredDeletes} local deletions until the remote listing is confirmed`);
		}

		// Deletion guards.
		const deletions = [...pending.actions, ...actions.filter(isDeletion)];
		let holdReason: CycleResult["holdReason"] = null;
		const heldDeletions: DeletionAction[] = [];
		if (deletions.length) {
			const localCount = deletions.filter((a) => a.type === "delete-local").length;
			const remoteCount = deletions.length - localCount;
			// Presence is counted against base itself: tracked files that still exist but are
			// excluded or frozen are present, not missing.
			let missingLocal = 0;
			let missingRemote = 0;
			for (const [path, b] of base) {
				if (!scan.all.has(path)) missingLocal++;
				if (!remoteAll.has(b.id)) missingRemote++;
			}
			const suspect = (missing: number): boolean => missing >= SNAPSHOT_GUARD.minMissing && missing > base.size * SNAPSHOT_GUARD.ratio;
			if (suspect(missingLocal) || suspect(missingRemote)) holdReason = "incomplete-snapshot";
			else if (config.confirmMassDeletion && (isMassDeletion(localCount, base.size) || isMassDeletion(remoteCount, base.size))) {
				holdReason = "mass-deletion";
			}
			if (holdReason) {
				for (const action of deletions) if (!this.approved.has(deletionKey(action))) heldDeletions.push(action);
				if (heldDeletions.length) {
					logger.warn(`Holding ${heldDeletions.length} deletions for review (${holdReason}; ${localCount} local, ${remoteCount} remote)`);
				} else {
					holdReason = null;
				}
			}
		}
		const held = new Set<Action>(heldDeletions);
		actions = actions.filter((a) => !held.has(a));

		// Pending deletions go first: the file renamed onto that path must not meet its
		// predecessor on Drive (two files, one name), or every device would bring it back.
		const early = await this.trashPendingDeletions(
			executor,
			pending.actions.filter((a) => !held.has(a)),
			pending.records,
		);
		const blockedNames = new Set<string>();
		for (const [id, file] of pending.hidden) {
			if (early.done.has(id)) continue;
			const res = resolveRemoteName(file.name);
			blockedNames.add(foldCase(res.ok ? res.path : normalizeVaultPath(file.name)));
		}
		let blocked = 0;
		if (blockedNames.size) {
			actions = actions.filter((a) => {
				const block = (a.type === "rename-remote" || a.type === "upload-new") && blockedNames.has(foldCase(a.path));
				if (block) blocked++;
				return !block;
			});
		}
		const earlyKeys = pending.actions.filter((a) => early.done.has(a.remote.id)).map(deletionKey);
		if (early.abortedBy) {
			this.settleApprovals(plannedDeletions, earlyKeys, false);
			await state.flush().catch((error: unknown) => logger.error("Saving sync state failed", error));
			this.pendingWork = true;
			throw early.abortedBy;
		}

		const result = await executor.execute(actions, onProgress);
		if (early.done.size) result.counts["delete-remote"] = (result.counts["delete-remote"] ?? 0) + early.done.size;
		this.noteCleanups(result);
		try {
			await state.flush();
		} catch (error) {
			logger.error("Saving sync state failed", error);
		}

		const failures = [...result.failures];
		const lone = this.chargeLoneServerFailure(result);
		if (lone) failures.push(lone);
		this.recordFailures(result.succeeded, failures);
		this.detectLoops(result.transfers);
		const succeeded = new Set(result.succeeded);
		const executedKeys = [...earlyKeys, ...actions.filter((a) => isDeletion(a) && succeeded.has(a.path)).map((a) => deletionKey(a as DeletionAction))];
		const completed = !result.abortedBy && !this.stopFlag;
		this.settleApprovals(plannedDeletions, executedKeys, completed);
		if (result.abortedBy) {
			this.pendingWork = true;
			throw result.abortedBy;
		}
		// Records of paths this plan no longer touches (deleted, renamed, excluded since) would
		// keep the problem badge up and the idle fast path off for the rest of the session.
		this.pruneFailures(new Set([...planned.actions.map((a) => a.path), ...failures.map((f) => f.path)]), now);

		// Adopting only records base (often just a fresh mtime after a racy write): no next step.
		const executed = Object.entries(result.counts).reduce((sum, [type, n]) => sum + (type === "adopt" ? 0 : (n ?? 0)), 0);
		const unconfirmed = planned.warnings.some((w) => w.type === "deletion-unconfirmed");
		// Whatever this cycle did or postponed is followed up within seconds, not at the next
		// poll or the 10-minute rescan: after executed actions the planner often has a second
		// step (a pending rename after a download, a path vacated this cycle…). Files the sync
		// wrote moments ago are frozen until their mtime can be trusted (a few seconds): a
		// change waiting for them (a newer remote version, a local edit) must not wait longer.
		const followUp =
			executed > 0 ||
			scan.settling > 0 ||
			result.conflicts.length > 0 ||
			this.recovered.length > 0 ||
			result.followUp ||
			early.followUp ||
			deferredDeletes > 0 ||
			this.fullScanNeeded ||
			this.stopFlag ||
			planned.warnings.some((w) => w.type === "rename-target-taken" || w.type.endsWith("-deferred"));
		// Waiting on something that is not progress by itself (the 60 s confirmation window,
		// the user's review, a retry backoff): no quick follow-up, but no idle fast path either.
		this.pendingWork =
			followUp ||
			unconfirmed ||
			heldDeletions.length > 0 ||
			pending.waiting ||
			blocked > 0 ||
			unsettled.ids.size > 0 ||
			this.failures.size > 0 ||
			this.deletionFailures.size > 0;
		// Only a confirmed listing lets these deletions through: say when one is possible.
		const confirmDueAt = deferredDeletes > 0 || pending.waiting ? remote.confirmableAt : null;

		return {
			idle: false,
			counts: result.counts,
			// Versions recovered before the plan (this cycle, or one that stopped after that) come first.
			conflicts: [...this.recovered.splice(0), ...result.conflicts],
			warnings: planned.warnings,
			heldDeletions,
			holdReason,
			tooLarge,
			followUp,
			confirmDueAt,
		};
	}

	/** Logs plan warnings when they differ from the last ones logged (most repeat every cycle). */
	private logWarnings(warnings: readonly PlanWarning[]): void {
		const text = warnings.map((w) => JSON.stringify(w)).join("\n");
		if (text === this.loggedWarnings) return;
		this.loggedWarnings = text;
		for (const warning of warnings) this.deps.logger.debug(`Plan warning: ${JSON.stringify(warning)}`);
	}

	// ------------------------------------------------------------------ approvals

	/**
	 * Approvals end when their deletion ran, or when a cycle that ran to the
	 * end no longer planned it (the file came back, the deletion became a
	 * conflict…). An aborted, stopped or deferring cycle keeps them, so the
	 * user is not asked again for deletions they already approved.
	 */
	private settleApprovals(planned: ReadonlySet<string>, executed: readonly string[], completed: boolean): void {
		for (const key of executed) this.approved.delete(key);
		if (!completed) return;
		for (const key of [...this.approved]) if (!planned.has(key)) this.approved.delete(key);
	}

	// ------------------------------------------------------------------ unknown outcomes

	/**
	 * Settles uploads whose outcome was unknown, before anything is planned:
	 * - creates sent with a client-chosen id that timed out or lost their
	 *   response are looked up by that id. A file that did get created belongs
	 *   to the local file wherever it lives now: its base entry is recorded
	 *   there (a later local rename becomes a remote rename), or, if the local
	 *   file was deleted meanwhile, it becomes a pending deletion. Never a
	 *   second upload, and never a download of a note the user deleted.
	 * - damaged uploads the executor could not trash are trashed, with the
	 *   same checks as any trash (only while they still hold the damaged
	 *   content under their name: another device may have made a version of
	 *   its own out of one meanwhile, and that is an ordinary file).
	 * Returns the ids still unsettled (hidden from the planner) and their local
	 * paths (frozen), so neither side acts on them before they are settled, and
	 * the ids trashed here (hidden too: the remote snapshot still lists them).
	 */
	private async settleUnknownUploads(
		folderId: string,
		executor: Executor,
	): Promise<{ ids: Set<string>; paths: Set<string>; trashed: Set<string> }> {
		const { drive, state, logger } = this.deps;
		const out = { ids: new Set<string>(), paths: new Set<string>(), trashed: new Set<string>() };
		const keep = (id: string, path?: string): void => {
			out.ids.add(id);
			if (path !== undefined) out.paths.add(path);
		};
		const lookUp = async (id: string): Promise<DriveFile | null | "error"> => {
			try {
				return await drive.getFile(id);
			} catch (thrown) {
				const error = toSyncError(thrown);
				if (ABORT_KINDS.has(error.kind)) {
					this.pendingWork = true;
					throw error;
				}
				logger.warn(`Looking up an earlier upload on Google Drive failed: ${error.message}`);
				return "error";
			}
		};

		for (const pending of state.pendingCreates()) {
			// The request may still land: decide once it is over. Stopping: next cycle.
			if (this.locks.ids.has(pending.id) || this.stopFlag) {
				keep(pending.id, pending.path);
				continue;
			}
			const file = await lookUp(pending.id);
			if (file === "error") {
				keep(pending.id, pending.path);
				continue;
			}
			this.pendingWork = true;
			if (!isLiveIn(file, folderId) || md5Of(file) !== pending.hash) {
				// Never created (the local file is uploaded again as new), trashed since, or
				// changed by another device that took it for a new file: the planner decides.
				state.dropPendingCreate(pending.id);
				continue;
			}
			// The name the create was sent with is the name of the last sync: a file found under
			// another one was renamed on another device since, which the planner then sees as such
			// (and a deletion here no longer applies to it).
			const remoteName = pending.createdName ?? pending.path;
			const occupant = state.get(pending.path);
			// The entry of the file this create replaced (re-created after it vanished from Drive)
			// is the same local file, not another one renamed onto the path.
			const ownPath = occupant === undefined || occupant.id === pending.id || occupant.id === pending.baseId;
			if (pending.deleted || !ownPath) {
				// The local file is gone (deleted, or another file renamed onto its path).
				logger.info(`An upload of ${pending.path} did reach Google Drive after all; the file was deleted here meanwhile, so it goes to the trash there too`);
				state.dropPendingCreate(pending.id);
				state.notePendingDeletion(pending.id, { path: pending.path, hash: pending.hash, remoteName });
				continue;
			}
			logger.info(`An upload of ${pending.path} did reach Google Drive after all; recording it`);
			// mtime -1: the next scan hashes the local file, so an edit made since is uploaded.
			state.set(pending.path, { id: pending.id, hash: pending.hash, size: Number(file.size ?? 0), mtime: -1, remoteName });
		}

		for (const record of state.cleanups()) {
			const { id } = record;
			if (this.stopFlag) {
				keep(id);
				continue;
			}
			try {
				const outcome = await executor.trashPending({ id, path: record.name, hash: record.hash, remoteName: record.name });
				if (outcome === "locked") {
					keep(id);
					continue;
				}
				if (outcome === "trashed") out.trashed.add(id);
				// "changed": another device made a version of its own out of it; an ordinary file now.
			} catch (thrown) {
				const error = toSyncError(thrown);
				if (error.settled) this.lock(null, id, error.settled, error.budgetMs);
				if (ABORT_KINDS.has(error.kind)) {
					this.pendingWork = true;
					throw error;
				}
				logger.warn(`Moving a damaged upload to the Google Drive trash failed: ${error.message}`);
				keep(id);
				continue;
			}
			state.dropCleanup(id);
		}
		return out;
	}

	/**
	 * Damaged uploads the executor could not trash: persisted (they outlive a
	 * restart) and trashed, or kept out of the plan, from the next cycle on.
	 */
	private noteCleanups(result: ExecutionResult): void {
		for (const record of result.cleanups) this.deps.state.noteCleanup(record);
		if (result.cleanups.length) this.pendingWork = true;
	}

	/**
	 * Lost-update checks (K2) that did not complete with their upload (its
	 * answer never came, the check failed, the app stopped): run before the
	 * plan, so a version recovered here is uploaded as a new file this cycle.
	 * A check that keeps failing is retried with backoff and given up after
	 * UPDATE_CHECK_MAX_MS; one whose upload may still land waits for it.
	 */
	private async settlePendingUpdates(executor: Executor, now: number): Promise<void> {
		const { state, logger } = this.deps;
		const records = state.pendingUpdates();
		const keys = new Set(records.map((record) => `update:${record.key}`));
		for (const key of this.settleFailures.keys()) if (key.startsWith("update:") && !keys.has(key)) this.settleFailures.delete(key);
		for (const record of records) {
			if (this.stopFlag) return;
			const key = `update:${record.key}`;
			if (now - record.createdAt >= UPDATE_CHECK_MAX_MS) {
				logger.warn(`Gave up checking whether an upload of ${record.path} replaced a version from another device (no answer for a week)`);
				state.dropPendingUpdate(record.key);
				this.settleFailures.delete(key);
				continue;
			}
			const failure = this.settleFailures.get(key);
			if (failure && failure.retryAt > now) continue;
			let copies: ConflictRecord[] | "locked";
			try {
				copies = await executor.recheckUpdate(record);
			} catch (thrown) {
				const error = toSyncError(thrown);
				if (ABORT_KINDS.has(error.kind)) {
					this.pendingWork = true;
					throw error;
				}
				const count = (failure?.count ?? 0) + 1;
				this.settleFailures.set(key, { count, retryAt: now + failureDelay(count) });
				logger.warn(`Checking whether an upload of ${record.path} replaced a version from another device failed; trying again later: ${error.message}`);
				continue;
			}
			if (copies === "locked") continue;
			this.settleFailures.delete(key);
			if (!copies.length) continue;
			// New local files: the scan of this cycle uploads them.
			this.recovered.push(...copies);
			this.localDirty = true;
		}
	}

	/**
	 * Trash requests whose look afterwards (K3) did not complete: the request
	 * timed out or lost its answer, the look failed, or the app stopped. Each
	 * file is looked at now; one that went to the trash holding another
	 * device's edit or rename is restored. Returns the ids still unsettled
	 * (and those restored just now, which the snapshot still shows trashed):
	 * the plan leaves them alone this cycle.
	 */
	private async settleTrashes(now: number): Promise<Set<string>> {
		const { drive, state, logger } = this.deps;
		const unsettled = new Set<string>();
		const records = state.trashesInFlight();
		const keys = new Set(records.map((record) => `trash:${record.id}`));
		for (const key of this.settleFailures.keys()) if (key.startsWith("trash:") && !keys.has(key)) this.settleFailures.delete(key);
		for (const record of records) {
			const { id } = record;
			const key = `trash:${id}`;
			const failure = this.settleFailures.get(key);
			// An abandoned request may still land: look once it is over (locked ids are frozen anyway).
			if (this.locks.ids.has(id) || this.stopFlag || (failure && failure.retryAt > now)) {
				unsettled.add(id);
				continue;
			}
			try {
				const file = await drive.getFile(id);
				const name = normalizeVaultPath(record.remoteName);
				const changed = file !== null && (md5Of(file) !== record.hash || normalizeVaultPath(file.name) !== name);
				// Not trashed (the request never landed, or someone restored it): nothing to undo.
				if (file?.trashed && changed) {
					await drive.untrash(id);
					logger.info(`${name} was changed on another device while being deleted on Google Drive: kept`);
					unsettled.add(id);
					this.fullScanNeeded = true;
					this.pendingWork = true;
				}
				state.dropTrash(id);
				this.settleFailures.delete(key);
			} catch (thrown) {
				const error = toSyncError(thrown);
				if (error.settled) this.lock(null, id, error.settled, error.budgetMs);
				if (ABORT_KINDS.has(error.kind)) {
					this.pendingWork = true;
					throw error;
				}
				if (now - record.createdAt >= UPDATE_CHECK_MAX_MS) {
					logger.warn(`Gave up checking a file moved to the Google Drive trash a week ago: ${error.message}`);
					state.dropTrash(id);
					this.settleFailures.delete(key);
					continue;
				}
				const count = (failure?.count ?? 0) + 1;
				this.settleFailures.set(key, { count, retryAt: now + failureDelay(count) });
				logger.warn(`Checking a file just moved to the Google Drive trash failed; trying again later: ${error.message}`);
				unsettled.add(id);
			}
		}
		return unsettled;
	}

	// ------------------------------------------------------------------ pending deletions

	/**
	 * Turns the store's pending deletions into delete-remote actions, or drops
	 * them when they no longer apply. Their ids are hidden from the planner.
	 */
	private pendingDeletions(
		remote: ReadonlyMap<string, RemoteFile>,
		config: EngineConfig,
		indexConfirmed: boolean,
		now: number,
		resolveRemoteName: (name: string) => RemoteNameResolution,
	): { actions: PendingAction[]; records: ReadonlyMap<string, PendingDeletion>; hidden: Map<string, RemoteFile>; waiting: boolean } {
		const { state } = this.deps;
		const actions: PendingAction[] = [];
		const records = state.pendingDeletions();
		const hidden = new Map<string, RemoteFile>();
		let waiting = false;
		for (const id of this.deletionFailures.keys()) if (!records.has(id)) this.deletionFailures.delete(id);
		for (const [id, deletion] of records) {
			const R = remote.get(id);
			if (!R) {
				// Gone already, unless the listing merely lags: then decide after the next one.
				if (indexConfirmed) state.dropPendingDeletion(id);
				else waiting = true;
				continue;
			}
			if (R.md5 !== deletion.hash || normalizeVaultPath(R.name) !== normalizeVaultPath(deletion.remoteName)) {
				// Edited or renamed on another device meanwhile: that change wins, the file stays
				// (as the planner does for a tracked file deleted here and changed there).
				state.dropPendingDeletion(id);
				continue;
			}
			const remotePath = resolveRemoteName(R.name);
			if (config.isExcluded(deletion.path) || (remotePath.ok && config.isExcluded(remotePath.path))) {
				// Excluded files are left alone on both sides (I9): deleting one only forgets it,
				// as the planner does for a tracked file.
				state.dropPendingDeletion(id);
				continue;
			}
			hidden.set(id, R);
			// Frozen like any tracked file: over the size limit, an abandoned request in flight,
			// or backing off after a failure (of this deletion: by id, never by the path, which
			// belongs to another file now).
			const failure = this.deletionFailures.get(id);
			if (R.size > config.maxFileSize || this.locks.ids.has(id) || (failure && failure.retryAt > now)) continue;
			actions.push({ type: "delete-remote", path: deletion.path, remote: { ...R, md5: deletion.hash } });
		}
		return { actions, records, hidden, waiting };
	}

	/** Trashes pending deletions on Drive, with the executor's checks by id before and after. */
	private async trashPendingDeletions(
		executor: Executor,
		actions: readonly PendingAction[],
		records: ReadonlyMap<string, PendingDeletion>,
	): Promise<{ done: Set<string>; abortedBy: SyncError | null; followUp: boolean }> {
		const { state, logger } = this.deps;
		const out = { done: new Set<string>(), abortedBy: null as SyncError | null, followUp: false };
		for (const action of actions) {
			if (this.stopFlag) {
				out.followUp = true;
				break;
			}
			const { id } = action.remote;
			const record = records.get(id);
			if (!record) continue;
			try {
				const outcome = await executor.trashPending({ id, path: record.path, hash: record.hash, remoteName: record.remoteName });
				if (outcome === "locked") continue;
				state.dropPendingDeletion(id);
				this.deletionFailures.delete(id);
				if (outcome === "changed") {
					// Edited or renamed on another device meanwhile (maybe while we trashed it):
					// that change wins, the file stays and is synced next cycle.
					out.followUp = true;
					continue;
				}
				out.done.add(id);
			} catch (thrown) {
				const error = toSyncError(thrown);
				// The path belongs to another file now: only the id is locked.
				if (error.settled) this.lock(null, id, error.settled, error.budgetMs);
				if (ABORT_KINDS.has(error.kind)) {
					out.abortedBy = error;
					break;
				}
				const count = (this.deletionFailures.get(id)?.count ?? 0) + 1;
				if (count >= DELETION_MAX_ATTEMPTS) {
					// Refused every time (a file this account may not trash, say): holding on would
					// keep the file renamed onto the path off Drive for good. It goes there now; the
					// deleted file stays on Drive, and the usual same-name handling sorts out the two.
					logger.warn(`Gave up moving the deleted ${record.path} to the Google Drive trash after ${count} attempts; it stays on Google Drive: ${error.message}`);
					state.dropPendingDeletion(id);
					this.deletionFailures.delete(id);
					out.followUp = true;
					continue;
				}
				logger.warn(`Moving the deleted ${record.path} to the Google Drive trash failed: ${error.message}`);
				this.deletionFailures.set(id, { path: record.path, count, retryAt: this.now() + failureDelay(count), error });
			}
		}
		return out;
	}

	// ------------------------------------------------------------------ locks, failures, loops

	private lock(path: string | null, id: string | null, settled: Promise<void>, budgetMs?: number): void {
		const registry = this.locks;
		const lock: Lock = {
			// A request given a long time budget may land long after the default bound.
			until: this.now() + Math.max(LOCK_MAX_MS, (budgetMs ?? 0) + LOCK_GRACE_MS),
			done: settled.then(
				() => undefined,
				() => undefined,
			),
		};
		if (path !== null) registry.paths.set(path, lock);
		if (id) registry.ids.set(id, lock);
		// Only the registry is touched here: the engine that took the lock may be gone by then.
		void lock.done.then(() => {
			if (path !== null && registry.paths.get(path) === lock) registry.paths.delete(path);
			if (id && registry.ids.get(id) === lock) registry.ids.delete(id);
			registry.settled = true;
		});
	}

	/** Gives up on abandoned requests that never settled (a hung connection would freeze a path for good). */
	private expireLocks(now: number): void {
		let expired = 0;
		for (const [path, lock] of this.locks.paths) {
			if (lock.until > now) continue;
			this.locks.paths.delete(path);
			expired++;
		}
		for (const [id, lock] of this.locks.ids) {
			if (lock.until > now) continue;
			this.locks.ids.delete(id);
			expired++;
		}
		if (!expired) return;
		this.deps.logger.warn(`Gave up waiting for ${expired} abandoned requests to Google Drive; listing the folder again`);
		this.pendingWork = true;
		this.fullScanNeeded = true;
	}

	/**
	 * A single 5xx with no other Drive request to judge by stops the cycle
	 * uncharged (it may be a Drive outage). When the same file does that again
	 * while the listing of the cycle worked, it is that file's problem: it is
	 * charged (per-file backoff, shown in Problems) and the cycle completes, so
	 * one bad file cannot hold the whole sync in error backoff.
	 */
	private chargeLoneServerFailure(result: ExecutionResult): ActionFailure | null {
		const lone = result.loneServerFailure;
		if (!result.abortedBy || !lone || lone.error !== result.abortedBy) {
			this.loneServer = null;
			return null;
		}
		const count = this.loneServer?.path === lone.path ? this.loneServer.count + 1 : 1;
		this.loneServer = { path: lone.path, count };
		if (count < LONE_SERVER_CHARGE_AFTER) return null;
		this.loneServer = null;
		this.deps.logger.warn(`${lone.action} ${lone.path} keeps failing on Google Drive's side: ${lone.error.message}`);
		result.abortedBy = null;
		return lone;
	}

	private recordFailures(succeeded: readonly string[], failures: readonly ActionFailure[]): void {
		for (const path of succeeded) this.failures.delete(path);
		for (const { path, error } of failures) {
			const count = (this.failures.get(path)?.count ?? 0) + 1;
			this.failures.set(path, { count, retryAt: this.now() + failureDelay(count), error });
		}
	}

	/**
	 * Drops failure records the plan has moved past: not backing off any more
	 * and no action planned for the path (it was deleted, renamed or excluded
	 * since). Records still backing off stay: the planner skipped them on purpose.
	 */
	private pruneFailures(touched: ReadonlySet<string>, now: number): void {
		for (const [path, failure] of this.failures) if (failure.retryAt <= now && !touched.has(path)) this.failures.delete(path);
	}

	private detectLoops(transfers: readonly { direction: "up" | "down"; path: string }[]): void {
		const now = this.now();
		// Only recent history matters; older records would only pile up over a session.
		for (const [path, at] of this.lastDownload) if (now - at > LOOP.windowMs) this.lastDownload.delete(path);
		for (const [path, rounds] of this.loopRounds) if (!rounds.some((t) => now - t < LOOP.periodMs)) this.loopRounds.delete(path);
		for (const { direction, path } of transfers) {
			if (direction === "down") {
				this.lastDownload.set(path, now);
				continue;
			}
			const downloaded = this.lastDownload.get(path);
			if (downloaded === undefined || now - downloaded > LOOP.windowMs) continue;
			const rounds = (this.loopRounds.get(path) ?? []).filter((t) => now - t < LOOP.periodMs);
			rounds.push(now);
			this.loopRounds.set(path, rounds);
			if (rounds.length >= LOOP.rounds) {
				this.quarantine.set(path, now + LOOP.quarantineMs);
				this.loopRounds.delete(path);
				this.deps.logger.warn(`${path} is changed right after every download; pausing it for an hour`);
			}
		}
	}
}

function compareCreated(a: DriveFile, b: DriveFile): number {
	return driveTime(a.createdTime) - driveTime(b.createdTime) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function emptyCycle(): CycleResult {
	return {
		idle: false,
		counts: {},
		conflicts: [],
		warnings: [],
		heldDeletions: [],
		holdReason: null,
		tooLarge: [],
		followUp: false,
		confirmDueAt: null,
	};
}
