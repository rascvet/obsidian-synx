import type { DriveClient } from "../../src/drive/DriveClient";
import { isSyncError, type SyncError } from "../../src/net/errors";
import { compileExclusions, isBuiltinExcluded } from "../../src/sync/exclusions";
import { LocalScanner } from "../../src/sync/LocalScanner";
import { RemoteIndex } from "../../src/sync/RemoteIndex";
import { StateStore } from "../../src/sync/StateStore";
import { LockRegistry, SyncEngine, type CycleResult, type EngineConfig } from "../../src/sync/SyncEngine";
import { Logger } from "../../src/util/logger";
import type { Clock } from "./Clock";
import type { DriveConnection, FakeDrive } from "./FakeDrive";
import { FakeVault, isHiddenPath } from "./FakeVault";
import { MemoryStorage } from "./MemoryStorage";

export const CLIENT_ID = "test-client.apps.googleusercontent.com";
export const VAULT_NAME = "Vault";
/** How long the controller waits before a follow-up cycle. */
const FOLLOW_UP_DELAY_MS = 1_000;

export interface DeviceOptions {
	name: string;
	server: FakeDrive;
	clock: Clock;
	/** Per device + vault; defaults to `install-<name>`. */
	installId?: string;
	/** Start from this vault (e.g. a copy of another device's). */
	vault?: FakeVault;
	/** Start from this plugin storage (e.g. copied sync-state files). */
	storage?: MemoryStorage;
	caseInsensitive?: boolean;
	/** User exclusion patterns (built-in exclusions always apply). */
	exclusions?: readonly string[];
	maxFileSize?: number;
	confirmMassDeletion?: boolean;
	isHot?: (path: string) => boolean;
	/**
	 * Answer "Sync with this folder" whenever the engine asks before a first
	 * link to a folder that already holds files (reason "confirm-join"), as a
	 * user would. Default true; false lets a test see the question.
	 */
	autoJoin?: boolean;
}

export interface SyncOptions {
	/** Cycles to run at most while the engine asks for a follow-up. */
	maxCycles?: number;
	onProgress?: (done: number, total: number) => void;
}

/** Anything a cycle did or still wants to do (file failures are read from the engine, see quiesce). */
export function isActive(result: CycleResult): boolean {
	return (
		Object.values(result.counts).some((n) => (n ?? 0) > 0) ||
		result.followUp ||
		result.heldDeletions.length > 0 ||
		result.warnings.some((w) => w.type === "deletion-unconfirmed" || w.type === "rename-deferred" || w.type === "rename-target-taken")
	);
}

const isConfirmJoin = (error: unknown): error is SyncError => isSyncError(error, "config") && error.reason === "confirm-join";

/**
 * One device running the sync core against a shared FakeDrive: FakeVault +
 * StateStore + RemoteIndex + LocalScanner + SyncEngine, wired like main.ts
 * does, minus Obsidian. User actions go through the helpers below so the
 * engine hears about them the way the plugin's vault events would tell it.
 */
export class Device {
	readonly name: string;
	readonly clock: Clock;
	readonly server: FakeDrive;
	readonly vault: FakeVault;
	readonly storage: MemoryStorage;
	readonly drive: DriveConnection;
	readonly logger: Logger;
	readonly installId: string;
	readonly config: EngineConfig;
	isHot: (path: string) => boolean;
	autoJoin: boolean;
	/** Paths the sync announced it was about to change (expectEvent). */
	readonly expected: string[] = [];
	/** Every cycle result, oldest first. */
	readonly history: CycleResult[] = [];
	/**
	 * Locks of abandoned requests: they outlive a restart, like the plugin's
	 * window-wide registry outlives a reload (one per device here, so tests
	 * sharing an install id never see each other's locks).
	 */
	readonly locks = new LockRegistry();

	state: StateStore;
	remote: RemoteIndex;
	scanner: LocalScanner;
	engine: SyncEngine;

	private constructor(options: DeviceOptions) {
		this.name = options.name;
		this.clock = options.clock;
		this.server = options.server;
		this.vault = options.vault ?? new FakeVault(options.clock, { caseInsensitive: options.caseInsensitive ?? false });
		this.storage = options.storage ?? new MemoryStorage();
		this.drive = options.server.connect();
		this.logger = new Logger(options.name, 2000, options.clock.now);
		this.installId = options.installId ?? `install-${options.name}`;
		this.isHot = options.isHot ?? (() => false);
		this.autoJoin = options.autoJoin ?? true;
		const userExcluded = compileExclusions(options.exclusions ?? []);
		this.config = {
			vaultName: VAULT_NAME,
			remoteVaultName: "",
			isExcluded: (path) => isBuiltinExcluded(path) || userExcluded(path),
			maxFileSize: options.maxFileSize ?? 50 * 1024 * 1024,
			confirmMassDeletion: options.confirmMassDeletion ?? true,
			windowsPaths: false,
			clientId: CLIENT_ID,
			joinApprovedFolderId: null,
		};
		const parts = this.build();
		this.state = parts.state;
		this.remote = parts.remote;
		this.scanner = parts.scanner;
		this.engine = parts.engine;
	}

	static async create(options: DeviceOptions): Promise<Device> {
		const device = new Device(options);
		await device.state.load();
		return device;
	}

	private build(): { state: StateStore; remote: RemoteIndex; scanner: LocalScanner; engine: SyncEngine } {
		const drive = this.drive as unknown as DriveClient;
		// The debounce never fires in tests (fake timers); cycles flush explicitly.
		const state = new StateStore(this.storage, "sync-state", this.logger, 60_000);
		const remote = new RemoteIndex(drive, this.logger, this.clock.now);
		// The simulated clock for the racy-mtime rule too, like the executor (engine `now`).
		const scanner = new LocalScanner(this.vault, this.logger, () => Promise.resolve(), this.clock.now);
		const engine = new SyncEngine({
			vault: this.vault,
			drive,
			state,
			remote,
			scanner,
			logger: this.logger,
			installId: this.installId,
			isHot: (path) => this.isHot(path),
			expectEvent: (path) => void this.expected.push(path),
			now: this.clock.now,
			locks: this.locks,
		});
		return { state, remote, scanner, engine };
	}

	/** Runs `step`; with autoJoin, answers a join question once (as "Sync with this folder") and runs it again. */
	private async joining<T>(step: () => Promise<T>): Promise<T> {
		try {
			return await step();
		} catch (error) {
			const folderId = isConfirmJoin(error) ? error.details?.folderId : undefined;
			if (!this.autoJoin || typeof folderId !== "string") throw error;
			this.config.joinApprovedFolderId = folderId;
			return step();
		}
	}

	/**
	 * Plugin restart: everything in memory is rebuilt from the plugin storage.
	 * Restore an older storage snapshot first to simulate a crash.
	 */
	async restart(): Promise<void> {
		const parts = this.build();
		this.state = parts.state;
		this.remote = parts.remote;
		this.scanner = parts.scanner;
		this.engine = parts.engine;
		await this.state.load();
	}

	/** First device only: find or create the remote vault folder ("Create" in settings). */
	async setupRemote(): Promise<void> {
		await this.joining(() => this.engine.bind(this.config, true));
	}

	/** One sync cycle. */
	async cycle(onProgress?: (done: number, total: number) => void): Promise<CycleResult> {
		const result = await this.joining(() => this.engine.runCycle(this.config, onProgress));
		this.history.push(result);
		return result;
	}

	/** Files the engine reports as failing right now (backing off after an error; not those waiting for a lock). */
	failing(): string[] {
		return this.engine
			.problems()
			.filter((p) => p.kind === "failing" && !this.locks.paths.has(p.path))
			.map((p) => p.path);
	}

	/** Runs cycles while the engine asks for a follow-up (like the controller does). Throws on errors. */
	async sync(options: SyncOptions = {}): Promise<CycleResult[]> {
		const results: CycleResult[] = [];
		const max = options.maxCycles ?? 10;
		for (let i = 0; i < max; i++) {
			if (i > 0) this.clock.advance(FOLLOW_UP_DELAY_MS);
			const result = await this.cycle(options.onProgress);
			results.push(result);
			if (result.joinPending && result.confirmDueAt !== null) {
				// A first link waits for a listing that can tell whether the folder holds
				// files: the controller runs the deciding cycle then.
				this.clock.advance(Math.max(0, result.confirmDueAt - this.clock.now()));
				continue;
			}
			if (!result.followUp) break;
		}
		return results;
	}

	/** Like sync(), but returns a SyncError (offline, server trouble…) instead of throwing it. */
	async trySync(options: SyncOptions = {}): Promise<{ results: CycleResult[]; error: SyncError | null }> {
		try {
			return { results: await this.sync(options), error: null };
		} catch (error) {
			if (isSyncError(error)) return { results: [], error };
			throw error;
		}
	}

	// ------------------------------------------------------------------ user actions

	/** The user creates or edits a file ("create"/"modify" event). */
	write(path: string, text: string): string | null {
		const previous = this.vault.write(path, text);
		this.engine.markLocalDirty();
		return previous;
	}

	/** The user deletes a file; with `event` Obsidian reports it ("delete" event). */
	remove(path: string, options: { event?: boolean } = {}): string {
		const text = this.vault.delete(path);
		if (options.event ?? true) this.engine.noteLocalDelete(path);
		return text;
	}

	/** The user renames a file; with `event` the plugin moves the base entry right away. */
	rename(from: string, to: string, options: { event?: boolean } = {}): void {
		this.vault.move(from, to);
		if (options.event ?? true) {
			this.state.noteRename(from, to, false);
			this.engine.markLocalDirty();
		}
	}

	/** The user renames a folder: every file inside moves, one "rename" event for the folder. */
	renameFolder(from: string, to: string): void {
		const prefix = `${from}/`;
		for (const path of this.vault.paths({ hidden: true })) {
			if (path.startsWith(prefix)) this.vault.move(path, `${to}/${path.slice(prefix.length)}`);
		}
		this.state.noteRename(from, to, true);
		this.engine.markLocalDirty();
	}

	read(path: string): string | null {
		return this.vault.read(path);
	}

	/** path → text of the files in sync scope (not hidden, not excluded). */
	syncedFiles(): Map<string, string> {
		const out = new Map<string, string>();
		for (const [path, text] of this.vault.files()) if (!this.config.isExcluded(path)) out.set(path, text);
		return out;
	}

	/** Paths the sync wrote, trashed or renamed that it must never touch. */
	forbiddenSyncOps(): string[] {
		const bad: string[] = [];
		for (const op of this.vault.syncOps) {
			const paths = op.op === "rename" ? [op.path, op.to] : [op.path];
			for (const path of paths) if (isHiddenPath(path) || this.config.isExcluded(path) || path.includes("..")) bad.push(`${op.op} ${path}`);
		}
		return bad;
	}
}

/**
 * Lets every device sync until a whole round changes nothing. The clock moves
 * a little past the local-deletion confirmation window between rounds; held
 * deletions are approved (as a user reviewing them would).
 */
export async function quiesce(
	devices: readonly Device[],
	options: { rounds?: number; approveHeld?: boolean; onSync?: (device: Device, results: CycleResult[]) => void } = {},
): Promise<void> {
	const rounds = options.rounds ?? 10;
	const clock = devices[0]?.clock;
	for (let round = 0; round < rounds; round++) {
		clock?.advance(61_000);
		let active = false;
		for (const device of devices) {
			const results = await device.sync();
			options.onSync?.(device, results);
			for (const result of results) {
				if (isActive(result)) active = true;
				if (result.heldDeletions.length && (options.approveHeld ?? true)) device.engine.approveDeletions(result.heldDeletions);
			}
			// A file that failed is retried once its backoff is over.
			if (device.failing().length) active = true;
		}
		if (!active) return;
	}
	throw new Error(`Devices did not settle within ${rounds} rounds`);
}
