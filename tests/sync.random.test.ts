import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SyncError } from "../src/net/errors";
import type { CycleResult } from "../src/sync/SyncEngine";
import { checkRemotePath, foldCase, normalizeVaultPath } from "../src/util/paths";
import { Clock } from "./fakes/Clock";
import { Device, quiesce } from "./fakes/Device";
import { FakeDrive, type DriveMethod } from "./fakes/FakeDrive";
import { isHiddenPath } from "./fakes/FakeVault";

/**
 * Seeded randomized simulation: 2-3 devices, one Drive, random user actions
 * (also in the middle of cycles) interleaved with partial, failing and
 * crashing sync cycles, lost responses, search lag and hostile remote names.
 * After each run the devices are left alone until nothing changes, then the
 * SLA invariants are checked (I1 provenance, I2 no loss, I3 proven deletions,
 * I6 convergence, I9 exclusions, I10 safe paths).
 *
 * Known planner limitations that lose no data (see checkSyncTrash) are
 * recognised precisely and listed instead of failing the run; anything else fails.
 *
 * Reproduce a failure with SIM_SEED=<seed> (plus SIM_STEPS if changed);
 * SIM_RUNS / SIM_STEPS change the size of the run; SIM_COVERAGE=1 prints
 * which actions were exercised; SIM_STRICT=1 fails on known issues too.
 */

const RUNS = Number(process.env.SIM_RUNS ?? 200);
const STEPS = Number(process.env.SIM_STEPS ?? 30);
const ONLY_SEED = process.env.SIM_SEED !== undefined ? Number(process.env.SIM_SEED) : null;
/** Fail on the known issues too (with the full log), to debug one of them. */
const STRICT = process.env.SIM_STRICT !== undefined;

const POOL = ["a.md", "b.md", "c.md", "notes/d.md", "notes/e.md", "notes/deep/f.md", "Daily/2026-12-04.md", "board.canvas", "img/pic.png"];
const FOLDERS = ["notes", "Daily", "img", "archive"];
/** Excluded on every device (user exclusion). */
const EXCLUDED = ["Private/p.md", "Private/q.md"];
const HIDDEN = [".hidden/x.md", ".obsidian/workspace.json"];
const UNSAFE = [".obsidian/plugins/evil/main.js", "../escape.md", "notes/../../up.md", "/abs.md", ".trash/x.md"];
const FAULT_METHODS: DriveMethod[] = ["getFile", "listChanges", "listFolder", "getStartPageToken", "download", "createFile", "updateFile", "rename", "trash", "untrash"];
const DROPPABLE: DriveMethod[] = ["createFile", "updateFile", "rename", "trash", "untrash"];

/** mulberry32: small, fast, good enough for test schedules. */
function rng(seed: number): { next: () => number; int: (n: number) => number; chance: (p: number) => boolean; pick: <T>(items: readonly T[]) => T } {
	let a = seed >>> 0;
	const next = (): number => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (n: number): number => Math.floor(next() * n);
	return {
		next,
		int,
		chance: (p) => next() < p,
		pick: <T>(items: readonly T[]): T => {
			const item = items[int(items.length)];
			if (item === undefined) throw new Error("pick from an empty list");
			return item;
		},
	};
}

class Simulation {
	readonly clock = new Clock();
	readonly server = new FakeDrive(this.clock);
	readonly devices: Device[] = [];
	readonly random: ReturnType<typeof rng>;
	/** Every version a user wrote inside the sync scope. */
	readonly versions = new Set<string>();
	/** Versions a user consciously replaced by saving over them. */
	readonly superseded = new Set<string>();
	/** Versions a user deleted (on some device). */
	readonly userDeleted = new Set<string>();
	/** Content written to excluded or hidden paths (must stay on its device). */
	readonly localOnly = new Map<string, string>();
	/** Content planted on Drive under unsafe names (must never reach a device). */
	readonly foreign = new Set<string>();
	readonly log: string[] = [];
	/** Local deletions by the sync while Drive still held the content live, explained by a known issue. */
	readonly knownTrashes: string[] = [];
	/** The same, without a known explanation (I3 violations). */
	readonly badTrashes: string[] = [];
	private counter = 0;

	constructor(readonly seed: number) {
		this.random = rng(seed);
	}

	async init(): Promise<void> {
		const count = 2 + this.random.int(2);
		for (let i = 0; i < count; i++) {
			const device = await Device.create({
				name: String.fromCharCode(65 + i),
				server: this.server,
				clock: this.clock,
				exclusions: ["Private"],
				caseInsensitive: this.random.chance(0.3),
			});
			device.vault.onSyncTrash = (path, text) => this.checkSyncTrash(device, path, text);
			this.devices.push(device);
		}
		await this.devices[0]?.setupRemote();
	}

	/**
	 * I3 at the moment it matters: the sync may trash a local file only when the
	 * Drive file it was bound to is really gone. Still live is a violation.
	 *
	 * Gone as a resolved duplicate (a live twin with the same name and content
	 * remains) is not a deletion either. With the keeper missing from the index
	 * (search lag) that is a violation too: the engine waits for a confirmed
	 * listing before any local deletion. The planner's remaining cases (keeper
	 * claimed by another path, pending local rename) are recorded with their
	 * sub-cause, not failed: the content survives in the keeper, here and on
	 * Drive. (The pending-rename case is fixed, see "keeps a local rename when
	 * another device resolves the duplicate…" in the scenarios.)
	 */
	private checkSyncTrash(device: Device, path: string, text: string): void {
		const entry = device.state.get(device.state.resolvePath(path));
		const bound = entry ? this.server.items.get(entry.id) : undefined;
		const folder = this.server.vaultFolderId();
		if (!entry || !bound || !folder) return;
		const describe = (): string => {
			const base = [...device.state.snapshot()].map(([p, e]) => `${p}→${e.id}(${e.remoteName})`).join(", ");
			const index = [...device.remote.snapshot().values()].map((r) => `${r.id}:${r.name}`).join(", ");
			return `base: ${base} | index: ${index}`;
		};
		if (!bound.trashed && bound.parents.includes(folder)) {
			const note = `${device.name} trashed ${path} although its Drive file ${bound.name} (${bound.id}) is live`;
			this.log.push(`!! ${note} | ${describe()}`);
			this.badTrashes.push(note);
			return;
		}
		const twin = this.server
			.filesIn(folder)
			.find((item) => item.id !== bound.id && this.server.text(item) === text && foldCase(item.name) === foldCase(bound.name));
		if (!twin) return;
		const note = `${device.name} trashed ${path}, bound to ${bound.id} which was trashed as a duplicate of ${twin.name} (${twin.id})`;
		this.log.push(`!! ${note} | ${describe()}`);
		if (!device.remote.snapshot().has(twin.id)) {
			this.badTrashes.push(`${note} [keeper missing from the remote index]`);
			return;
		}
		const claimedBy = device.state.pathOfId(twin.id);
		const cause =
			normalizeVaultPath(entry.remoteName) !== path
				? "pending local rename, keeper only looked up by local path"
				: claimedBy !== undefined
					? `keeper still claimed by ${claimedBy}`
					: "keeper not rebound";
		this.knownTrashes.push(`${note} [${cause}]`);
	}

	private text(device: Device, path: string): string {
		const words = ["alpha", "beta", "gamma", "delta", "lorem", "ipsum"];
		const body = Array.from({ length: 1 + this.random.int(6) }, () => this.random.pick(words)).join(" ");
		return `${device.name}#${++this.counter} ${path}: ${body}`;
	}

	private userWrite(device: Device, path: string): void {
		const text = this.text(device, path);
		const inScope = !device.config.isExcluded(path);
		const previous = device.write(path, text);
		if (inScope) {
			if (previous !== null) this.superseded.add(previous);
			this.versions.add(text);
		} else {
			this.localOnly.set(text, device.name);
		}
		this.log.push(`${device.name} write ${path} = ${JSON.stringify(text)}`);
	}

	private scopeFiles(device: Device): string[] {
		return [...device.syncedFiles().keys()];
	}

	private freeTarget(device: Device): string | null {
		for (let tries = 0; tries < 10; tries++) {
			const candidate = this.random.chance(0.5) ? this.random.pick(POOL) : `${this.random.pick(FOLDERS)}/renamed-${this.random.int(6)}.md`;
			if (device.read(candidate) === null) return candidate;
		}
		return null;
	}

	private async sync(device: Device, stopAfter?: number): Promise<void> {
		const { results, error } = await device.trySync({
			...(stopAfter !== undefined
				? {
						maxCycles: 1,
						onProgress: (done: number) => {
							if (done >= stopAfter) device.engine.requestStop();
						},
					}
				: {}),
		});
		const counts = results.map((r) => JSON.stringify(r.counts)).join(" ");
		this.log.push(`${device.name} sync${stopAfter !== undefined ? ` (stop after ${stopAfter})` : ""}: ${error ? `error ${error.kind}: ${error.message}` : counts}`);
		const held = results.flatMap((r) => r.heldDeletions);
		if (held.length) {
			// The user reviews held deletions now and then.
			const decision = this.random.next();
			if (decision < 0.4) device.engine.approveDeletions(held);
			else if (decision < 0.6) device.engine.restoreDeletions(held);
			this.log.push(`${device.name} held ${held.length} deletions: ${decision < 0.4 ? "approved" : decision < 0.6 ? "restored" : "left alone"}`);
		}
	}

	private create(device: Device): void {
		const path = this.random.chance(0.7) ? this.random.pick(POOL) : `${this.random.pick(FOLDERS)}/n${this.random.int(5)}.md`;
		this.userWrite(device, path);
	}

	private edit(device: Device): void {
		const files = this.scopeFiles(device);
		if (files.length) this.userWrite(device, this.random.pick(files));
	}

	private delete(device: Device, event = this.random.chance(0.75)): void {
		const candidates = [...this.scopeFiles(device), ...device.vault.paths().filter((p) => device.config.isExcluded(p))];
		if (!candidates.length) return;
		const path = this.random.pick(candidates);
		this.userDeleted.add(device.remove(path, { event }));
		this.log.push(`${device.name} delete ${path}${event ? "" : " (no event)"}`);
	}

	private renameFile(device: Device, event = this.random.chance(0.85)): void {
		const files = this.scopeFiles(device);
		const target = this.freeTarget(device);
		if (!files.length || !target) return;
		const from = this.random.pick(files);
		device.rename(from, target, { event });
		this.log.push(`${device.name} rename ${from} -> ${target}${event ? "" : " (no event)"}`);
	}

	/**
	 * Syncs while the user keeps working: an edit, a new file, a deletion or a
	 * rename lands in the middle of the cycle (during a Drive request, or while
	 * the sync reads the very file being saved).
	 */
	private async syncWhileWorking(device: Device): Promise<void> {
		const { random } = this;
		const method = random.pick<DriveMethod>(["listChanges", "getFile", "download", "createFile", "updateFile", "rename", "trash", "untrash"]);
		const phase = random.chance(0.5) ? "before" : "after";
		const action = random.int(5);
		let fired = false;
		const act = (path?: string): void => {
			fired = true;
			this.log.push(`${device.name} (mid-cycle, ${path !== undefined ? `reading ${path}` : `${phase} ${method}`})`);
			if (path !== undefined && !device.config.isExcluded(path)) this.userWrite(device, path);
			else if (action === 0) this.create(device);
			else if (action === 1) this.delete(device, true);
			else if (action === 2) this.renameFile(device, true);
			else this.edit(device);
		};
		device.drive.faults.onCall = (m, p) => {
			if (!fired && m === method && p === phase) act();
		};
		if (random.chance(0.3)) {
			device.vault.onRead = (path) => {
				if (!fired && random.chance(0.5)) act(path);
			};
		}
		try {
			await this.sync(device);
		} finally {
			device.drive.faults.onCall = null;
			device.vault.onRead = null;
		}
	}

	async step(): Promise<void> {
		const { random, clock, server } = this;
		const device = random.pick(this.devices);
		clock.advance(random.int(5_000));
		const roll = random.next();

		if (roll < 0.16) {
			this.create(device);
		} else if (roll < 0.32) {
			this.edit(device);
		} else if (roll < 0.4) {
			this.delete(device);
		} else if (roll < 0.48) {
			this.renameFile(device);
		} else if (roll < 0.5) {
			const folder = random.pick(FOLDERS);
			const target = `${random.pick(FOLDERS)}-${random.int(3)}`;
			const inside = (prefix: string): boolean => device.vault.paths({ hidden: true }).some((p) => p.startsWith(`${prefix}/`));
			if (inside(folder) && !inside(target)) {
				device.renameFolder(folder, target);
				this.log.push(`${device.name} rename folder ${folder} -> ${target}`);
			}
		} else if (roll < 0.64) {
			await this.sync(device);
		} else if (roll < 0.74) {
			await this.syncWhileWorking(device);
		} else if (roll < 0.78) {
			await this.sync(device, 1 + random.int(3));
		} else if (roll < 0.81) {
			// Crash mid-cycle: the actions ran, the new state maybe never reached the disk.
			const before = device.storage.snapshot();
			await this.sync(device, 1 + random.int(4));
			const lost = random.chance(0.6);
			if (lost) device.storage.restore(before);
			await device.restart();
			this.log.push(`${device.name} crashed${lost ? " (state of the last cycle lost)" : ""}`);
		} else if (roll < 0.83) {
			await device.state.flush();
			await device.restart();
			this.log.push(`${device.name} restarted`);
		} else if (roll < 0.87) {
			device.drive.faults.offline = !device.drive.faults.offline;
			this.log.push(`${device.name} ${device.drive.faults.offline ? "offline" : "online"}`);
		} else if (roll < 0.92) {
			const method = random.pick(FAULT_METHODS);
			const kind = random.pick(["network", "server", "rate-limit", "drop", "client"] as const);
			if (kind === "drop") {
				const dropped = random.pick(DROPPABLE);
				device.drive.faults.dropNext(dropped);
				this.log.push(`${device.name} will lose the response of ${dropped}`);
			} else {
				const status = { network: undefined, server: 503, "rate-limit": 429, client: method === "listChanges" ? 410 : 400 }[kind];
				device.drive.faults.failNext(method, new SyncError(kind, `${method}: injected ${kind}`, status !== undefined ? { status } : {}));
				this.log.push(`${device.name} next ${method} fails (${kind})`);
			}
		} else if (roll < 0.94) {
			server.listingLag = random.int(3);
			this.log.push(`listing lag ${server.listingLag}`);
		} else if (roll < 0.97) {
			const path = random.pick(random.chance(0.5) ? EXCLUDED : HIDDEN);
			this.userWrite(device, path);
		} else if (roll < 0.98) {
			const folder = server.vaultFolderId();
			if (folder) {
				const text = `FOREIGN#${++this.counter}`;
				server.put(random.pick(UNSAFE), text, folder);
				this.foreign.add(text);
				this.log.push(`planted ${text} on Drive`);
			}
		} else {
			const minutes = 1 + random.int(40);
			clock.advance(minutes * 60_000);
			this.log.push(`${minutes} min pass`);
		}
	}

	/**
	 * Back online, no more faults, an hour later (quarantines and backoffs expire):
	 * sync until nothing changes. Then let the periodic safety nets run (local
	 * rescan every 10 min, remote listing every 30 min) and settle again.
	 *
	 * Returns how the devices had not converged after the first settle (a few
	 * poll intervals, SLA I6) and why, or a null gap when they had.
	 */
	async settle(): Promise<{ gap: string | null; cause: string | null }> {
		this.server.faults.clear();
		this.server.listingLag = 0;
		for (const item of this.server.items.values()) item.hiddenFor = 0;
		for (const device of this.devices) device.drive.faults.clear();
		this.clock.advance(61 * 60_000);
		const onSync = (device: Device, results: CycleResult[]): void => {
			const summary = results.map((r) => (r.idle ? "idle" : `${JSON.stringify(r.counts)}${r.warnings.length ? ` ${JSON.stringify(r.warnings)}` : ""}`));
			this.log.push(`${device.name} settle: ${summary.join(" | ")}`);
		};
		await quiesce(this.devices, { onSync });
		const gap = this.convergenceGap();
		// Diagnosed now: the rescans below also remove what caused the delay.
		const cause = gap !== null ? await this.latencyCause() : null;
		this.clock.advance(31 * 60_000);
		this.log.push(`--- settle after the periodic rescans${gap ? ` (${gap}; ${cause ?? "unknown cause"})` : ""}`);
		await quiesce(this.devices, { onSync });
		return { gap, cause };
	}

	/** Live, in-scope Drive files by name (the planted foreign files left out). */
	private driveFiles(): Map<string, string> {
		const folder = this.server.vaultFolderId();
		const out = new Map<string, string>();
		for (const item of folder ? this.server.filesIn(folder) : []) {
			const text = this.server.text(item);
			if (!this.foreign.has(text)) out.set(item.name, text);
		}
		return out;
	}

	/** Which device disagrees with Drive right now (and how), or null. */
	convergenceGap(): string | null {
		const drive = this.driveFiles();
		for (const device of this.devices) {
			const local = device.syncedFiles();
			const diff: string[] = [];
			for (const [path, text] of drive) if (local.get(path) !== text) diff.push(`${path}: Drive ${JSON.stringify(text)}, device ${JSON.stringify(local.get(path) ?? null)}`);
			for (const [path, text] of local) if (!drive.has(path)) diff.push(`${path}: only on device ${JSON.stringify(text)}`);
			if (diff.length) {
				const base = [...device.state.snapshot()].map(([p, e]) => `${p}→${e.id}(${e.remoteName})`).join(", ");
				return `device ${device.name} differs from Drive: ${diff.join("; ")} | base: ${base}`;
			}
		}
		return null;
	}

	/**
	 * Diagnoses slow convergence, or returns null: work postponed to "next cycle"
	 * without asking for one, which the idle fast path then skipped until the
	 * 10-minute local rescan (was S3, fixed: a cycle that executed or deferred
	 * anything asks for a follow-up). Proven by forcing that scan now (no clock
	 * change): if that converges, it was this. (Search lag is off and every
	 * device listed the folder afresh during the settle, so a stale index is not
	 * an excuse here.)
	 */
	async latencyCause(): Promise<string | null> {
		const pending = this.devices.flatMap((d) =>
			[...d.state.snapshot()].filter(([path, e]) => normalizeVaultPath(e.remoteName) !== path).map(([path]) => `${d.name}:${path}`),
		);
		for (let round = 0; round < 3 && this.convergenceGap() !== null; round++) {
			for (const device of this.devices) {
				device.engine.markLocalDirty();
				await device.sync();
			}
		}
		if (this.convergenceGap() !== null) return null;
		return `postponed work skipped by the idle fast path${pending.length ? ` (pending renames ${pending.join(", ")})` : ""}`;
	}

	check(): void {
		const { server, devices, versions, foreign, localOnly } = this;
		const config = devices[0]?.config;
		if (!config) throw new Error("no devices");
		const folder = server.vaultFolderId();
		expect(folder, "the remote vault folder exists").toBeDefined();
		const live = server.filesIn(folder ?? "");
		const trashed = server.filesIn(folder ?? "", { trashed: true });

		// Drive: safe, in-scope, unique names (apart from the planted foreign files).
		const drive = this.driveFiles();
		const keys = new Set<string>();
		for (const name of drive.keys()) {
			const resolved = checkRemotePath(name, { configDir: ".obsidian", windows: false });
			expect(resolved.ok, `unsafe name on Drive: ${name}`).toBe(true);
			expect(config.isExcluded(name), `excluded path on Drive: ${name}`).toBe(false);
			expect(keys.has(name.toLowerCase()), `duplicate name on Drive: ${name}`).toBe(false);
			keys.add(name.toLowerCase());
		}
		expect(drive.size, "duplicate names on Drive").toBe(live.filter((i) => !foreign.has(server.text(i))).length);

		// I6 convergence: every device holds exactly what Drive holds.
		const expected = Object.fromEntries([...drive].sort());
		for (const device of devices) expect(Object.fromEntries([...device.syncedFiles()].sort()), `device ${device.name} converged`).toEqual(expected);

		// I1 provenance: nothing anywhere holds text a user did not write there.
		const present = new Set<string>();
		for (const device of devices) {
			for (const [path, text] of device.vault.files({ hidden: true })) {
				present.add(text);
				if (device.config.isExcluded(path)) expect(localOnly.get(text), `${device.name}:${path} holds ${text}`).toBe(device.name);
				else expect(versions.has(text), `${device.name}:${path} holds ${text}`).toBe(true);
			}
			for (const entry of device.vault.trashBin) {
				present.add(entry.text);
				expect(versions.has(entry.text) || localOnly.get(entry.text) === device.name, `${device.name} trash holds ${entry.text}`).toBe(true);
			}
			for (const op of device.vault.syncOps) if (op.op === "write") expect(versions.has(op.text), `${device.name} wrote ${op.text} to ${op.path}`).toBe(true);
			// I9 / I10: the sync never touched excluded, hidden or unsafe paths.
			expect(device.forbiddenSyncOps(), `${device.name} touched forbidden paths`).toEqual([]);
		}
		for (const upload of server.uploads) expect(versions.has(upload.text), `uploaded ${upload.text}`).toBe(true);
		for (const item of [...live, ...trashed]) {
			const text = server.text(item);
			present.add(text);
			expect(versions.has(text) || foreign.has(text), `Drive holds ${text}`).toBe(true);
		}

		// I2 no loss: every version no user saved over still exists somewhere (in place, as a copy, or in a trash)…
		for (const version of versions) {
			if (!this.superseded.has(version)) expect(present.has(version), `lost version ${version}`).toBe(true);
		}
		// …and is still a live file unless a user deleted it (a trash is not where an edit should end up).
		const liveTexts = new Set(drive.values());
		for (const version of versions) {
			if (!this.superseded.has(version) && !this.userDeleted.has(version)) expect(liveTexts.has(version), `version only in a trash: ${version}`).toBe(true);
		}
		// I3: the sync only trashes versions that are gone from Drive…
		expect(this.badTrashes, "local files trashed while Drive still had them").toEqual([]);
		// …and that had been synced (never a local edit that never left the device).
		const uploaded = new Set(server.uploads.map((u) => u.text));
		for (const device of devices) {
			for (const entry of device.vault.trashBin) {
				if (entry.by === "sync") expect(uploaded.has(entry.text), `${device.name} trashed unsynced ${entry.path}: ${entry.text}`).toBe(true);
			}
		}
		// Hidden user files never leave their device's disk.
		for (const device of devices) for (const path of device.vault.paths({ hidden: true })) if (isHiddenPath(path)) expect(HIDDEN).toContain(path);
	}
}

/** What the runs exercised, summed over all devices and cycles. */
const coverage = new Map<string, number>();

/** Runs one seed; returns the known (reported) issues it ran into, if any. */
async function runSeed(seed: number): Promise<string[]> {
	const sim = new Simulation(seed);
	try {
		await sim.init();
		for (let i = 0; i < STEPS; i++) await sim.step();
		sim.log.push("--- settle");
		const { gap, cause } = await sim.settle();
		sim.check();
		if (gap !== null) throw new Error(`I6: converged only after the periodic rescans (${gap}; ${cause ?? "unknown cause"})`);
		for (const device of sim.devices) {
			for (const result of device.history) {
				for (const [type, n] of Object.entries(result.counts)) coverage.set(type, (coverage.get(type) ?? 0) + (n ?? 0));
				if (result.holdReason) coverage.set(`held:${result.holdReason}`, (coverage.get(`held:${result.holdReason}`) ?? 0) + 1);
			}
		}
		if (STRICT && sim.knownTrashes.length) throw new Error(`known issues (SIM_STRICT): ${sim.knownTrashes.join("; ")}`);
		return sim.knownTrashes;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const logs = sim.devices.map((d) => `--- log ${d.name}\n${d.logger.format().split("\n").slice(-40).join("\n")}`).join("\n");
		throw new Error(`Simulation failed for SIM_SEED=${seed}: ${message}\n--- steps\n${sim.log.join("\n")}\n${logs}`, { cause: error });
	}
}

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

describe("randomized sync simulation", () => {
	it(`keeps every SLA invariant over ${ONLY_SEED !== null ? `seed ${ONLY_SEED}` : `${RUNS} seeded runs`} of ${STEPS} steps`, { timeout: 120_000 }, async () => {
		const seeds = ONLY_SEED !== null ? [ONLY_SEED] : Array.from({ length: RUNS }, (_, i) => 1000 + i);
		const known: string[] = [];
		for (const seed of seeds) for (const issue of await runSeed(seed)) known.push(`${seed}: ${issue}`);
		// Known planner limitations (see checkSyncTrash): no data lost, but noisier than the SLA wants.
		if (known.length) console.info(`Known issues hit in ${new Set(known.map((k) => k.split(":")[0])).size}/${seeds.length} runs:\n${known.join("\n")}`);
		if (process.env.SIM_COVERAGE) console.info(`Actions exercised: ${JSON.stringify(Object.fromEntries([...coverage].sort()))}`);
		// The schedule must keep exercising the interesting paths.
		for (const type of ["conflict", "delete-local", "delete-remote", "rename-local", "rename-remote", "resolve-duplicate"]) {
			if (ONLY_SEED === null && RUNS >= 100) expect(coverage.get(type) ?? 0, `${type} never happened`).toBeGreaterThan(0);
		}
	});
});
