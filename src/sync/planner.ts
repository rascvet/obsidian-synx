import { EMPTY_MD5 } from "../util/md5";
import { byCodeUnit, foldCase, normalizeVaultPath, splitExtension } from "../util/paths";
import type { Action, BaseEntry, LocalFile, Plan, PlanWarning, RemoteFile, SyncableRemote } from "./types";

export type RemoteNameResolution = { ok: true; path: string } | { ok: false; reason: string };

export interface PlanInput {
	/** Eligible local files by exact path (hash may be null for untracked files, see LocalFile). */
	local: ReadonlyMap<string, LocalFile>;
	/** Whether any file exists locally at `path` (including excluded/frozen ones). */
	localExists: (path: string) => boolean;
	/** Every live item in the remote vault folder, by Drive id (unfiltered). */
	remote: ReadonlyMap<string, RemoteFile>;
	/** Base state by local path. */
	base: ReadonlyMap<string, BaseEntry>;
	/** Paths nobody may touch this cycle (too large, unreadable, backoff, in-flight). */
	frozen: ReadonlySet<string>;
	/** Drive ids nobody may touch this cycle (abandoned in-flight requests). */
	frozenIds: ReadonlySet<string>;
	/** User + built-in exclusions. */
	isExcluded: (path: string) => boolean;
	/** Validates a Drive name and turns it into a vault path. */
	resolveRemoteName: (name: string) => RemoteNameResolution;
	/** A tracked file missing locally may be deleted remotely only once its deletion is confirmed. */
	isLocalDeletionConfirmed: (path: string) => boolean;
}

/** Deterministic Drive name for a same-name duplicate with different content. */
export function duplicateConflictName(path: string, id: string): string {
	const [stem, ext] = splitExtension(path);
	return `${stem} (conflict ${id.replace(/[^A-Za-z0-9]/g, "").slice(0, 8)})${ext}`;
}

const isSyncable = (r: RemoteFile | undefined): r is SyncableRemote => r !== undefined && r.md5 !== null;
const olderFirst = (a: RemoteFile, b: RemoteFile): number => a.createdTime - b.createdTime || byCodeUnit(a.id, b.id);

type ContentAction = Extract<Action, { type: "upload" | "download" | "conflict" | "adopt" }>;
const isContent = (a: Action): a is ContentAction =>
	a.type === "upload" || a.type === "download" || a.type === "conflict" || a.type === "adopt";

/**
 * The sync decision function: a pure 3-way comparison of local, remote and base
 * snapshots. Every action it emits is safe to repeat: if a cycle is interrupted
 * after executing an action but before persisting base, the next plan
 * recognises the converged state (adopt / forget / no-op). Destructive actions
 * are re-verified by the executor right before they run.
 *
 * Runs on the main thread over the whole vault in every cycle, so it avoids
 * per-file work that a converged vault does not need: nearly every collision
 * key and Drive id has exactly one file (no array per file), and the maps only
 * renames and new files consult are built on first use (adv-quality#2).
 *
 * See docs/PLAN.md §3.3 and §10.
 */
export function plan(input: PlanInput): Plan {
	const { local, remote, base, frozen, frozenIds, isExcluded } = input;
	const actions: (Action | null)[] = [];
	const warnings: PlanWarning[] = [];
	const push = (action: Action): number => actions.push(action) - 1;
	const skip = (path: string): boolean => frozen.has(path) || isExcluded(path);

	// ------------------------------------------------------------ remote names
	const remotePath = new Map<string, string>();
	/** Collision key (case-folded path) of every usable remote name, by id. */
	const remoteKey = new Map<string, string>();
	for (const r of remote.values()) {
		const res = input.resolveRemoteName(r.name);
		if (res.ok) {
			remotePath.set(r.id, res.path);
			remoteKey.set(r.id, foldCase(res.path));
		} else {
			warnings.push({ type: "unsafe-remote-name", id: r.id, name: r.name, reason: res.reason });
		}
	}

	// ------------------------------------------------------------ duplicates on Drive
	// Group syncable files by collision key; the earliest-created one keeps the name.
	const firstByKey = new Map<string, SyncableRemote>();
	/** Keys held by more than one file: every file with that key, in listing order. */
	const collisions = new Map<string, SyncableRemote[]>();
	for (const r of remote.values()) {
		const key = remoteKey.get(r.id);
		if (key === undefined || !isSyncable(r) || frozenIds.has(r.id)) continue;
		const first = firstByKey.get(key);
		if (!first) firstByKey.set(key, r);
		else {
			const group = collisions.get(key);
			if (group) group.push(r);
			else collisions.set(key, [first, r]);
		}
	}
	/** Trashed duplicates: id → keeper they merge into. */
	const mergedInto = new Map<string, SyncableRemote>();
	/** Duplicates renamed this cycle: untouchable until the rename shows up. */
	const renaming = new Set<string>();
	// In the order the keys were first seen, like a grouping of every file would be.
	for (const key of collisions.size ? firstByKey.keys() : []) {
		const group = collisions.get(key);
		if (!group) continue;
		group.sort(olderFirst);
		const keeper = group[0] as SyncableRemote;
		const keeperPath = remotePath.get(keeper.id) ?? keeper.name;
		for (const dup of group.slice(1)) {
			const dupPath = remotePath.get(dup.id) ?? dup.name;
			if (dup.md5 === keeper.md5) {
				mergedInto.set(dup.id, keeper);
				push({ type: "resolve-duplicate", path: dupPath, remote: dup, keeper, mode: "trash", newName: dup.name });
			} else {
				renaming.add(dup.id);
				push({
					type: "resolve-duplicate",
					path: dupPath,
					remote: dup,
					keeper,
					mode: "rename",
					newName: duplicateConflictName(dupPath, dup.id),
				});
			}
			warnings.push({ type: "duplicate-remote", path: keeperPath, keptId: keeper.id, ignoredId: dup.id });
		}
	}
	const effectiveRemote = (id: string): RemoteFile | undefined => mergedInto.get(id) ?? remote.get(id);

	// ------------------------------------------------------------ base integrity
	// Invariant: one base entry per remote id. Keep the most plausible one.
	/** The first path of every tracked id, in base order. */
	const firstPathOf = new Map<string, string>();
	/** Ids tracked under more than one path: every such path, in base order. */
	const sharedIds = new Map<string, string[]>();
	for (const [path, b] of base) {
		const first = firstPathOf.get(b.id);
		if (first === undefined) firstPathOf.set(b.id, path);
		else {
			const list = sharedIds.get(b.id);
			if (list) list.push(path);
			else sharedIds.set(b.id, [first, path]);
		}
	}
	// Without a repair (the normal case) the entries are the base itself, in its order.
	let entries: ReadonlyMap<string, BaseEntry> = base;
	if (sharedIds.size) {
		const kept = new Map<string, BaseEntry>();
		for (const [id, first] of firstPathOf) {
			const paths = sharedIds.get(id);
			let keep = first;
			if (paths) {
				const rp = remotePath.get(id);
				keep = paths.find((p) => p === rp && local.has(p)) ?? paths.find((p) => local.has(p)) ?? keep;
				for (const p of paths) {
					if (p === keep) continue;
					warnings.push({ type: "duplicate-base-id", id, kept: keep, dropped: p });
					push({ type: "forget", path: p });
				}
			}
			const entry = base.get(keep);
			if (entry) kept.set(keep, entry);
		}
		entries = kept;
	}
	/** Keepers claimed through a tracked duplicate merged into them. */
	const claimedKeepers = new Set<string>();
	for (const [id, keeper] of mergedInto) if (firstPathOf.has(id)) claimedKeepers.add(keeper.id);
	const isClaimed = (id: string): boolean => firstPathOf.has(id) || claimedKeepers.has(id);

	// ------------------------------------------------------------ unclaimed remote files
	const unclaimed = new Map<string, SyncableRemote>(); // collision key → file
	for (const r of remote.values()) {
		const key = remoteKey.get(r.id);
		if (key === undefined || !isSyncable(r) || isClaimed(r.id) || mergedInto.has(r.id) || renaming.has(r.id) || frozenIds.has(r.id)) continue;
		unclaimed.set(key, r);
	}
	const takeUnclaimed = (path: string): SyncableRemote | undefined => {
		const key = foldCase(path);
		const r = unclaimed.get(key);
		if (r) unclaimed.delete(key);
		return r;
	};
	/** Every live syncable remote file by collision key, claimed or not (built on first use). */
	let liveByKey: Map<string, SyncableRemote[]> | null = null;
	/** Whether Drive has a live file named `name` holding `hash`. */
	const hasLiveTwin = (name: string, hash: string): boolean => {
		if (!liveByKey) {
			liveByKey = new Map();
			for (const r of remote.values()) {
				const key = remoteKey.get(r.id);
				if (key === undefined || !isSyncable(r)) continue;
				const list = liveByKey.get(key);
				if (list) list.push(r);
				else liveByKey.set(key, [r]);
			}
		}
		return (liveByKey.get(foldCase(name)) ?? []).some((r) => r.md5 === hash);
	};

	// ------------------------------------------------------------ local occupancy (case-insensitive)
	// Consulted only by renames, moves and new files: built on first use. The inputs never
	// change during planning, so a late build sees exactly what an early one would have.
	let occupiedMap: Map<string, string> | null = null;
	const occupied = (): Map<string, string> => {
		if (!occupiedMap) {
			occupiedMap = new Map();
			for (const path of local.keys()) occupiedMap.set(foldCase(path), path);
			for (const path of frozen) occupiedMap.set(foldCase(path), path);
		}
		return occupiedMap;
	};
	const occupy = (path: string): void => void occupied().set(foldCase(path), path);
	const vacate = (path: string): void => {
		if (occupied().get(foldCase(path)) === path) occupied().delete(foldCase(path));
	};
	const handled = new Set<string>();
	/** Paths vacated or taken by renames and moves planned this cycle. */
	const moving = new Set<string>();
	const holderOf = (target: string, self: string): string | null => {
		const holder = occupied().get(foldCase(target));
		if (holder !== undefined && holder !== self) return holder;
		// A case-only rename targets the same file on a case-insensitive disk.
		if (foldCase(target) === foldCase(self)) return null;
		if (handled.has(target) || frozen.has(target) || input.localExists(target)) return target;
		return null;
	};
	const movingTargetOf = (holder: string): string | null => {
		const hb = entries.get(holder);
		if (!hb || !local.has(holder) || normalizeVaultPath(hb.remoteName) !== holder) return null;
		const hr = effectiveRemote(hb.id);
		const target = hr ? remotePath.get(hr.id) : undefined;
		return target && target !== holder ? target : null;
	};
	const freeName = (path: string, label: string): string => {
		const [stem, ext] = splitExtension(path);
		let candidate = `${stem} (${label})${ext}`;
		for (let n = 2; holderOf(candidate, path) !== null; n++) candidate = `${stem} (${label} ${n})${ext}`;
		return candidate;
	};

	// ------------------------------------------------------------ content decisions
	const remoteGone = new Map<string, number>(); // hash:size → action index (L✗ R✓ B✓ ¬rc)
	const freshUploads = new Map<string, number[]>();
	const unconfirmed = new Map<number, string>(); // placeholder index → path, for deletions awaiting confirmation
	const pairingRemote = new Map<number, { remote: SyncableRemote; path: string }>();
	const keyOf = (hash: string, size: number): string => `${hash}:${size}`;

	const conflictOrEmptySide = (path: string, L: LocalFile, R: SyncableRemote): void => {
		// An empty side has nothing to lose: the other side simply wins.
		if (R.size === 0 && L.size > 0) push({ type: "upload", path, local: L, remote: R });
		else if (L.size === 0 && R.size > 0) push({ type: "download", path, remote: R, local: L });
		else push({ type: "conflict", path, local: L, remote: R });
	};

	const decide = (path: string, L: LocalFile | undefined, R: SyncableRemote | undefined, B: BaseEntry | undefined): void => {
		if (L && R) {
			if (L.hash !== null && L.hash === R.md5) {
				if (!B || B.mtime !== L.mtime || B.size !== L.size || B.id !== R.id || B.hash !== L.hash) {
					push({ type: "adopt", path, local: { ...L, hash: L.hash }, remote: R });
				}
				return;
			}
			if (B) {
				const localChanged = L.hash !== B.hash;
				const remoteChanged = R.md5 !== B.hash;
				if (localChanged && !remoteChanged) return void push({ type: "upload", path, local: L, remote: R });
				if (!localChanged && remoteChanged) return void push({ type: "download", path, remote: R, local: L });
			}
			conflictOrEmptySide(path, L, R);
			return;
		}
		if (L) {
			if (B && L.hash === B.hash) {
				// Gone from the snapshot and untouched here; the executor confirms by id first.
				push({ type: "delete-local", path, local: L, id: B.id });
			} else {
				// New here, or edited here after the remote copy disappeared (the edit wins).
				const index = push({ type: "upload-new", path, local: L, ...(B ? { baseId: B.id } : {}) });
				if (!B && L.hash !== null) {
					const k = keyOf(L.hash, L.size);
					const list = freshUploads.get(k);
					if (list) list.push(index);
					else freshUploads.set(k, [index]);
				}
			}
			return;
		}
		if (R) {
			if (B && R.md5 === B.hash) {
				// Missing here, untouched remotely: a local deletion, if confirmed.
				const index = input.isLocalDeletionConfirmed(path)
					? push({ type: "delete-remote", path, remote: R, ...(B.id !== R.id ? { baseId: B.id } : {}) })
					: actions.push(null) - 1;
				if (actions[index] === null) unconfirmed.set(index, path);
				remoteGone.set(keyOf(B.hash, B.size), remoteGone.has(keyOf(B.hash, B.size)) ? -1 : index);
				// Keep a reference for rename-by-content pairing.
				pairingRemote.set(index, { remote: R, path });
				return;
			}
			// New remotely, or edited remotely after being deleted here (the edit wins).
			const holder = holderOf(path, path);
			if (holder !== null || input.localExists(path)) {
				warnings.push({ type: "case-collision", path, otherPath: holder ?? path });
				return;
			}
			occupy(path);
			push({ type: "download", path, remote: R });
			return;
		}
		if (B) push({ type: "forget", path, verifyGoneId: B.id });
	};

	// ------------------------------------------------------------ pass 1: tracked paths
	for (const [path, B] of entries) {
		if (frozen.has(path) || frozenIds.has(B.id)) {
			handled.add(path);
			continue;
		}
		const L = local.get(path);
		if (isExcluded(path)) {
			handled.add(path);
			// Excluded but still present: keep base so the remote file stays claimed (no zombie download).
			if (input.localExists(path)) continue;
			// Excluded and gone locally (e.g. moved into an excluded folder, then deleted).
			// The deletion reaches Drive only while the remote file is untouched: same content
			// and still under the name of the last sync. Renamed on another device, it is kept
			// there (like "deleted here, renamed there" below) and arrives here as a new file.
			const R = effectiveRemote(B.id);
			const rPath = R ? remotePath.get(R.id) : undefined;
			if (isSyncable(R) && rPath && !isExcluded(rPath) && rPath === normalizeVaultPath(B.remoteName) && R.md5 === B.hash) {
				if (input.isLocalDeletionConfirmed(path))
					push({ type: "delete-remote", path, remote: R, ...(B.id !== R.id ? { baseId: B.id } : {}) });
				else warnings.push({ type: "deletion-unconfirmed", path });
			} else {
				push({ type: "forget", path });
			}
			continue;
		}

		const bound = effectiveRemote(B.id);
		if (bound && renaming.has(bound.id)) {
			// Its Drive file is being renamed as a duplicate; follow next cycle.
			handled.add(path);
			continue;
		}
		if (bound && !isSyncable(bound)) {
			warnings.push({ type: "unsyncable-remote", path, id: bound.id });
			handled.add(path);
			continue;
		}

		let R: SyncableRemote | undefined = bound;
		if (!R) {
			// The tracked id is not in the snapshot: deleted elsewhere, re-created elsewhere, or
			// trashed by another device as a duplicate of a same-name file (A5). A same-name
			// unclaimed file may be its replacement: rebind only with evidence it is the same file.
			const lastName = normalizeVaultPath(B.remoteName);
			const candidate = unclaimed.get(foldCase(path));
			if (candidate) {
				takeUnclaimed(path);
				handled.add(path);
				// Evidence: the name and content of the last sync, or the content this device has now.
				// Only with a local file: a missing one never makes a replacement id a deletion
				// target (I3 deletes only files base recorded). After a crash, a file the sync
				// itself moved to the trash looks deleted by the user; it comes back instead.
				const sameFile =
					L !== undefined &&
					lastName === path &&
					(candidate.md5 === B.hash || (L.hash !== null && candidate.md5 === L.hash));
				if (sameFile) {
					decide(path, L, candidate, B);
				} else {
					if (!L) push({ type: "forget", path, verifyGoneId: B.id });
					// Treat as a never-synced pair: adopt or keep both, never overwrite blindly.
					decide(path, L, candidate, undefined);
				}
				continue;
			}
			const keeper = L && lastName !== path ? unclaimed.get(foldCase(lastName)) : undefined;
			if (keeper?.md5 === B.hash) {
				// A local rename is pending, and the file this entry was bound to was merged
				// into a same-name file with the same content (A5): rebind to it, so the
				// rename below goes to the keeper instead of the file being deleted here.
				// (Not without a local file, as above: the keeper is then downloaded.)
				takeUnclaimed(lastName);
				R = keeper;
			} else {
				handled.add(path);
				if (L && L.hash === B.hash && hasLiveTwin(lastName, B.hash)) {
					// Never delete a file here while Drive still holds a live file with its last
					// synced name and content (claimed by another entry or untouchable this
					// cycle): the id was most likely merged into it, not deleted by anybody.
					// Keep the file and upload it again once the old id is confirmed gone.
					push({ type: "upload-new", path, local: L, baseId: B.id });
				} else {
					decide(path, L, undefined, B);
				}
				continue;
			}
		}

		// --- names
		const rPath = remotePath.get(R.id);
		if (!rPath) {
			// Renamed remotely to something unusable here: leave both sides alone.
			handled.add(path);
			continue;
		}
		const lastName = normalizeVaultPath(B.remoteName);
		if (rPath !== path) {
			if (rPath === lastName || lastName !== path) {
				// Renamed locally (and possibly remotely too): the local name wins.
				if (L) push({ type: "rename-remote", path, remote: R });
			} else if (isExcluded(rPath)) {
				// Moved out of the synced scope on another device: like a remote delete.
				handled.add(path);
				moving.add(path);
				if (!L) push({ type: "forget", path });
				else if (L.hash === B.hash) push({ type: "delete-local", path, local: L, id: B.id, movedOut: true });
				else {
					// Edited here meanwhile: the edit wins and lives on as a new remote file.
					push({ type: "forget", path });
					push({ type: "upload-new", path, local: L });
				}
				continue;
			} else if (!L) {
				// Deleted here, renamed there: keep the file under its new name.
				handled.add(path);
				moving.add(path);
				push({ type: "forget", path });
				if (!skip(rPath) && holderOf(rPath, path) === null) {
					handled.add(rPath);
					occupy(rPath);
					push({ type: "download", path: rPath, remote: R });
				}
				continue;
			} else {
				const holder = holderOf(rPath, path);
				if (holder === null) {
					// Follow the remote rename; content is reconciled next cycle under the new name.
					push({ type: "rename-local", path: rPath, from: path, local: L, remote: R, remoteName: R.name });
					vacate(path);
					occupy(rPath);
					handled.add(path);
					handled.add(rPath);
					moving.add(path).add(rPath);
					continue;
				}
				const holderTarget = movingTargetOf(holder);
				if (holderTarget === path) {
					// Two files swapped names: park this one; the other moves in; we follow next cycle.
					const parked = freeName(path, `sync-rename ${R.id.replace(/[^A-Za-z0-9]/g, "").slice(-8)}`);
					push({ type: "rename-local", path: parked, from: path, local: L, remote: R, remoteName: parked });
					vacate(path);
					occupy(parked);
					handled.add(path);
					handled.add(parked);
					moving.add(path).add(parked);
					continue;
				}
				if (holderTarget === null && !entries.has(holder)) {
					const holderFile = local.get(holder);
					if (holderFile && !skip(holder)) {
						// An untracked local file sits where the renamed file must go: move it aside.
						const aside = freeName(holder, "conflict");
						push({ type: "move-local", path: aside, from: holder, local: holderFile });
						vacate(holder);
						occupy(aside);
						handled.add(holder);
						handled.add(aside);
						moving.add(holder).add(aside);
					}
				}
				// Holder moves away this cycle, or is being moved aside: follow next cycle.
				// (A tracked holder that stays is a same-name duplicate on Drive, resolved above.)
				warnings.push({ type: holderTarget !== null ? "rename-deferred" : "rename-target-taken", path, target: rPath });
				handled.add(path);
				continue;
			}
		} else if (lastName !== path && L) {
			// Remote already carries the new name (interrupted cycle): record it (idempotent PATCH).
			push({ type: "rename-remote", path, remote: R });
		}
		handled.add(path);
		decide(path, L, R, B);
	}

	// ------------------------------------------------------------ pass 2: untracked local files
	// Grouped by collision key, so pairing with an unclaimed remote file never depends on
	// listing order. On a case-sensitive disk "a.md" and "A.md" can both exist: the one
	// with the remote file's exact name pairs with it (else the first in code-unit order);
	// the other variants are reported and uploaded as new files, which Drive's same-name
	// rule (A5) then gives deterministic conflict names on every device.
	const untracked = new Map<string, string[]>();
	for (const path of local.keys()) {
		if (handled.has(path) || skip(path)) continue;
		const key = foldCase(path);
		const list = untracked.get(key);
		if (list) list.push(path);
		else untracked.set(key, [path]);
	}
	for (const [key, paths] of untracked) {
		paths.sort(byCodeUnit);
		const candidate = unclaimed.get(key);
		const exact = candidate ? remotePath.get(candidate.id) : undefined;
		const first = exact !== undefined && paths.includes(exact) ? exact : (paths[0] ?? "");
		for (const path of [first, ...paths.filter((p) => p !== first)]) {
			const L = local.get(path);
			if (!L) continue;
			handled.add(path);
			if (path === first) {
				decide(path, L, takeUnclaimed(path), undefined);
			} else {
				warnings.push({ type: "case-collision", path, otherPath: first });
				decide(path, L, undefined, undefined);
			}
		}
	}

	// ------------------------------------------------------------ pass 3: untracked remote files
	for (const R of unclaimed.values()) {
		const path = remotePath.get(R.id);
		if (!path || skip(path)) continue;
		if (handled.has(path)) {
			// The path is being vacated or taken this cycle: pick the file up next cycle,
			// and say so, or the engine would treat the cycle as finished.
			if (moving.has(path)) warnings.push({ type: "rename-deferred", path, target: path });
			continue;
		}
		handled.add(path);
		decide(path, undefined, R, undefined);
	}

	// ------------------------------------------------------------ pass 4: renamed while not watching
	// A tracked file vanished locally and an identical untracked one appeared:
	// one rename instead of a delete plus an upload. Only unambiguous 1:1 matches.
	for (const [key, index] of remoteGone) {
		const uploads = freshUploads.get(key);
		if (index < 0 || uploads?.length !== 1 || key.startsWith(`${EMPTY_MD5}:`)) continue;
		const gone = pairingRemote.get(index);
		const upIndex = uploads[0] ?? -1;
		const up = actions[upIndex];
		if (!gone || up?.type !== "upload-new") continue;
		actions[index] = null;
		unconfirmed.delete(index);
		actions[upIndex] = { type: "rename-remote", path: up.path, remote: gone.remote, movedFrom: gone.path };
	}
	for (const path of unconfirmed.values()) warnings.push({ type: "deletion-unconfirmed", path });

	const out: Action[] = [];
	for (const action of actions) {
		if (action === null) continue;
		// Which entry the decision was made against, when it is not simply the remote file's:
		// the executor then commits over that entry or one bound to the remote file, never over
		// a file the user renames onto the path while the cycle runs (adv-core#5).
		if (isContent(action)) {
			const planned = base.get(action.path)?.id;
			if (planned !== undefined && planned !== action.remote.id) {
				out.push({ ...action, baseId: planned });
				continue;
			}
		}
		out.push(action);
	}
	return { actions: out, warnings };
}
