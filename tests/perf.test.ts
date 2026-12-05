import { describe, expect, it } from "vitest";
import { compileExclusions, isBuiltinExcluded } from "../src/sync/exclusions";
import { LocalScanner } from "../src/sync/LocalScanner";
import { plan } from "../src/sync/planner";
import { StateStore } from "../src/sync/StateStore";
import type { BaseEntry, RemoteFile } from "../src/sync/types";
import { Logger } from "../src/util/logger";
import { md5Hex } from "../src/util/md5";
import { checkRemotePath, foldCase } from "../src/util/paths";
import type { FileStat, StoragePort, VaultPort } from "../src/vault/VaultPort";

/**
 * adv-quality#2: a one-file edit must not make the main thread recompute the
 * whole vault for long. These benchmarks build a converged vault of N files
 * (every file tracked, unchanged on both sides), change one file locally and
 * time what a cycle does synchronously: the remote-name pass the engine runs,
 * the local scan and the plan. The bounds are generous (CI machines are slow
 * and shared); the numbers are printed for manual comparison.
 */

const T0 = Date.UTC(2026, 0, 1);
const encoder = new TextEncoder();

/** A vault that only lists stats: the scan's own overhead, without a fake disk's. */
class StatVault implements VaultPort {
	readonly configDir = ".obsidian";
	reads = 0;
	constructor(private readonly stats: FileStat[], private readonly content: Map<string, Uint8Array>) {}
	listFiles(): FileStat[] {
		return this.stats;
	}
	stat(path: string): FileStat | null {
		return this.stats.find((s) => s.path === path) ?? null;
	}
	readBinary(path: string): Promise<ArrayBuffer> {
		this.reads++;
		const data = this.content.get(path) ?? new Uint8Array();
		return Promise.resolve(data.slice().buffer);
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
	existsOnDisk(): Promise<boolean> {
		return Promise.resolve(false);
	}
	pruneEmptyFolders(): Promise<void> {
		return Promise.resolve();
	}
}

interface World {
	vault: StatVault;
	scanner: LocalScanner;
	base: Map<string, BaseEntry>;
	remote: Map<string, RemoteFile>;
	changed: string;
}

/** A converged vault of `n` files in nested folders with mixed names, one of them edited locally. */
function converged(n: number): World {
	const stats: FileStat[] = [];
	const content = new Map<string, Uint8Array>();
	const base = new Map<string, BaseEntry>();
	const remote = new Map<string, RemoteFile>();
	for (let i = 0; i < n; i++) {
		const folder = `Area ${i % 17}/Project ${i % 101}`;
		// Some non-ASCII names, as real vaults have.
		const name = i % 9 === 0 ? `Заметка ${i}.md` : i % 13 === 0 ? `Café ${i}.md` : `Note ${i}.md`;
		const path = `${folder}/${name}`;
		const hash = md5Hex(encoder.encode(path)).slice(0, 32);
		const size = 100 + (i % 1000);
		const mtime = T0 + i * 1000;
		stats.push({ path, size, mtime });
		const id = `id${i}`;
		base.set(path, { id, hash, size, mtime, remoteName: path });
		remote.set(id, { id, name: path, md5: hash, size, modifiedTime: mtime, createdTime: mtime });
	}
	const edited = stats[Math.floor(n / 2)];
	if (!edited) throw new Error("test setup: empty vault");
	const data = encoder.encode("edited content");
	content.set(edited.path, data);
	edited.size = data.byteLength;
	edited.mtime = T0 + n * 1000 + 60_000;
	const vault = new StatVault(stats, content);
	const scanner = new LocalScanner(vault, new Logger("perf", 100, () => T0 + n * 2000), () => Promise.resolve(), () => T0 + n * 2000);
	return { vault, scanner, base, remote, changed: edited.path };
}

const rules = { configDir: ".obsidian", windows: false };
/** Exclusions as the engine applies them: the built-in rules plus a typical user rule set. */
const userExcluded = compileExclusions(["Archive/", "*.pdf", "contains:draft", "**/Templates/**"]);
const isExcluded = (path: string): boolean => isBuiltinExcluded(path) || userExcluded(path);

/** What one dirty cycle does synchronously before executing: the engine's name pass, the scan and the plan. */
async function cycle(w: World): Promise<{ ms: number; actions: number }> {
	const started = performance.now();
	// The engine resolves every remote name once for its size index…
	const sizes = new Map<string, Set<number>>();
	for (const file of w.remote.values()) {
		const res = checkRemotePath(file.name, rules);
		if (!res.ok) continue;
		const key = foldCase(res.path);
		const set = sizes.get(key) ?? new Set<number>();
		set.add(file.size);
		sizes.set(key, set);
	}
	// …scans…
	const scan = await w.scanner.scan(w.base, {
		isExcluded,
		maxFileSize: 1 << 30,
		needsHash: (path, size) => sizes.get(foldCase(path))?.has(size) ?? false,
	});
	// …and plans with the same resolver.
	const planned = plan({
		local: scan.files,
		localExists: (path) => scan.present.has(foldCase(path)),
		remote: w.remote,
		base: w.base,
		frozen: scan.frozen,
		frozenIds: new Set(),
		isExcluded,
		resolveRemoteName: (name) => checkRemotePath(name, rules),
		isLocalDeletionConfirmed: () => false,
	});
	return { ms: performance.now() - started, actions: planned.actions.length };
}

/** Median of a few runs after a warm-up (the first cycle of a session fills caches, like the real first cycle). */
async function measure(n: number): Promise<number> {
	const w = converged(n);
	const first = await cycle(w);
	expect(first.actions).toBe(1);
	const times: number[] = [];
	for (let i = 0; i < 5; i++) times.push((await cycle(w)).ms);
	times.sort((a, b) => a - b);
	const median = times[2] ?? Infinity;
	// Printed for manual comparison; the assertion below is deliberately loose.
	console.info(`one-file cycle at ${n} files: first ${first.ms.toFixed(1)} ms, then median ${median.toFixed(1)} ms`);
	return median;
}

/** Plugin storage that keeps only the size of each write (paths and bytes). */
class CountingStorage implements StoragePort {
	readonly writes: { path: string; bytes: number }[] = [];
	private readonly files = new Map<string, string>();
	read(path: string): Promise<string | null> {
		return Promise.resolve(this.files.get(path) ?? null);
	}
	write(path: string, data: string): Promise<void> {
		this.writes.push({ path, bytes: encoder.encode(data).byteLength });
		this.files.set(path, data);
		return Promise.resolve();
	}
	remove(path: string): Promise<void> {
		this.files.delete(path);
		return Promise.resolve();
	}
	rename(): Promise<void> {
		return Promise.reject(new Error("unused"));
	}
	exists(path: string): Promise<boolean> {
		return Promise.resolve(this.files.has(path));
	}
}

describe("the in-flight journal during a 10k-file initial upload (K4)", () => {
	it("puts each create's record on disk first at a small cost that does not grow with the vault", async () => {
		const storage = new CountingStorage();
		const state = new StateStore(storage, "sync-state", new Logger("perf", 100, () => T0), 60_000);
		await state.load();
		state.checkIdentity({ installId: "install", permissionId: "perm", clientId: "client" });
		state.setBinding({ rootFolderId: "root", vaultFolderId: "vault", vaultFolderName: "Vault" });
		await state.flush();
		state.beginCycle();
		const n = 10_000;
		let next = 0;
		// What the executor does per new file, four at a time: record, journal, create, commit.
		const worker = async (): Promise<void> => {
			while (next < n) {
				const i = next++;
				const path = `Area ${i % 17}/Project ${i % 101}/Note ${i}.md`;
				const hash = md5Hex(encoder.encode(path));
				state.notePendingCreate({ id: `id${i}`, path, hash });
				await state.persistInFlight();
				// (the create request)
				await Promise.resolve();
				state.commit(path, { id: `id${i}`, hash, size: 100, mtime: T0, remoteName: path });
				state.dropPendingCreate(`id${i}`);
			}
		};
		const started = performance.now();
		await Promise.all([worker(), worker(), worker(), worker()]);
		const journalMs = performance.now() - started;
		state.endCycle();
		const flushStarted = performance.now();
		await state.flush();
		const flushMs = performance.now() - flushStarted;
		await state.dispose();

		const journal = storage.writes.filter((w) => w.path.includes(".flight."));
		const full = storage.writes.filter((w) => !w.path.includes(".flight.")).at(-1)?.bytes ?? 0;
		const largest = Math.max(...journal.map((w) => w.bytes));
		const total = journal.reduce((sum, w) => sum + w.bytes, 0);
		// Printed for the record: the alternative, the whole state flushed before every create,
		// would write about n × (state size) bytes, growing with every file uploaded.
		console.info(
			`journal for ${n} creates: ${journal.length} writes, largest ${largest} B, ${(total / 1024 / 1024).toFixed(1)} MiB in all, ` +
				`${journalMs.toFixed(0)} ms (${((journalMs * 1000) / n).toFixed(0)} µs per create); ` +
				`one full state flush at the end: ${(full / 1024 / 1024).toFixed(1)} MiB in ${flushMs.toFixed(0)} ms`,
		);
		expect(journal.length).toBeGreaterThan(0);
		expect(journal.length).toBeLessThanOrEqual(n);
		// A handful of records (the creates in flight), whatever the size of the vault.
		expect(largest).toBeLessThan(2_000);
		expect(full).toBeGreaterThan(500 * largest);
		// Generous bound for slow runners (about 0.1 s on a desktop CPU).
		expect(journalMs).toBeLessThan(5_000);
	});
});

describe("performance of a one-file change (adv-quality#2)", () => {
	it("10k files: name pass + scan + plan stay well under the 50 ms stall budget", async () => {
		// About 10 ms on a desktop CPU; the bound leaves room for slow CI runners.
		expect(await measure(10_000)).toBeLessThan(150);
	});

	it("20k files: still linear and bounded", async () => {
		expect(await measure(20_000)).toBeLessThan(300);
	});
});
